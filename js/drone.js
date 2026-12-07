// Drone-analyse: find karper i overfladen på et billede eller en video-frame.
// Alt kører lokalt i browseren. Videoen uploades ikke nogen steder.
import * as db from './db.js';
import { esc, uid, today, datoTekst, toast, fmt, nu, gyldigTid } from './util.js';
import { DRONER, parseSRT, vedTid, lasBilledeData, meterPrPixel, pixelTilGps, gpsTilPixel, afstand, fraMeter } from './dji.js';
import * as sokort from './sokort.js';
import * as spotsSide from './spots.js';
import * as varmekort from './varmekort.js';
import { hentSpots, gemSpot } from './spots.js';
import { klassificer, andele, findSpots, tegnOverlay, tegnSpots, tjekFoderplads, STANDARD as GRODE_STD } from './grode.js';
import { placer, bevægelse, vælgTider, tegnMosaik, pilXY, kropFarve, halvBillede } from './mosaik.js';
import { lasExif } from './exif.js';
import { hentManglende } from './vejr.js';
import { visDelDialog, importér, importérTekst, deltTekst } from './deling.js';
import { kanAfspille, udtræk, kerneHentet, KERNE_MB } from './hevc.js';
import { kandidater } from './karpefinder.js';
import { sandsynlighed, tærskel, SMAA_GRAENSE } from './karpemodel.js';

const MAX_W = 1280; // arbejdsbredde i pixels

let state = null; // { canvas-data, markers, settings ... }
let srt = null; // indlæst .SRT for den aktuelle video
let kilde = null; // { type: 'video'|'billede', bredde, meta }
let fane = 'tael';
let flyvning = null; // { billeder: [{ t, tAbs, klip, blob, url, w, h, w0, meta, markers }], aktiv }
let klip = []; // videoer fra samme flyvning: { navn, fil, url, srt, srtNavn, start, dur, w0, h0 }
let aktivKlip = 0, klipSpurgt = false;
const STR = [[0, 50, 'Under 50 cm', '#4fc3f7'], [50, 70, '50–70 cm', '#81c784'], [70, 90, '70–90 cm', '#ffb74d'], [90, 999, 'Over 90 cm', '#e57373']];
export const størrelsesKlasse = (cm) => STR.find(([a, b]) => cm >= a && cm < b) || null;
export { STR };
// Højde over vandet og sigtbarhed (gemmes på enheden). Sigtbarheden afhænger både af vandet og af vejret:
// i gråt, overskyet vejr spejler himlen sig, og man ser mest ryggen – også i klart vand.
const KLARHED = {
  klart: { navn: 'Godt – sol og klart vand, hele fisken ses', kort: 'god sigt', synlig: 1 },
  let: { navn: 'Middel – lidt dis eller let uklart vand', kort: 'middel sigt', synlig: 0.75 },
  uklart: { navn: 'Dårligt – overskyet/gråt eller uklart vand, kun ryggen ses', kort: 'dårlig sigt', synlig: 0.55 }, // målt på Scoopis 60–90 cm karper i 21,5 m, gråt vejr (15–20 px)
};
const indst = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const startHøjde = () => parseFloat(String(indst('drone-start', '0')).replace(',', '.')) || 0;
const klarhed = () => (KLARHED[indst('drone-klarhed', 'let')] ? indst('drone-klarhed', 'let') : 'let');
const synlig = () => KLARHED[klarhed()].synlig;
// Så lang ser en karpe på 65 cm ud på billedet (kun den synlige del)
const forventetLen = (mPrPx) => Math.max(8, Math.min(200, Math.round((0.65 * synlig()) / mPrPx)));
const droneValg = () => { try { return localStorage.getItem('drone-model') || 'mini3pro'; } catch { return 'mini3pro'; } };

export async function mount(view) {
  hentManglende().then((n) => { if (n && view.isConnected && (fane === 'varme' || fane === 'tael') && !state && !flyvning) mount(view); });
  const trips = await db.getAll('trips');
  const gemte = (await db.getAll('drone')).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const gemteSteder = gemte.map((d) => d.place);
  const steder = [...new Set([...trips.map((t) => t.place), ...gemteSteder, 'Vallensbæk Sø', 'Tueholm Sø'].filter(Boolean))];

  view.innerHTML = `
    <div class="seg subtabs">
      <label><input type="radio" name="dfane" value="tael" ${fane === 'tael' ? 'checked' : ''}><span>🔍 Tæl karper</span></label>
      <label><input type="radio" name="dfane" value="kort" ${fane === 'kort' ? 'checked' : ''}><span>🗺️ Søkort</span></label>
      <label><input type="radio" name="dfane" value="spots" ${fane === 'spots' ? 'checked' : ''}><span>📏 Spots</span></label>
      <label><input type="radio" name="dfane" value="varme" ${fane === 'varme' ? 'checked' : ''}><span>🔥 Hvor står de?</span></label>
    </div>
    <div id="dview"></div>`;
  view.querySelectorAll('input[name=dfane]').forEach((r) => r.onchange = () => { fane = r.value; mount(view); });
  const dv = view.querySelector('#dview');
  if (fane === 'kort') { await sokort.mount(dv, gemte); return; }
  if (fane === 'spots') { await spotsSide.mount(dv); return; }
  if (fane === 'varme') { await varmekort.mount(dv, gemte); return; }
  dv.innerHTML = `
    <section class="card">
      <h2>Tæl karper fra drone</h2>
      <p class="muted small">Vælg en drone-video eller et billede. Analysen sker her på enheden, og videoen bliver ikke uploadet. Det virker bedst på PC og med billeder taget lige ovenfra. Du kan vælge flere videoer og deres .SRT-filer på én gang.</p>
      <label class="file-btn">
        <input type="file" id="fil" accept="video/*,image/*,.srt,.SRT" multiple>
        <span>📂 Vælg video eller billede</span>
      </label>
      <label class="file-btn small-file">
        <input type="file" id="srtfil" accept=".srt,.SRT,text/plain,application/x-subrip" multiple>
        <span>📄 Tilføj .SRT-fil til videoen (højde og GPS)</span>
      </label>
      <details class="tune hv-boks" id="hv-boks">
        <summary>⚙️ Højde over vandet og sigtbarhed: <b id="hv-sum"></b></summary>
        <label>Dronen lettede <input type="text" inputmode="decimal" id="start-h" class="kort-input" placeholder="0" value="${esc(String(startHøjde() || ''))}"> m over vandet</label>
        <p class="muted small">.SRT-filen måler højden fra der, hvor dronen lettede. Lettede du fx fra en bakke 2,5 m over vandet, så skriv 2,5.</p>
        <label>Hvor godt kan man se fiskene? <select id="klarhed">${Object.entries(KLARHED).map(([k, v]) => `<option value="${k}" ${k === klarhed() ? 'selected' : ''}>${v.navn}</option>`).join('')}</select></label>
        <p class="muted small">I gråt, overskyet vejr spejler himlen sig i vandet – så ses kun en del af fisken (mest ryggen), også når vandet er klart. Det samme gælder uklart vand. Appen leder så efter mindre skygger og regner om til fiskens rigtige længde.</p>
      </details>
      <div id="klip-boks" class="klip-boks" hidden>
        <h3>🎞️ Videoer fra flyvningen</h3>
        <ol id="klip-liste" class="klip-liste"></ol>
        <div id="klip-spoerg" class="klip-spoerg">
          <p><b>Har du flere videoer fra samme flyvning?</b> DJI deler lange optagelser op i flere filer, og måske har du stoppet og startet optagelsen undervejs. Tilføj dem (gerne med .SRT-filerne), så analyseres hele flyvningen samlet.</p>
          <div class="row-btns">
            <label class="file-btn"><input type="file" id="klip-mere" accept="video/*,.srt,.SRT" multiple><span>➕ Ja, tilføj flere videoer</span></label>
            <button type="button" class="ghost sm" id="klip-nej">Nej, det er alt</button>
          </div>
        </div>
        <div class="row-btns" id="klip-efter" hidden>
          <label class="file-btn small-file"><input type="file" id="klip-mere2" accept="video/*,.srt,.SRT" multiple><span>➕ Tilføj video fra flyvningen</span></label>
        </div>
      </div>
      <p class="muted small" id="srt-txt">Tip: Slå <b>Video-undertekster</b> til i DJI Fly (kamera-indstillinger), så gemmer dronen en .SRT-fil ved hver video. Flyv med kameraet lige ned (-90°) og 1x zoom.</p>
      <p class="error" id="fil-err" hidden></p>

      <div id="video-wrap" hidden>
        <div id="vid-del">
          <video id="video" playsinline muted preload="auto"></video>
          <input type="range" id="seek" min="0" max="1000" value="0" aria-label="Spol i videoen">
          <div class="row-btns">
            <span class="muted small" id="tid">0:00</span>
            <button type="button" class="ghost sm" id="back">◀ 1 sek</button>
            <button type="button" class="ghost sm" id="fwd">1 sek ▶</button>
            <button type="button" id="grab">Brug dette billede</button>
          </div>
        </div>
        <div id="hevc-del" class="hevc-del" hidden>
          <p id="hevc-txt"></p>
          <div class="row-btns" id="hevc-knapper">
            <button type="button" id="hevc-start">🎞️ Træk billeder ud</button>
            <label class="small">Billeder: <select id="hevc-tilstand"><option value="auto" selected>Automatisk (hurtigt, ellers 1 pr. sek)</option><option value="sek">1 pr. sekund (langsomt)</option><option value="nøgle">Kun nøglebilleder (hurtigst)</option></select></label>
          </div>
          <div id="hevc-status" hidden><progress id="hevc-prog" max="100"></progress><p class="small" id="hevc-status-txt"></p><button type="button" class="ghost sm" id="hevc-stop">Stop</button></div>
        </div>
        <div id="ramme-del" hidden>
          <img id="ramme-img" alt="Billede fra videoen">
          <input type="range" id="ramme-seek" min="0" max="0" value="0" aria-label="Vælg billede fra videoen">
          <div class="row-btns">
            <span class="muted small" id="ramme-tid">0:00</span>
            <button type="button" class="ghost sm" id="ramme-forr">◀ Forrige</button>
            <button type="button" class="ghost sm" id="ramme-naeste">Næste ▶</button>
            <button type="button" id="ramme-brug">Brug dette billede</button>
          </div>
        </div>
        <div class="fly">
          <h3>🎬 Gennemgå hele overflyvningen</h3>
          <p class="muted small">Appen trækker billeder ud af videoen, leder efter karper og måler dem ud fra højden i .SRT-filen. Med <b>Hele søen</b> vælges billederne, så de overlapper – så kan appen se, hvilke fisk der <b>flytter sig</b> (og hvilken vej), og lægge billederne sammen til ét søkort.</p>
          <div class="row-btns">
            <label class="small">Billeder: <select id="fly-int"><option value="auto" selected>Hele søen med overlap (kræver .SRT)</option><option value="1">Hvert 1. sek</option><option value="2">Hvert 2. sek</option><option value="3">Hvert 3. sek</option><option value="5">Hvert 5. sek</option></select></label>
            <button type="button" id="fly-start">▶ Analysér videoen</button>
            <button type="button" class="ghost sm" id="fly-stop" hidden>Stop</button>
          </div>
          <progress id="fly-prog" max="100" value="0" hidden></progress>
          <p class="small" id="fly-txt"></p>
        </div>
      </div>
      <section id="fly-res" hidden></section>
    </section>

    <section class="card" id="ana" hidden>
      <h2>Resultat: <b id="n-sikre">0</b> sikre · <span class="blaa"><b id="n-maaske">0</b> måske</span></h2>
      <p class="muted small">Tallene ved ringene er længden i cm. Appens fund er <span class="blaa"><b>måske</b></span> (blå). <span class="groen">Grøn pil</span> = fisken har flyttet sig mellem to billeder (retningen den svømmer). <span hidden id="count"></span></p>
      <div class="seg" id="tryk-tilstand">
        <label><input type="radio" name="tryk" value="karpe" checked><span>🐟 Karpe</span></label>
        <label><input type="radio" name="tryk" value="foder"><span>🎯 Foderplads</span></label>
        <label><input type="radio" name="tryk" value="spot"><span>📍 Spot</span></label>
      </div>
      <p class="muted small" id="tryk-hjaelp"></p>
      <p class="advarsel" id="for-mange" hidden>⚠️ Meget mange fund. Sæt <b>karpens længde</b> under "Justér søgningen" (træk til den gule ellipse passer med en karpe), eller skriv <b>flyvehøjden</b> under "Målestok og position".</p>
      <div class="row-btns" id="fly-nav" hidden>
        <button type="button" class="ghost sm" id="fly-forr">◀ Forrige</button>
        <span class="small" id="fly-pos"></span>
        <button type="button" class="ghost sm" id="fly-naeste">Næste ▶</button>
      </div>
      <div class="geo" id="geo"></div>
      <div class="sizes" id="sizes"></div>
      <div class="canvas-wrap"><canvas id="cv"></canvas></div>
      <div id="fp-res" class="fp-res" hidden></div>
      <div class="row" id="fp-r-row" hidden><label>Foderpladsens radius: <b id="fp-r-v"></b><input type="range" id="fp-r" min="1" max="15" value="3" step="0.5"></label></div>

      <details class="tune" id="grode-boks">
        <summary>🌿 Grøde, bund og grødefrie spots</summary>
        <label class="check"><input type="checkbox" id="vis-grode"> Vis grøde og bund på billedet</label>
        <label>Grøde: <b id="g-grode-v"></b><input type="range" id="g-grode" min="0" max="100" value="${GRODE_STD.grode}"></label>
        <label>Lys bund: <b id="g-bund-v"></b><input type="range" id="g-bund" min="0" max="100" value="${GRODE_STD.bund}"></label>
        <label>Bred / land: <b id="g-bred-v"></b><input type="range" id="g-bred" min="0" max="100" value="${GRODE_STD.bred}"></label>
        <label>Mindste spot: <b id="g-min-v"></b><input type="range" id="g-min" min="1" max="40" value="${GRODE_STD.minM2}"></label>
        <p class="muted small">Grøn = grøde, gul = lys bund eller lyst/uklart vand, brun = bred. Træk i skyderne, til farverne passer med det, du ser. Grødefrie spots er huller med åbent vand omgivet af grøde – nummereret efter størrelse.</p>
        <div id="grode-res"></div>
      </details>

      <details class="tune">
        <summary>Målestok og position</summary>
        <label>Drone
          <select id="model">${DRONER.map((d) => `<option value="${d.id}" ${d.id === droneValg() ? 'selected' : ''}>${d.navn}</option>`).join('')}</select>
        </label>
        <div class="row">
          <label>Flyvehøjde (m) <input type="text" inputmode="decimal" id="alt" placeholder="Fx 30"></label>
          <label>Retning (° fra nord) <input type="text" inputmode="decimal" id="ret" placeholder="Ukendt"></label>
        </div>
        <p class="muted small">Højde og GPS læses automatisk fra .SRT-filen eller DJI-billedet. Retningen er den vej, toppen af billedet peger. Den bruges til at lægge karperne rigtigt på søkortet.</p>
      </details>

      <details class="tune" open>
        <summary>Justér søgningen</summary>
        <label>Karpens længde på billedet: <b id="len-v"></b>
          <input type="range" id="len" min="8" max="200" value="40">
        </label>
        <p class="muted small">Træk, til den gule ellipse oppe i hjørnet har samme størrelse som en karpe på billedet.</p>
        <label>Følsomhed: <b id="sens-v"></b>
          <input type="range" id="sens" min="1" max="100" value="65">
        </label>
        <p class="muted small">Tælleren finder både lyse og mørke karper og er trænet på dine markerede optagelser. Højere følsomhed viser flere "måske" – også flere fejl.</p>
        <button type="button" class="ghost sm" id="reset">Find karper igen</button>
      </details>

      <form id="save-form" class="form">
        <div class="row">
          <label>Sted <input type="text" name="place" list="d-steder" placeholder="Fx Vallensbæk Sø" autocomplete="off"></label>
          <label>Dato <input type="date" name="date" value="${today()}"></label>
          <label>Kl. <input type="text" data-tid name="kl" placeholder="Fx 14:30"></label>
        </div>
        <p class="muted small">Kl. bruges til vejret, så appen kan lære, hvor karperne står i forskelligt vejr (🔥 Hvor står de?).</p>
        <datalist id="d-steder">${steder.map((s) => `<option value="${esc(s)}">`).join('')}</datalist>
        <label>Note (valgfri) <input type="text" name="note" placeholder="Fx nordlige bred, kl. 14"></label>
        <div class="actions">
          <button type="submit" id="gem-knap">Gem analyse</button>
          <button type="button" class="ghost" id="dl">Hent billede</button>
          <button type="button" class="ghost" id="traen">🧠 Send til træning</button>
        </div>
        <p class="muted small">🧠 <b>Send til træning</b> laver en fil med billedet (uden ringe) og dine markeringer. Upload den i chatten med Claude, så tælleren kan lære at finde fisk som dem, du har markeret. Fjern de blå "måske", der ikke er fisk, før du sender.</p>
      </form>
    </section>

    <section class="card">
      <h2>Gemte analyser <span class="muted">(${gemte.length})</span></h2>
      <div class="row-btns del-top">
        <label class="file-btn small-file"><input type="file" id="aabn-delt" accept=".html,.htm,.json,text/html,application/json"><span>📥 Åbn delt fil</span></label>
      </div>
      <p class="muted small">Del en analyse eller hele flyvningen med 📤 – du får én fil, som vennen kan åbne i en browser (også uden appen) eller her under 📥 Åbn delt fil.</p>
      ${gemte.length ? `<ul class="drone-list">${gemte.map(item).join('')}</ul>` : '<p class="muted">Ingen endnu.</p>'}
    </section>`;

  bindUpload(dv);
  bindList(dv, gemte, view);
}

function item(d) {
  if (d.type === 'mosaik') return `
    <li data-id="${d.id}">
      <img alt="" data-img="${d.id}">
      <div>
        <b>🧩 Søkort-mosaik</b> · ${d.count} karper${d.bevæger ? ` · ${d.bevæger} svømmer` : ''}${d.bounds ? ' <span class="tag">📍 på søkort</span>' : ''}${deltTekst(d)}<br>
        <span class="muted small">${esc(d.place || 'Uden sted')} · ${datoTekst(d.date)}${d.kl ? ` kl. ${d.kl}` : ''} · ${d.billeder} billeder${d.videoer > 1 ? ` fra ${d.videoer} videoer` : ''}</span>
        <div class="row-btns">${d.image ? `<button type="button" class="ghost sm" data-open="${d.id}">Vis</button>` : ''}
        <button type="button" class="ghost sm" data-del-share="${d.id}">📤 Del flyvningen</button>
        <button type="button" class="ghost sm danger" data-del="${d.id}">Slet</button></div>
      </div>
    </li>`;
  return `
    <li data-id="${d.id}">
      <img alt="" data-img="${d.id}">
      <div>
        <b>${d.count} karper</b> <span class="muted small">(estimat)</span>${d.geo ? ' <span class="tag">📍 på søkort</span>' : ''}${deltTekst(d)}<br>
        <span class="muted small">${esc(d.place || 'Uden sted')} · ${datoTekst(d.date)}${d.kl ? ` kl. ${d.kl}` : ''}</span>
        ${d.grode?.spots?.length ? `<br><span class="small">🌿 ${d.grode.spots.length} grødefri${d.grode.spots.length > 1 ? 'e' : 't'} spot${d.grode.spots.length > 1 ? 's' : ''} · grøde ${Math.round((d.grode.andele?.grode || 0) * 100)} %</span>` : ''}
        ${d.foder ? `<br><span class="small">🎯 Foderplads: ${d.foder.sikre + d.foder.maaske} karper, ${d.foder.lyst} % lyst vand</span>` : ''}
        ${d.note ? `<br><span class="small">${esc(d.note)}</span>` : ''}
        <div class="row-btns">${d.image ? `<button type="button" class="ghost sm" data-open="${d.id}">Vis</button>` : ''}
        <button type="button" class="ghost sm" data-del-share="${d.id}">📤 Del</button>
        <button type="button" class="ghost sm danger" data-del="${d.id}">Slet</button></div>
      </div>
    </li>`;
}

function bindList(view, gemte, root) {
  const urls = [];
  gemte.forEach((d) => {
    const img = view.querySelector(`[data-img="${d.id}"]`);
    if (img && d.image) { const u = URL.createObjectURL(d.image); urls.push(u); img.src = u; }
  });
  view.querySelectorAll('[data-open]').forEach((b) => b.onclick = () => {
    const d = gemte.find((x) => x.id === b.dataset.open);
    const u = URL.createObjectURL(d.image);
    window.open(u, '_blank');
  });
  view.querySelectorAll('[data-del-share]').forEach((b) => b.onclick = () => {
    const d = gemte.find((x) => x.id === b.dataset.delShare);
    if (d.type === 'mosaik' && d.flyId) visDelDialog({ flyId: d.flyId, sted: d.place }, 'Del overflyvningen');
    else visDelDialog({ ids: [d.id], sted: d.place }, 'Del analysen');
  });
  view.querySelector('#aabn-delt').onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    try { const r = await importér(f); toast(`📥 ${importérTekst(r)}`); mount(root); } catch (er) { toast(er.message); }
  };
  view.querySelectorAll('[data-del]').forEach((b) => b.onclick = async () => {
    if (!confirm('Slet denne analyse?')) return;
    await db.remove('drone', b.dataset.del);
    urls.forEach(URL.revokeObjectURL);
    mount(root);
  });
}

const erSrt = (f) => /\.srt$/i.test(f.name);
const erVideo = (f) => !erSrt(f) && (f.type.startsWith('video/') || /\.(mp4|mov|m4v|webm|mkv)$/i.test(f.name));
const grund = (n) => n.replace(/\.[^.]+$/, '').toLowerCase();
const nærmeste = (rammer, t) => rammer.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a));
// Træk billeder ud af en video, browseren ikke kan afspille. 'auto': nøglebilleder (hurtigt); ligger de for langt fra hinanden, 1 pr. sek.
async function udtrækKlip(k, tilstand, status, signal) {
  const dur = k.dur || (k.srt?.length ? k.srt[k.srt.length - 1].t1 : null);
  let r;
  if (tilstand === 'auto') {
    r = await udtræk(k.fil, { tilstand: 'nøgle', varighed: dur, status, signal });
    const gab = r.rammer.length > 1 ? (r.rammer[r.rammer.length - 1].t - r.rammer[0].t) / (r.rammer.length - 1) : 99;
    if (gab > 2.5) {
      status(`Nøglebillederne ligger ${fmt(gab, 1)} sek fra hinanden – trækker 1 billede pr. sekund ud i stedet (tager længere tid) …`, 0);
      r = await udtræk(k.fil, { tilstand: 'sek', varighed: dur || r.varighed, status, signal });
    }
  } else r = await udtræk(k.fil, { tilstand, varighed: dur, status, signal });
  k.rammer?.forEach((x) => x.url && URL.revokeObjectURL(x.url));
  k.rammer = r.rammer; k.rammeIdx = 0;
  k.dur = k.dur || r.varighed || (r.rammer[r.rammer.length - 1].t + 1);
  const bm = await createImageBitmap(r.rammer[0].blob);
  k.w0 = bm.width; k.h0 = bm.height; bm.close();
}
const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

function bindUpload(view) {
  const $ = (s) => view.querySelector(s);
  const video = $('#video');
  const err = $('#fil-err');

  const visFejl2 = (msg) => { err.textContent = msg; err.hidden = false; };
  const visHv = () => { $('#hv-sum').textContent = `${startHøjde() ? `+${fmt(startHøjde(), 1)} m · ` : ''}${KLARHED[klarhed()].kort}`; };
  visHv();
  $('#start-h').onchange = (e) => { const v = parseFloat(String(e.target.value).replace(',', '.')); try { localStorage.setItem('drone-start', Number.isFinite(v) ? String(v) : '0'); } catch { /* ok */ } visHv(); state?.genberegn?.(); };
  $('#klarhed').onchange = (e) => { try { localStorage.setItem('drone-klarhed', e.target.value); } catch { /* ok */ } visHv(); state?.genberegn?.(); };
  const visFejl = (msg) => { err.textContent = msg; err.hidden = false; $('#video-wrap').hidden = true; };
  const visSrt = () => {
    const k = klip[aktivKlip];
    $('#srt-txt').innerHTML = srt?.length
      ? `✅ SRT indlæst${klip.length > 1 ? ` for video ${aktivKlip + 1}` : ''}: ${srt.length} målinger, højde ${fmt(srt[0].alt, 1)} m${srt.some((x) => x.yaw != null) ? ', med retning' : ''}.`
      : k ? 'Har du .SRT-filen til videoen, så tilføj den for højde og GPS.' : $('#srt-txt').innerHTML;
  };
  const læsSrtFil = async (f) => { const e = parseSRT(await f.text()); if (!e.length) { visFejl2(`${f.name} indeholder ingen GPS-data.`); return null; } return e; };

  // Læg videoer og .SRT-filer til flyvningen. SRT parres med videoen med samme filnavn (DJI_0012.MP4 ↔ DJI_0012.SRT).
  const tilføj = async (filer, { ny = false } = {}) => {
    err.hidden = true;
    if (ny) { klip.forEach((k) => { URL.revokeObjectURL(k.url); k.rammer?.forEach((r) => r.url && URL.revokeObjectURL(r.url)); }); klip = []; aktivKlip = 0; klipSpurgt = false; }
    for (const f of filer.filter(erVideo)) {
      if (klip.some((k) => k.navn === f.name && k.fil.size === f.size)) continue; // samme fil to gange
      klip.push({ navn: f.name, fil: f, url: URL.createObjectURL(f), srt: null, srtNavn: null, start: null, dur: null });
    }
    for (const f of filer.filter(erSrt)) {
      const k = klip.find((x) => grund(x.navn) === grund(f.name)) || klip.find((x) => !x.srt);
      if (!k) continue;
      const e = await læsSrtFil(f);
      if (e) { k.srt = e; k.srtNavn = f.name; k.start = e.find((x) => x.abs != null)?.abs ?? null; }
    }
    // Varighed og størrelse
    await Promise.all(klip.filter((k) => k.dur == null).map((k) => new Promise((ok) => {
      const v = document.createElement('video'); v.preload = 'metadata'; v.muted = true;
      v.onloadedmetadata = () => { k.dur = v.duration; k.w0 = v.videoWidth; k.h0 = v.videoHeight; ok(); };
      v.onerror = () => { k.dur = 0; k.fejl = true; ok(); };
      v.src = k.url;
    })));
    // Kan browseren afspille videoen? Ellers (fx HEVC/H.265 fra DJI) trækkes billeder ud med ffmpeg.wasm
    await Promise.all(klip.filter((k) => k.kan == null).map(async (k) => {
      const r = await kanAfspille(k.fil, k.url).catch(() => ({ ok: !k.fejl, codec: null }));
      k.kan = r.ok; k.codec = r.codec;
      if (!r.ok) { k.hevc = true; k.fejl = false; }
    }));
    klip.forEach((k) => { if (k.hevc && !k.dur && k.srt?.length) k.dur = k.srt[k.srt.length - 1].t1; });
    // Rækkefølge: efter tidspunktet i .SRT, ellers efter filnavn
    const aktivNavn = klip[aktivKlip]?.navn;
    klip.sort((a, b) => (a.start != null && b.start != null ? a.start - b.start : a.navn.localeCompare(b.navn, 'da', { numeric: true })));
    aktivKlip = Math.max(0, klip.findIndex((k) => k.navn === aktivNavn));
    visKlip();
    if (klip.length) vælgKlip(aktivKlip);
  };

  const visKlip = () => {
    const boks = $('#klip-boks');
    boks.hidden = !klip.length;
    $('#klip-spoerg').hidden = klipSpurgt;
    $('#klip-efter').hidden = !klipSpurgt;
    $('#fly-start').textContent = klip.length > 1 ? `▶ Analysér hele flyvningen (${klip.length} videoer)` : '▶ Analysér videoen';
    const ialt = klip.reduce((s2, k) => s2 + (k.dur || 0), 0);
    $('#klip-liste').innerHTML = klip.map((k, i) => `
      <li class="${i === aktivKlip ? 'aktiv' : ''}">
        <div><b>${esc(k.navn)}</b> <span class="muted small">${k.dur ? mmss(k.dur) : ''}${k.srt?.[0]?.kl ? ` · kl. ${k.srt[0].kl}` : ''}</span></div>
        <div class="small">${k.fejl ? '⚠️ kan ikke afspilles i denne browser' : k.srt ? `✅ ${esc(k.srtNavn)}` : '⚠️ mangler .SRT (højde og GPS)'}</div>
        ${k.hevc ? `<div class="small">${k.rammer ? `🎞️ ${k.rammer.length} billeder trukket ud af videoen` : `🎞️ ${k.codec === 'hevc' ? 'HEVC (H.265)' : 'Videoformatet'} kan ikke afspilles her – appen trækker selv billeder ud`}</div>` : ''}
        <div class="row-btns">
          ${i !== aktivKlip ? `<button type="button" class="ghost sm" data-kvis="${i}">▶ Vis</button>` : '<span class="small muted">Vises nu</span>'}
          ${!k.srt ? `<label class="file-btn small-file"><input type="file" accept=".srt,.SRT,text/plain" data-ksrt="${i}"><span>📄 Tilføj .SRT</span></label>` : ''}
          <button type="button" class="ghost sm danger" data-kfjern="${i}">✕</button>
        </div>
      </li>`).join('') + (klip.length > 1 ? `<li class="small muted klip-sum">I alt ${mmss(ialt)} video${klip.some((k) => !k.srt) ? ' – videoer uden .SRT kan ikke lægges på kortet' : ''}</li>` : '');
    boks.querySelectorAll('[data-kvis]').forEach((b) => b.onclick = () => vælgKlip(+b.dataset.kvis));
    boks.querySelectorAll('[data-kfjern]').forEach((b) => b.onclick = () => {
      const k = klip.splice(+b.dataset.kfjern, 1)[0]; URL.revokeObjectURL(k.url);
      if (!klip.length) { $('#video-wrap').hidden = true; srt = null; }
      aktivKlip = Math.min(aktivKlip, klip.length - 1);
      visKlip(); if (klip.length) vælgKlip(aktivKlip);
    });
    boks.querySelectorAll('[data-ksrt]').forEach((inp) => inp.onchange = async () => {
      const k = klip[+inp.dataset.ksrt], f = inp.files[0]; if (!f) return;
      const e = await læsSrtFil(f);
      if (e) { k.srt = e; k.srtNavn = f.name; k.start = e.find((x) => x.abs != null)?.abs ?? null; }
      await tilføj([]);
    });
  };

  const vælgKlip = (i) => {
    const k = klip[i]; if (!k) return;
    aktivKlip = i; srt = k.srt;
    $('#video-wrap').hidden = false;
    $('#vid-del').hidden = !!k.hevc;
    if (k.hevc) { if (video.getAttribute('src')) { video.removeAttribute('src'); video.load(); } visHevc(k); }
    else { $('#hevc-del').hidden = true; $('#ramme-del').hidden = true; if (video.src !== k.url) video.src = k.url; }
    visSrt();
    $('#klip-liste').querySelectorAll('li').forEach((li, j) => li.classList.toggle('aktiv', j === i));
    visKlip();
  };

  // ---------- HEVC: billeder trækkes ud med ffmpeg.wasm og vises i en billedvælger ----------
  const visHevc = async (k) => {
    $('#ramme-del').hidden = !k.rammer;
    $('#hevc-del').hidden = !!k.rammer && !hevcKører;
    if (k.rammer) { visRamme(k, k.rammeIdx || 0); return; }
    const hentet = await kerneHentet();
    $('#hevc-txt').innerHTML = `🎞️ <b>${esc(k.navn)}</b> er ${k.codec === 'hevc' ? '<b>HEVC (H.265)</b>' : 'i et videoformat'}, som denne browser ikke kan afspille. Appen kan selv trække billeder ud af videoen – her på enheden, intet uploades.${hentet ? '' : ` Første gang hentes værktøjet ffmpeg (ca. ${KERNE_MB} MB) – brug gerne wifi.`}`;
    $('#hevc-knapper').hidden = hevcKører;
  };
  let hevcKører = false, hevcCtrl = null;
  const hevcStatus = (m, f) => { $('#hevc-status').hidden = false; $('#hevc-status-txt').textContent = m; const pr = $('#hevc-prog'); if (f == null) pr.removeAttribute('value'); else pr.value = Math.round(f * 100); };
  $('#hevc-start').onclick = async () => {
    const k = klip[aktivKlip]; if (!k?.hevc) return;
    hevcKører = true; hevcCtrl = new AbortController(); err.hidden = true;
    $('#hevc-knapper').hidden = true; hevcStatus('Starter …', null);
    try {
      await udtrækKlip(k, $('#hevc-tilstand').value, hevcStatus, hevcCtrl.signal);
      toast(`${k.rammer.length} billeder trukket ud`);
    } catch (e) { if (!hevcCtrl.signal.aborted) visFejl2(`Billederne kunne ikke trækkes ud: ${e.message}`); }
    hevcKører = false; $('#hevc-status').hidden = true;
    visKlip(); vælgKlip(aktivKlip);
  };
  $('#hevc-stop').onclick = () => hevcCtrl?.abort();
  const visRamme = (k, i) => {
    const n = k.rammer.length; i = Math.max(0, Math.min(n - 1, i)); k.rammeIdx = i;
    const r = k.rammer[i];
    r.url ||= URL.createObjectURL(r.blob);
    $('#ramme-img').src = r.url;
    const seek = $('#ramme-seek'); seek.max = n - 1; seek.value = i;
    $('#ramme-tid').textContent = `${klip.length > 1 ? `Video ${aktivKlip + 1} · ` : ''}${mmss(r.t)} · billede ${i + 1} af ${n}`;
  };
  $('#ramme-seek').oninput = (e) => visRamme(klip[aktivKlip], +e.target.value);
  $('#ramme-forr').onclick = () => visRamme(klip[aktivKlip], (klip[aktivKlip].rammeIdx || 0) - 1);
  $('#ramme-naeste').onclick = () => visRamme(klip[aktivKlip], (klip[aktivKlip].rammeIdx || 0) + 1);
  $('#ramme-brug').onclick = () => {
    const k = klip[aktivKlip], r = k?.rammer?.[k.rammeIdx || 0], img = $('#ramme-img');
    if (!r || !img.naturalWidth) return;
    kilde = { type: 'video', meta: vedTid(k.srt, r.t), sek: r.t };
    analyseFra(view, img, img.naturalWidth, img.naturalHeight);
  };

  $('#srtfil').onchange = async (e) => {
    const filer = [...e.target.files]; e.target.value = '';
    if (!klip.length) { const x = await læsSrtFil(filer[0]); if (x) { srt = x; visSrt(); } return; }
    // Uden tydeligt navn: til den video, der vises nu
    for (const f of filer) {
      const k = klip.find((x) => grund(x.navn) === grund(f.name)) || (filer.length === 1 ? klip[aktivKlip] : klip.find((x) => !x.srt));
      const x = k && await læsSrtFil(f);
      if (x) { k.srt = x; k.srtNavn = f.name; k.start = x.find((y) => y.abs != null)?.abs ?? null; }
    }
    await tilføj([]);
  };
  $('#fil').onchange = async (e) => {
    const filer = [...e.target.files]; e.target.value = '';
    err.hidden = true;
    const billede = filer.find((x) => x.type.startsWith('image/'));
    if (billede && !filer.some(erVideo)) {
      $('#video-wrap').hidden = true; $('#klip-boks').hidden = true;
      const meta = await lasBilledeData(billede).catch(() => null);
      const exif = await lasExif(billede).catch(() => null);
      const img = new Image();
      img.onload = () => { kilde = { type: 'billede', meta: meta ? { ...meta, dato: exif?.date || null, kl: exif?.time || null } : exif?.date ? { dato: exif.date, kl: exif.time } : null }; analyseFra(view, img, img.naturalWidth, img.naturalHeight); URL.revokeObjectURL(img.src); };
      img.onerror = () => visFejl('Billedet kunne ikke åbnes.');
      img.src = URL.createObjectURL(billede);
      return;
    }
    if (filer.some(erVideo)) { srt = null; await tilføj(filer, { ny: true }); }
    else if (filer.some(erSrt)) await tilføj(filer); // kun .SRT: læg til flyvningen
  };
  const mere = async (e) => { const filer = [...e.target.files]; e.target.value = ''; if (!filer.length) return; klipSpurgt = true; await tilføj(filer); toast(`${klip.length} videoer i flyvningen`); };
  $('#klip-mere').onchange = mere;
  $('#klip-mere2').onchange = mere;
  $('#klip-nej').onclick = () => { klipSpurgt = true; visKlip(); };
  video.onerror = () => { if (video.src) visFejl('Videoen kan ikke afspilles i denne browser. DJI-droner optager tit i H.265/HEVC. Prøv Chrome på PC, slå H.264 til i dronen, eller tag et skærmbillede og upload det i stedet.'); };
  video.onloadeddata = () => { $('#seek').value = 0; visTid(); };
  // Er vi tilbage på siden med en flyvning i gang, så vis den igen
  if (klip.length) { visKlip(); vælgKlip(aktivKlip); }

  const visTid = () => {
    const t = video.currentTime || 0;
    $('#tid').textContent = `${klip.length > 1 ? `Video ${aktivKlip + 1} · ` : ''}${mmss(t)} / ${mmss(video.duration || 0)}`;
  };
  $('#seek').oninput = (e) => { if (video.duration) video.currentTime = (e.target.value / 1000) * video.duration; };
  video.ontimeupdate = () => { visTid(); if (video.duration) $('#seek').value = Math.round((video.currentTime / video.duration) * 1000); };
  $('#back').onclick = () => { video.currentTime = Math.max(0, video.currentTime - 1); };
  $('#fwd').onclick = () => { video.currentTime = Math.min(video.duration || 0, video.currentTime + 1); };
  $('#grab').onclick = () => {
    if (!video.videoWidth) { visFejl('Videoen er ikke klar endnu.'); return; }
    kilde = { type: 'video', meta: vedTid(srt, video.currentTime), sek: video.currentTime };
    analyseFra(view, video, video.videoWidth, video.videoHeight);
  };
  const indlæs = (url) => new Promise((ok, fejl) => {
    if (video.src === url && video.readyState >= 2) { ok(); return; }
    video.onloadeddata = () => { video.onloadeddata = () => { $('#seek').value = 0; visTid(); }; ok(); };
    video.onerror = () => fejl(new Error('kan ikke afspilles'));
    video.src = url;
  });
  let stop = false;
  let flyCtrl = null;
  $('#fly-stop').onclick = () => { stop = true; flyCtrl?.abort(); };
  $('#fly-start').onclick = async () => {
    if (!klip.length || (!klip[aktivKlip]?.hevc && !video.videoWidth)) { visFejl('Videoen er ikke klar endnu.'); return; }
    stop = false; flyCtrl = new AbortController();
    const valg = $('#fly-int').value, prog = $('#fly-prog'), txt = $('#fly-txt');
    $('#fly-start').disabled = true; $('#fly-stop').hidden = false; prog.hidden = false;
    const brug = klip.filter((k) => !k.fejl && (k.dur || k.hevc));
    // HEVC-videoer: træk billeder ud først (med ffmpeg.wasm)
    for (const k of brug.filter((x) => x.hevc && !x.rammer)) {
      if (stop) break;
      try {
        await udtrækKlip(k, 'auto', (m, f) => { txt.textContent = m; if (f == null) prog.removeAttribute('value'); else prog.value = Math.round(f * 100); }, flyCtrl.signal);
      } catch (e) { if (!stop) txt.textContent = `${k.navn}: billederne kunne ikke trækkes ud (${e.message}).`; }
    }
    if (stop) { $('#fly-start').disabled = false; $('#fly-stop').hidden = true; prog.hidden = true; txt.textContent = 'Stoppet.'; visKlip(); return; }
    if (brug.some((k) => !k.srt)) txt.textContent = 'Uden .SRT-fil kender appen ikke højden – størrelser kræver, at du skriver flyvehøjden bagefter.';
    flyvning = { billeder: [], klip: brug.map((k) => k.navn) };
    const model = DRONER.find((d) => d.id === droneValg()) || DRONER[0];
    const manuelHøjde = parseFloat(String(view.querySelector('#alt')?.value || '').replace(',', '.'));
    // Tidspunkter i hver video (vælges før, så vi kan vise fremskridt for hele flyvningen)
    const plan = brug.map((k) => {
      const w0 = k.w0 || video.videoWidth, h0 = k.h0 || video.videoHeight, sc = Math.min(1, MAX_W / w0);
      const w = Math.round(w0 * sc), h = Math.round(h0 * sc);
      let tider = [];
      if (valg === 'auto' && k.srt?.length) tider = vælgTider(k.srt, k.dur, w, h, (e) => (e.alt ? meterPrPixel(e.alt + startHøjde(), model.hfov, w0) / sc : null), vedTid);
      else { const trin = valg === 'auto' ? 1 : +valg; for (let t = 0.5; t < k.dur; t += trin) tider.push(t); }
      // Udtrukne billeder: brug det nærmeste billede (hvert billede kun én gang)
      if (k.rammer) { const set = new Set(); tider = tider.map((t) => nærmeste(k.rammer, t)).filter((r) => !set.has(r) && set.add(r)).map((r) => r.t); }
      return { k, w0, h0, sc, w, h, tider };
    });
    if (valg === 'auto' && brug.some((k) => !k.srt)) txt.textContent = 'Videoer uden .SRT-fil: et billede hvert sekund.';
    const ialt = plan.reduce((s2, p) => s2 + p.tider.length, 0);
    let nr = 0, forskud = 0; // uden tid i .SRT lægges videoerne efter hinanden
    for (const [ki, p] of plan.entries()) {
      if (stop) break;
      if (!p.k.rammer) { try { await indlæs(p.k.url); } catch { continue; } }
      aktivKlip = klip.indexOf(p.k); srt = p.k.srt;
      const cv = document.createElement('canvas'); cv.width = p.w; cv.height = p.h;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      for (const t of p.tider) {
        if (stop) break;
        if (p.k.rammer) { const bm = await createImageBitmap(nærmeste(p.k.rammer, t).blob); ctx.drawImage(bm, 0, 0, p.w, p.h); bm.close(); }
        else { await new Promise((ok) => { video.onseeked = ok; video.currentTime = t; }); ctx.drawImage(video, 0, 0, p.w, p.h); }
        const meta = vedTid(p.k.srt, t);
        const alt = meta?.alt != null ? meta.alt + startHøjde() : (Number.isFinite(manuelHøjde) ? manuelHøjde : null);
        const mPrPx = alt ? meterPrPixel(alt, model.hfov, p.w0) / p.sc : null;
        const len = mPrPx ? forventetLen(mPrPx) : +view.querySelector('#len').value;
        const id = ctx.getImageData(0, 0, p.w, p.h);
        const markers = findMedModel(id.data, p.w, p.h, len, +view.querySelector('#sens').value, mPrPx);
        const blob = await new Promise((ok) => cv.toBlob(ok, 'image/jpeg', 0.8));
        const tAbs = meta?.abs != null ? meta.abs + (t - meta.t0) : forskud + t;
        flyvning.billeder.push({ t, tAbs, klip: ki, blob, url: URL.createObjectURL(blob), w: p.w, h: p.h, w0: p.w0, meta, alt, len, mPrPx, markers,
          px: halvBillede(id.data, p.w, p.h) }); // lille kopi: bruges til at se, om en fisk har forladt sin plads
        nr++;
        prog.value = Math.round((nr / Math.max(1, ialt)) * 100);
        txt.textContent = `${plan.length > 1 ? `Video ${ki + 1} af ${plan.length} · ` : ''}Billede ${nr} af ${ialt} · ${flyvning.billeder.reduce((s2, b) => s2 + b.markers.length, 0)} mulige karper indtil nu`;
        await new Promise((ok) => setTimeout(ok, 0)); // lad skærmen opdatere
      }
      forskud += p.k.dur + 5;
    }
    flyvning.billeder.sort((a, b) => a.tAbs - b.tAbs);
    // Læg billederne sammen og find fisk, der flytter sig
    flyvning.info = null;
    if (flyvning.billeder.length > 1) {
      txt.textContent = 'Lægger billederne sammen og leder efter fisk, der flytter sig …';
      prog.value = 0;
      try {
        flyvning.info = await placer(flyvning.billeder, { fremskridt: (f) => { prog.value = Math.round(f * 100); } });
        // Brug de forbedrede positioner og retninger på hvert billede (søkort, spots, grøde)
        if (flyvning.info.medGps) flyvning.billeder.forEach((b) => {
          const p = fraMeter(b.pos, flyvning.info.o);
          b.meta = { ...b.meta, lat: p.lat, lon: p.lon, retning: b.th, retningKilde: flyvning.info.retningKilde || b.meta.retningKilde };
        });
      } catch (e) { console.warn('Placering fejlede', e); }
    }
    $('#fly-start').disabled = false; $('#fly-stop').hidden = true; prog.hidden = true;
    txt.textContent = stop ? 'Stoppet. Du kan rette de billeder, der nåede at blive analyseret.' : `Færdig!${plan.length > 1 ? ` ${plan.length} videoer analyseret samlet.` : ''} Gå billederne igennem nedenfor.`;
    if (flyvning.info && !flyvning.info.matchet && flyvning.info.par) txt.textContent += ' Billederne kunne ikke matches – positionerne er kun fra GPS.';
    visKlip(); vælgKlip(aktivKlip);
    tegnFlyResultat(view);
    if (flyvning.billeder.length) visFlyBillede(view, 0);
  };
}

// ---------- Overflyvning ----------

function visFlyBillede(view, i) {
  if (!flyvning?.billeder[i]) return;
  const b = flyvning.billeder[i];
  const img = new Image();
  img.onload = () => {
    kilde = { type: 'video', meta: b.meta, sek: b.t };
    const alt = view.querySelector('#alt'); if (b.alt != null) alt.value = fmt(b.alt, 1);
    if (b.len) view.querySelector('#len').value = b.len;
    analyseFra(view, img, b.w0, b.h * (b.w0 / b.w), { idx: i, markers: b.markers });
    view.querySelector('#ana').scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  img.src = b.url;
}

// Fisk set på flere billeder tælles kun én gang (når der er GPS): inden for 1,5 m
function samletTal() {
  if (flyvning.info) {
    const r = bevægelse(flyvning.billeder, flyvning.info);
    flyvning.res = r;
    const o = flyvning.info.o;
    const alle = r.fisk.map((f) => ({ ...f, ...(o ? { lat: o.lat + f.W.n / 111320, lon: o.lon + f.W.e / (111320 * Math.cos((o.lat * Math.PI) / 180)) } : {}) }));
    const n = flyvning.billeder.reduce((s2, b) => s2 + b.markers.reduce((a, m) => a + m.n, 0), 0);
    return { sikre: tæl('sikker', alle), maaske: tæl('maaske', alle), dubletter: n - r.unikke, alle, r };
  }
  const alle = [];
  let medGps = true;
  for (const b of flyvning.billeder) {
    const geo = b.mPrPx && b.meta?.lat != null ? { lat: b.meta.lat, lon: b.meta.lon, mPrPx: b.mPrPx, retning: b.meta.retning } : null;
    if (!geo) medGps = false;
    for (const m of b.markers) alle.push({ ...m, ...(geo ? pixelTilGps(m.x, m.y, b.w, b.h, geo) : {}), billede: b });
  }
  if (!medGps) return { sikre: tæl('sikker', alle), maaske: tæl('maaske', alle), dubletter: null, alle };
  const unikke = [];
  let dubletter = 0;
  for (const m of alle) {
    const twin = unikke.find((u) => u.billede !== m.billede && afstand(u, m) < 1.5);
    if (twin) { dubletter += m.n; if (m.status === 'sikker') twin.status = 'sikker'; continue; }
    unikke.push({ ...m });
  }
  return { sikre: tæl('sikker', unikke), maaske: tæl('maaske', unikke), dubletter, alle: unikke };
}

function tegnFlyResultat(view) {
  const el = view?.querySelector('#fly-res');
  if (!el || !flyvning?.billeder.length) return;
  const st = samletTal();
  const cm = st.alle.filter((m) => m.cm != null).map((m) => m.cm);
  el.hidden = false;
  el.className = 'card';
  el.innerHTML = `
    <h2>🎬 Overflyvning: <b>${st.sikre}</b> sikre · <span class="blaa"><b>${st.maaske}</b> måske</span></h2>
    <p class="muted small">${flyvning.billeder.length} billeder. ${st.dubletter != null ? `${st.dubletter} fund var med på flere billeder og er kun talt én gang.` : 'Uden GPS (.SRT-fil) kan fisk, der er med på flere billeder, ikke fjernes som dubletter – tallet kan være for højt.'}${cm.length ? ` Størrelse: gns. ${Math.round(cm.reduce((a, b) => a + b, 0) / cm.length)} cm.` : ''}</p>
    ${st.r ? `<div class="bev-boks">
      <p>${st.r.bevæger ? `<b class="groen">🐟 ${st.r.bevæger} bevæger sig</b> mellem billederne – det er næsten sikkert fisk.` : 'Ingen tydelige fund flyttede sig mellem billederne.'}${st.r.hovedretning ? ` Flest svømmer mod <b>${st.r.hovedretning.navn}</b> (${st.r.hovedretning.antal} af ${st.r.bevæger}).` : ''}</p>
      <p class="muted small">${st.r.stille} fund ligger helt stille på to billeder – det kan være sten, grøde eller fisk, der hviler. Fund på kun ét billede kan ikke tjekkes.${flyvning.info.medGps ? '' : ' Uden GPS kendes retningen kun i forhold til billedet.'}</p>
      ${flyvning.info.medGps && st.r.bevæger ? `<div class="rose">${['N', 'NØ', 'Ø', 'SØ', 'S', 'SV', 'V', 'NV'].map((n, i) => `<span style="--a:${i * 45}deg;--l:${Math.max(0.15, st.r.retninger[i] / Math.max(...st.r.retninger))}"><i></i><b>${n}</b>${st.r.retninger[i] || ''}</span>`).join('')}</div>` : ''}
      ${st.r.bevæger ? '<button type="button" class="ghost sm" id="bev-sikre">✓ Gør alle, der bevæger sig, til sikre</button>' : ''}
    </div>
    <div id="mosaik-vis"><button type="button" class="ghost sm" id="mos-knap">🧩 Vis søen som ét billede</button></div>` : ''}
    <div class="fly-grid">${flyvning.billeder.map((b, i) => `
      <button type="button" class="fly-b ${state?.flyIdx === i ? 'aktiv' : ''}" data-fb="${i}">
        <img src="${b.url}" alt="">
        <span>${flyvning.klip?.length > 1 ? `V${b.klip + 1} ` : ''}${Math.floor(b.t / 60)}:${String(Math.floor(b.t % 60)).padStart(2, '0')} · ${tæl('sikker', b.markers)}✓ ${tæl('maaske', b.markers)}?${b.markers.some((m) => m.spor?.status === 'bevæger') ? ` <i class="groen">↗${b.markers.filter((m) => m.spor?.status === 'bevæger').length}</i>` : ''}</span>
      </button>`).join('')}</div>`;
  el.querySelectorAll('[data-fb]').forEach((k) => k.onclick = () => visFlyBillede(view, +k.dataset.fb));
  el.querySelector('#bev-sikre')?.addEventListener('click', () => {
    flyvning.billeder.forEach((b) => b.markers.forEach((m) => { if (m.spor?.status === 'bevæger') m.status = 'sikker'; }));
    if (state?.flyIdx != null) { state.markers = flyvning.billeder[state.flyIdx].markers.map((m) => ({ ...m })); draw(view, false); }
    tegnFlyResultat(view);
  });
  el.querySelector('#mos-knap')?.addEventListener('click', () => visMosaik(el));
  if (flyvning.mosaik) visMosaik(el, true);
}

// Ét samlet billede af overflyvningen
async function visMosaik(el, genbrug = false) {
  const boks = el.querySelector('#mosaik-vis');
  if (!boks || !flyvning?.info) return;
  if (!genbrug || !flyvning.mosaik) {
    boks.innerHTML = '<p class="muted small">Lægger billederne sammen …</p>';
    flyvning.mosaik = await tegnMosaik(flyvning.billeder, flyvning.info, flyvning.res?.fisk || []);
  }
  const m = flyvning.mosaik;
  boks.innerHTML = `<h3>🧩 Søen som ét billede</h3>
    <p class="muted small">${flyvning.info.medGps ? 'Nord er op. Gemmes på søkortet sammen med overflyvningen.' : 'Uden GPS er billedet kun lagt sammen ud fra billederne selv (ikke på kortet).'} ${flyvning.info.matchet}/${flyvning.info.par} billeder blev matchet. Kan have små skævheder, hvor billederne mødes.</p>
    <div class="mosaik-wrap"></div>
    <div class="row-btns"><button type="button" class="ghost sm" id="mos-dl">Hent billede</button><button type="button" class="ghost sm" id="mos-ny">🔄 Opdater</button></div>`;
  const img = new Image(); img.src = m.canvas.toDataURL('image/jpeg', 0.85); img.alt = 'Søkort-mosaik';
  img.onclick = () => window.open(img.src, '_blank');
  boks.querySelector('.mosaik-wrap').append(img);
  boks.querySelector('#mos-dl').onclick = () => { const a = document.createElement('a'); a.href = img.src; a.download = `soekort-${today()}.jpg`; a.click(); };
  boks.querySelector('#mos-ny').onclick = () => { flyvning.mosaik = null; visMosaik(el); };
}

async function gemFlyvning(view, f) {
  const cv = document.createElement('canvas');
  const cx = cv.getContext('2d', { willReadFrequently: true });
  const flyId = uid(), kl = gyldigTid(f.kl.value) ? f.kl.value : null, now = new Date().toISOString();
  const place = f.place.value.trim(), date = f.date.value || today();
  const gs = grodeIndstillinger(view);
  const st = samletTal(); // også bevægelse
  let n = 0;
  for (const b of flyvning.billeder) {
    const geo = b.mPrPx && b.meta?.lat != null ? { lat: b.meta.lat, lon: b.meta.lon, alt: b.alt, mPrPx: b.mPrPx, retning: b.meta.retning ?? null } : null;
    // Grøde og grødefrie spots på hvert billede
    cv.width = b.w; cv.height = b.h;
    cx.drawImage(b.bitmap || await createImageBitmap(b.blob), 0, 0, b.w, b.h);
    const gr = klassificer(cx.getImageData(0, 0, b.w, b.h).data, b.w, b.h, gs);
    const gSpots = findSpots(gr, b.mPrPx, gs.minM2).map((sp) => ({ ...sp, ...(geo ? pixelTilGps(sp.x, sp.y, b.w, b.h, geo) : {}) }));
    await db.put('drone', {
      id: uid(), flyId, date, kl, place, note: f.note.value.trim(),
      count: b.markers.reduce((s2, m) => s2 + m.n, 0), sikre: tæl('sikker', b.markers), maaske: tæl('maaske', b.markers),
      markers: b.markers.map((m) => ({ x: Math.round(m.x), y: Math.round(m.y), n: m.n, manual: !!m.manual, status: m.status || 'sikker', cm: m.cm ?? null,
        ...(m.spor?.status === 'bevæger' ? { bevæger: true, kurs: m.spor.kurs != null ? Math.round(m.spor.kurs) : null } : {}),
        ...(geo ? pixelTilGps(m.x, m.y, b.w, b.h, geo) : {}) })),
      geo: geo ? { ...geo, hjoerner: [[0, 0], [b.w, 0], [b.w, b.h], [0, b.h]].map(([x, y]) => pixelTilGps(x, y, b.w, b.h, geo)) } : null,
      grode: { andele: andele(gr), spots: gSpots },
      kilde: { type: 'video', sek: b.t, flyvning: true, video: flyvning.klip?.[b.klip] ?? null }, width: b.w, height: b.h, image: b.blob, createdAt: now,
    });
    n++;
  }
  // Søkort-mosaik + de samlede fisk (talt én gang, med svømmeretning)
  if (flyvning.info) {
    const mos = await tegnMosaik(flyvning.billeder, flyvning.info, flyvning.res?.fisk || []);
    const blob = await new Promise((ok) => mos.canvas.toBlob(ok, 'image/jpeg', 0.82));
    await db.put('drone', {
      id: uid(), type: 'mosaik', flyId, date, kl, place, note: f.note.value.trim(),
      count: st.sikre + st.maaske, sikre: st.sikre, maaske: st.maaske, bevæger: flyvning.res?.bevæger || 0,
      hovedretning: flyvning.res?.hovedretning || null, billeder: flyvning.billeder.length, videoer: flyvning.klip?.length || 1,
      bounds: mos.bounds, fisk: st.alle.filter((x) => x.lat != null).map((x) => ({ lat: +x.lat.toFixed(7), lon: +x.lon.toFixed(7), n: x.n, cm: x.cm, status: x.status, bevæger: x.bevæger, kurs: x.kurs != null ? Math.round(x.kurs) : null })),
      image: blob, width: mos.W, height: mos.H, createdAt: now,
    });
  }
  toast(`${n} billeder gemt${flyvning.info ? ' + søkort-mosaik' : ''}${flyvning.billeder.some((b) => b.meta?.lat != null) ? ' – og lagt på søkortet' : ''}`);
  flyvning.billeder.forEach((b) => { URL.revokeObjectURL(b.url); b.bitmap?.close?.(); });
  flyvning = null; state = null;
  mount(view.closest('main') || view);
}

// ---------- Analyse ----------

function analyseFra(view, source, w0, h0, forvalg = null) {
  const $ = (s) => view.querySelector(s);
  const scale = Math.min(1, MAX_W / w0);
  const w = Math.round(w0 * scale), h = Math.round(h0 * scale);
  const base = document.createElement('canvas');
  base.width = w; base.height = h;
  const bctx = base.getContext('2d', { willReadFrequently: true });
  bctx.drawImage(source, 0, 0, w, h);
  const pixels = bctx.getImageData(0, 0, w, h);

  state = { base, pixels, w, h, w0, markers: [], mask: null, settings: null, geo: null, flyIdx: forvalg?.idx ?? null,
    tryk: view.querySelector('input[name=tryk]:checked')?.value || 'karpe', fp: null, grode: null, grodeSpots: [], spotsHer: [], visGrode: view.querySelector('#vis-grode').checked };
  $('#ana').hidden = false;
  const meta = kilde?.meta || null;
  $('#alt').value = meta?.alt != null ? fmt(meta.alt + startHøjde(), 1) : $('#alt').value;
  $('#ret').value = meta?.retning != null ? Math.round(meta.retning) : '';
  const opdaterGeo = (saetLaengde) => {
    const model = DRONER.find((d) => d.id === $('#model').value) || DRONER[0];
    const alt = parseFloat(String($('#alt').value).replace(',', '.'));
    const ret = parseFloat(String($('#ret').value).replace(',', '.'));
    const mPrPx = Number.isFinite(alt) && alt > 0 ? meterPrPixel(alt, model.hfov, w0) / scale : null; // pr. arbejdspixel
    state.mPrPx = mPrPx;
    state.geo = mPrPx && meta?.lat != null ? { lat: meta.lat, lon: meta.lon, alt, mPrPx, retning: Number.isFinite(ret) ? ret : null } : null;
    if (saetLaengde && mPrPx) $('#len').value = forventetLen(mPrPx);
    const dele = [];
    dele.push(mPrPx ? `📏 ${fmt(mPrPx * 100, 2)} cm pr. pixel (${fmt(alt, 1)} m over vandet${meta?.alt != null && startHøjde() ? ` = ${fmt(meta.alt, 1)} + ${fmt(startHøjde(), 1)}` : ''}) · ${KLARHED[klarhed()].kort}` : '📏 Ingen højde: angiv flyvehøjden under "Målestok og position" for at få karpernes længde i cm.');
    dele.push(meta?.lat != null ? `📍 GPS ${meta.lat.toFixed(5)}, ${meta.lon.toFixed(5)}` : '📍 Ingen GPS (kan ikke lægges på søkortet)');
    if (meta?.lat != null) dele.push(Number.isFinite(ret) ? `🧭 Retning ${Math.round(ret)}°${meta?.retningKilde && Math.round(meta.retning) === Math.round(ret) ? ` (fra ${meta.retningKilde})` : ''}` : '🧭 Retning ukendt: indtast den, ellers antages nord opad');
    if (meta?.pitch != null && meta.pitch > -80) dele.push(`⚠️ Kameraet hælder (${Math.round(meta.pitch)}°). Størrelser og positioner bliver upræcise.`);
    if (meta?.zoom != null && meta.zoom > 1.05) dele.push(`⚠️ Zoom ${fmt(meta.zoom, 1)}x. Målestokken passer kun ved 1x.`);
    $('#geo').innerHTML = dele.map((d) => `<div>${d}</div>`).join('');
  };
  $('#model').onchange = () => { try { localStorage.setItem('drone-model', $('#model').value); } catch {} opdaterGeo(true); run(); };
  $('#alt').onchange = () => { opdaterGeo(true); run(); hentSpotsHer(); if (state.fp) state.fp.rPx = rPx(); };
  $('#ret').onchange = () => { opdaterGeo(false); hentSpotsHer(); };
  // Ny starthøjde eller klarhed: regn målestok, forventet størrelse og fund om
  state.genberegn = () => { if (meta?.alt != null) $('#alt').value = fmt(meta.alt + startHøjde(), 1); opdaterGeo(true); run(); hentSpotsHer(); };
  opdaterGeo(true);

  // Dato, kl. og sted udfyldes, hvis billedet/videoen fortæller det
  const f0 = $('#save-form');
  if (meta?.dato) f0.date.value = meta.dato;
  if (meta?.kl) f0.kl.value = meta.kl;
  // Dine gemte spots og pladser vises på billedet (kræver GPS)
  const hentSpotsHer = async () => {
    const pl = f0.place.value.trim();
    state.spotsHer = pl && state.geo ? (await hentSpots(pl)).map((sp) => ({ ...sp, ...gpsTilPixel(sp, w, h, state.geo) }))
      .filter((p) => p.x > -10 && p.y > -10 && p.x < w + 10 && p.y < h + 10) : [];
    draw(view, false);
  };
  f0.place.onchange = hentSpotsHer;
  if (!f0.place.value && meta?.lat != null) forslåSted(meta).then((pl) => { if (pl && !f0.place.value) { f0.place.value = pl; hentSpotsHer(); } });
  else hentSpotsHer();

  // Tryk-tilstand: karpe / foderplads / spot
  const hjælp = () => {
    $('#tryk-hjaelp').innerHTML = state.tryk === 'foder' ? 'Tryk på din <b>foderplads</b> (eller på et af dine gemte spots 📍). Appen tjekker karper, uklart vand og bobler i cirklen.'
      : state.tryk === 'spot' ? (state.geo ? 'Tryk, hvor du vil gemme et <b>spot</b>. Det kommer på kortet under 📏 Spots, hvor du får afstand og wraps fra din plads.' : '⚠️ Billedet har ingen GPS/højde. Spots kræver en DJI-video med .SRT-fil eller et DJI-billede.')
        : 'Tryk på en markering: <b>måske → sikker → fjernet</b>. Tryk et tomt sted for at tilføje en sikker karpe.';
    $('#fp-r-row').hidden = !(state.tryk === 'foder' || state.fp);
  };
  view.querySelectorAll('input[name=tryk]').forEach((r) => r.onchange = () => { state.tryk = r.value; hjælp(); });
  hjælp();
  // Foderpladsens radius i meter (eller pixels uden højde)
  const fpR = $('#fp-r');
  if (state.mPrPx) { fpR.min = 1; fpR.max = 15; fpR.step = 0.5; if (+fpR.value > 15) fpR.value = 3; } else { fpR.min = 10; fpR.max = 300; fpR.step = 5; if (+fpR.value < 10) fpR.value = 60; }
  const rPx = () => (state.mPrPx ? +fpR.value / state.mPrPx : +fpR.value);
  $('#fp-r-v').textContent = state.mPrPx ? `${fmt(+fpR.value, 1)} m` : `${fpR.value} px`;
  fpR.oninput = () => { $('#fp-r-v').textContent = state.mPrPx ? `${fmt(+fpR.value, 1)} m` : `${fpR.value} px`; if (state.fp) { state.fp.rPx = rPx(); visFoder(view); draw(view, false); } };
  $('#fp-res').hidden = true;

  // Grøde
  const grodeKør = () => {
    const gs = grodeIndstillinger(view);
    state.grode = klassificer(pixels.data, w, h, gs);
    state.grodeSpots = findSpots(state.grode, state.mPrPx, gs.minM2).map((sp) => ({ ...sp, ...(state.geo ? pixelTilGps(sp.x, sp.y, w, h, state.geo) : {}) }));
    visGrodeRes(view);
    if (state.fp) visFoder(view);
    draw(view, false);
  };
  state.grodeKør = grodeKør;
  let gTimer;
  ['#g-grode', '#g-bund', '#g-bred', '#g-min'].forEach((id) => { $(id).oninput = () => { grodeLabels(view); clearTimeout(gTimer); gTimer = setTimeout(grodeKør, 150); }; });
  grodeLabels(view);
  $('#vis-grode').onchange = (e) => { state.visGrode = e.target.checked; if (!state.grode) grodeKør(); else draw(view, false); };
  $('#grode-boks').ontoggle = (e) => { if (e.target.open && !state.grode) grodeKør(); };
  if (state.visGrode || $('#grode-boks').open) grodeKør(); else $('#grode-res').innerHTML = '';
  const cv = $('#cv');
  cv.width = w; cv.height = h;

  const settings = () => ({
    len: +$('#len').value,
    sens: +$('#sens').value,

  });
  let calib = false;
  let run = () => {
    const s = settings();
    $('#len-v').textContent = `${s.len} px`;
    $('#sens-v').textContent = `${s.sens}`;
    state.mask = null;
    state.markers = findMedModel(pixels.data, w, h, s.len, s.sens, state.mPrPx);
    state.settings = s;
    draw(view, calib);
  };
  let timer;
  const later = () => { clearTimeout(timer); timer = setTimeout(run, 120); };
  $('#len').oninput = () => { calib = true; $('#len-v').textContent = `${$('#len').value} px`; draw(view, true); later(); };
  $('#len').onchange = () => { calib = false; draw(view, false); };
  $('#sens').oninput = later;

  $('#reset').onclick = run;

  cv.onclick = async (e) => {
    const r = cv.getBoundingClientRect();
    let x = ((e.clientX - r.left) / r.width) * w;
    let y = ((e.clientY - r.top) / r.height) * h;
    if (state.tryk === 'foder') {
      const tæt = state.spotsHer.find((sp) => Math.hypot(sp.x - x, sp.y - y) < 25 * Math.max(1, w / r.width));
      if (tæt) { x = tæt.x; y = tæt.y; }
      state.fp = { x, y, rPx: rPx(), spot: tæt?.navn || null };
      if (!state.grode) grodeKør();
      visFoder(view); hjælp(); draw(view, false);
      return;
    }
    if (state.tryk === 'spot') {
      if (!state.geo) { toast('Billedet har ingen GPS'); return; }
      const pl = f0.place.value.trim();
      if (!pl) { toast('Skriv søens navn under Sted først'); f0.place.focus(); return; }
      const ny = await gemSpot({ type: 'spot', place: pl, ...pixelTilGps(x, y, w, h, state.geo), kilde: 'drone' });
      toast(`📍 ${ny.navn} gemt – se 📏 Spots`);
      hentSpotsHer();
      return;
    }
    // Et tryk rammer en ring, der ligger under fingeren (ca. 10 px på skærmen – zoom ind med to fingre ved meget tætte fisk) – uanset karpens længde,
    // så fisk, der står tæt, kan markeres hver for sig. Nærmeste ring vælges.
    const rad = 10 * (w / r.width);
    let i = -1, bedst = rad;
    state.markers.forEach((m, k) => { const d = Math.hypot(m.x - x, m.y - y); if (d < bedst) { bedst = d; i = k; } });
    // måske → sikker → fjernet; tomt sted → ny sikker karpe
    if (i >= 0) { const m = state.markers[i]; if (m.status === 'maaske') m.status = 'sikker'; else state.markers.splice(i, 1); }
    else state.markers.push({ x, y, n: 1, manual: true, status: 'sikker', cm: null }); // egen markering: længden er ikke målt
    gemFlyBillede();
    if (state.fp) visFoder(view);
    draw(view, false);
  };

  $('#save-form').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    if (state.flyIdx != null) { await gemFlyvning(view, f); return; }
    const blob = await billedeBlob();
    if (!state.grode) state.grodeKør();
    const foder = state.fp ? tjekFoderplads({ data: pixels.data, w, h }, state.grode, state.markers, state.fp, state.mPrPx) : null;
    await db.put('drone', {
      id: uid(),
      date: f.date.value || today(),
      kl: gyldigTid(f.kl.value) ? f.kl.value : null,
      grode: { andele: andele(state.grode), spots: state.grodeSpots },
      foder: foder ? { ...foder, x: Math.round(state.fp.x), y: Math.round(state.fp.y), rPx: Math.round(state.fp.rPx), spot: state.fp.spot, ...(state.geo ? pixelTilGps(state.fp.x, state.fp.y, w, h, state.geo) : {}) } : null,
      place: f.place.value.trim(),
      note: f.note.value.trim(),
      count: antal(),
      sikre: tæl('sikker'), maaske: tæl('maaske'),
      markers: state.markers.map((m) => ({
        x: Math.round(m.x), y: Math.round(m.y), n: m.n, manual: !!m.manual, status: m.status || 'sikker', cm: m.cm ?? null,
        ...(state.geo ? pixelTilGps(m.x, m.y, w, h, state.geo) : {}),
      })),
      geo: state.geo ? { ...state.geo, hjoerner: [[0, 0], [w, 0], [w, h], [0, h]].map(([x, y]) => pixelTilGps(x, y, w, h, state.geo)) } : null,
      kilde: kilde ? { type: kilde.type, sek: kilde.sek ?? null } : null,
      settings: state.settings,
      width: w, height: h,
      image: blob,
      createdAt: new Date().toISOString(),
    });
    toast(state.geo ? 'Gemt – og lagt på søkortet' : 'Analysen er gemt');
    state = null;
    mount(view.closest('main') || view);
  };
  $('#traen').onclick = async () => {
    const knap = $('#traen'); knap.disabled = true; knap.textContent = 'Laver filen …';
    try {
      const tilUrl = (blob) => new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(blob); });
      const ud = (m) => ({ x: Math.round(m.x * 10) / 10, y: Math.round(m.y * 10) / 10, status: m.status || 'sikker', manual: !!m.manual, n: m.n || 1 });
      const f = $('#save-form');
      let billeder;
      if (state.flyIdx != null && flyvning) {
        gemFlyBillede();
        // Hele overflyvningen: billeder, hvor du har sat eller bekræftet fisk (+ det billede, du står på)
        billeder = await Promise.all(flyvning.billeder.filter((b, i) => i === state.flyIdx || b.markers.some((m) => m.manual || m.status === 'sikker'))
          .map(async (b) => ({ navn: `${flyvning.klip?.[b.klip] || 'video'} ${b.t.toFixed(1)} s`, w: b.w, h: b.h, mPrPx: b.mPrPx, alt: b.alt, meta: b.meta ? { lat: b.meta.lat, lon: b.meta.lon, dato: b.meta.dato, kl: b.meta.kl } : null, kilde: { video: flyvning.klip?.[b.klip] || null, sek: b.t }, markers: b.markers.map(ud), jpeg: await tilUrl(b.blob) })));
      } else {
        const blob = await new Promise((ok) => state.base.toBlob(ok, 'image/jpeg', 0.92));
        billeder = [{ navn: kilde?.sek != null ? `video ${kilde.sek.toFixed(1)} s` : 'billede', w, h, mPrPx: state.mPrPx, alt: parseFloat(String($('#alt').value).replace(',', '.')) || null,
          meta: kilde?.meta ? { lat: kilde.meta.lat, lon: kilde.meta.lon, dato: kilde.meta.dato, kl: kilde.meta.kl } : null, kilde: kilde ? { type: kilde.type, sek: kilde.sek ?? null } : null, markers: state.markers.map(ud), jpeg: await tilUrl(blob) }];
      }
      const pakke = { app: 'Karpeloggen', type: 'træning', version: 1, laget: new Date().toISOString(), sted: f.place.value.trim() || null, billeder };
      const navn = `karpe-traening-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}.json`;
      const fil = new File([JSON.stringify(pakke)], navn, { type: 'application/json' });
      const antal = billeder.reduce((s2, b) => s2 + b.markers.filter((m) => m.status === 'sikker').length, 0);
      let delt = false;
      try { if (navigator.canShare?.({ files: [fil] })) { await navigator.share({ files: [fil], title: navn }); delt = true; } } catch (e) { if (e.name === 'AbortError') delt = true; }
      if (!delt) { const a = document.createElement('a'); a.href = URL.createObjectURL(fil); a.download = navn; a.hidden = true; document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000); }
      toast(`${billeder.length} billede${billeder.length === 1 ? '' : 'r'} med ${antal} fisk – upload filen i chatten med Claude`);
    } catch (e) { toast('Filen kunne ikke laves: ' + e.message); }
    knap.disabled = false; knap.textContent = '🧠 Send til træning';
  };
  $('#dl').onclick = async () => {
    const blob = await billedeBlob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `karper-${today()}.jpg`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  if (forvalg) {
    state.settings = settings();
    $('#len-v').textContent = `${state.settings.len} px`; $('#sens-v').textContent = `${state.settings.sens}`;
    state.markers = forvalg.markers.map((m) => ({ ...m }));
    draw(view, false);
  } else run();
  // Gennemgang af en overflyvning: forrige/næste billede
  const nav = $('#fly-nav');
  nav.hidden = state.flyIdx == null;
  if (state.flyIdx != null) {
    $('#fly-pos').textContent = `Billede ${state.flyIdx + 1} af ${flyvning.billeder.length}`;
    $('#fly-forr').disabled = state.flyIdx === 0;
    $('#fly-naeste').disabled = state.flyIdx >= flyvning.billeder.length - 1;
    $('#fly-forr').onclick = () => visFlyBillede(view, state.flyIdx - 1);
    $('#fly-naeste').onclick = () => visFlyBillede(view, state.flyIdx + 1);
    $('#gem-knap').textContent = '💾 Gem hele overflyvningen';
  } else $('#gem-knap').textContent = 'Gem analyse';
  // Når søgningen køres igen på et billede fra overflyvningen, gemmes de nye fund på billedet
  const kørOgGem = run; run = () => { kørOgGem(); gemFlyBillede(); };
  if (!forvalg) $('#ana').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function grodeIndstillinger(view) {
  const v = (id) => +view.querySelector(id).value;
  return { grode: v('#g-grode'), bund: v('#g-bund'), bred: v('#g-bred'), minM2: v('#g-min') };
}
function grodeLabels(view) {
  const g = grodeIndstillinger(view);
  view.querySelector('#g-grode-v').textContent = g.grode;
  view.querySelector('#g-bund-v').textContent = g.bund;
  view.querySelector('#g-bred-v').textContent = g.bred;
  view.querySelector('#g-min-v').textContent = state?.mPrPx ? `${g.minM2} m²` : `${g.minM2} (uden højde: relativ)`;
}
function visGrodeRes(view) {
  const el = view.querySelector('#grode-res');
  if (!state?.grode) { el.innerHTML = ''; return; }
  const a = andele(state.grode), sp = state.grodeSpots;
  el.innerHTML = `
    <div class="sizes">
      <span class="chip"><i class="sw" style="background:#46d25a"></i>Grøde <b>${Math.round(a.grode * 100)} %</b></span>
      <span class="chip"><i class="sw" style="background:#ffd66e"></i>Lys bund/vand <b>${Math.round(a.bund * 100)} %</b></span>
      <span class="chip"><i class="sw" style="background:#286ec8"></i>Åbent vand <b>${Math.round(a.vand * 100)} %</b></span>
      <span class="chip"><i class="sw" style="background:#96693c"></i>Bred <b>${Math.round(a.bred * 100)} %</b></span>
    </div>
    ${sp.length ? `<p class="small"><b>${sp.length} grødefri${sp.length > 1 ? 'e' : 't'} spot${sp.length > 1 ? 's' : ''}</b> (vises med nummer, når "Vis grøde" er slået til):</p>
    <ul class="g-spots">${sp.map((x, i) => `<li><b>${x.nr}</b> ${x.m2 != null ? `${fmt(x.m2, x.m2 < 10 ? 1 : 0)} m²` : ''}${x.bund ? ` · ${x.bund} % lys bund` : ''}${x.rand ? ' · <span class="muted">ved kanten</span>' : ''}${x.lat != null ? ` <button type="button" class="ghost sm" data-gsp="${i}">📍 Gem som spot</button>` : ''}</li>`).join('')}</ul>`
      : '<p class="muted small">Ingen grødefrie spots fundet. Prøv at justere "Grøde" eller "Mindste spot".</p>'}`;
  el.querySelectorAll('[data-gsp]').forEach((b) => b.onclick = async () => {
    const pl = view.querySelector('#save-form').place.value.trim();
    if (!pl) { toast('Skriv søens navn under Sted først'); return; }
    const x = sp[+b.dataset.gsp];
    const ny = await gemSpot({ type: 'spot', place: pl, lat: x.lat, lon: x.lon, kilde: 'drone', note: x.m2 ? `grødefrit ${fmt(x.m2, 0)} m²` : 'grødefrit' });
    b.disabled = true; b.textContent = `✓ ${ny.navn}`;
  });
}
function visFoder(view) {
  const el = view.querySelector('#fp-res');
  if (!state?.fp || !state.grode) { el.hidden = true; return; }
  const r = tjekFoderplads({ data: state.pixels.data, w: state.w, h: state.h }, state.grode, state.markers, state.fp, state.mPrPx);
  const karper = r.sikre + r.maaske, mudder = r.lyst - r.lystOmkring >= 15;
  el.hidden = false;
  el.innerHTML = `
    <h3>🎯 Foderplads${state.fp.spot ? `: ${esc(state.fp.spot)}` : ''}${r.arealM2 ? ` <span class="muted small">(${fmt(r.arealM2, 0)} m²)</span>` : ''}</h3>
    <p class="fp-dom">${r.sikre || mudder ? '👍 Der er tegn på fisk på pladsen.' : r.maaske ? '🤔 Måske fisk på pladsen – tjek de blå markeringer.' : 'Ingen tydelige tegn på fisk på pladsen lige nu.'}</p>
    <ul class="fp-liste">
      <li>🐟 <b>${r.sikre}</b> sikre + <b>${r.maaske}</b> måske karper${r.gange != null && karper ? ` – ${r.gange >= 1.5 ? `<b>${fmt(r.gange, 1)}× så tæt</b> som` : 'ca. som'} resten af billedet` : ''}</li>
      <li>🟡 Lyst/uklart vand: <b>${r.lyst} %</b> (omkring pladsen: ${r.lystOmkring} %)${mudder ? ' → <b>mulig mudder-sky</b> (karper der roder i bunden) – eller lys bund.' : ''}</li>
      <li>✨ <b>${r.prikker}</b> små lyse prikker (kan være bobler – eller solglimt og småting)</li>
      <li>🌿 Grøde i cirklen: ${r.grode} %</li>
    </ul>
    <p class="muted small">Sammenlign med en flyvning over samme plads før du fodrede. Lys bund og mudder kan ligne hinanden.</p>`;
}
// Nærmeste sø, du har fisket eller gemt spots ved (inden for 2 km)
async function forslåSted(p) {
  const kand = [...(await db.getAll('trips')).filter((t) => t.lat != null), ...(await db.getAll('spots'))];
  let bedst = null, min = 2000;
  for (const k of kand) { const d = afstand(p, k); if (d < min && k.place) { min = d; bedst = k.place; } }
  return bedst;
}

// Gem rettelserne på det aktuelle billede i overflyvningen
function gemFlyBillede() {
  if (state?.flyIdx == null || !flyvning) return;
  flyvning.billeder[state.flyIdx].markers = state.markers.map((m) => ({ ...m }));
  tegnFlyResultat(document.querySelector('#dview'));
}

// Find karper: kandidater (lyse og mørke) + den trænede model. Alle fund er "måske".
function findMedModel(data, w, h, len, sens, mPrPx) {
  // Små/svage fisk (fx højt oppe eller gråt vejr) har deres egen model og flere kandidater
  const smaa = len < SMAA_GRAENSE;
  const { kandidater: k } = kandidater(data, w, h, smaa ? { len, maks: 2500, rang: 'lokal' } : { len });
  const t = tærskel(sens, smaa);
  let fund = k.map((c) => ({ ...c, p: sandsynlighed(c.e, smaa) })).filter((c) => c.p >= t);
  if (smaa) { // flere fund på samme lille fisk → behold det bedste
    const behold = [];
    for (const c of fund.sort((a, b) => b.p - a.p)) if (!behold.some((v) => Math.hypot(v.x - c.x, v.y - c.y) < Math.max(8, 0.8 * len))) behold.push(c);
    fund = behold;
  }
  return fund
    .map(({ e, ...c }) => ({ ...c, n: 1, status: 'maaske', cm: mPrPx ? Math.round((c.lengthPx * mPrPx * 100) / synlig()) : null, farve: kropFarve(data, w, h, c) }));
}

const antal = () => state.markers.reduce((s, m) => s + m.n, 0);
const tæl = (status, liste = state.markers) => liste.filter((m) => (m.status || 'sikker') === status).reduce((s, m) => s + m.n, 0);

function billedeBlob() {
  return new Promise((res) => document.querySelector('#cv').toBlob(res, 'image/jpeg', 0.85));
}

function draw(view, calib) {
  const cv = view.querySelector('#cv');
  if (!cv || !state) return;
  const ctx = cv.getContext('2d');
  const { w, h } = state;
  ctx.drawImage(state.base, 0, 0);
  const len = +view.querySelector('#len').value;
  if (state.visGrode && state.grode) { tegnOverlay(ctx, state.grode); tegnSpots(ctx, state.grodeSpots, w); }
  // Gemte pladser og spots
  ctx.save();
  ctx.font = `bold ${Math.max(12, Math.round(w / 80))}px system-ui, sans-serif`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  for (const sp of state.spotsHer || []) {
    ctx.fillStyle = sp.type === 'plads' ? '#e8cf86' : '#ff5a5a'; ctx.strokeStyle = '#000'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(sp.x, sp.y, Math.max(6, w / 160), 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,.75)'; ctx.strokeText(`${sp.type === 'plads' ? '🏕️' : '📍'} ${sp.navn}`, sp.x + 10, sp.y);
    ctx.fillStyle = '#fff'; ctx.fillText(`${sp.type === 'plads' ? '🏕️' : '📍'} ${sp.navn}`, sp.x + 10, sp.y);
  }
  if (state.fp) {
    ctx.fillStyle = 'rgba(242,193,78,.12)'; ctx.strokeStyle = '#f2c14e'; ctx.lineWidth = Math.max(2, w / 400); ctx.setLineDash([10, 6]);
    ctx.beginPath(); ctx.arc(state.fp.x, state.fp.y, state.fp.rPx, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); ctx.setLineDash([]);
  }
  ctx.restore();
  const r = Math.max(5, Math.min(10, len * 0.22)); // lille ring midt på fisken, så tætte stimer kan ses
  const lw = Math.max(2, w / 500);
  ctx.lineWidth = lw;
  ctx.font = `bold ${Math.max(11, Math.min(18, Math.round(len * 0.14)))}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  state.markers.forEach((m, i) => {
    const kl = m.cm != null ? størrelsesKlasse(m.cm) : null;
    const maaske = m.status === 'maaske';
    const bev = m.spor?.status === 'bevæger';
    ctx.strokeStyle = bev ? '#7CFC9A' : maaske ? '#4fc3f7' : kl ? kl[3] : '#f2c14e';
    ctx.setLineDash(maaske && !bev ? [6, 5] : []);
    if (bev && m.spor.pil) {
      const l = Math.hypot(m.spor.pil.dx, m.spor.pil.dy) || 1, L2 = Math.max(len * 0.9, Math.min(len * 2, l));
      pilXY(ctx, m.x, m.y, (m.spor.pil.dx / l) * L2, (m.spor.pil.dy / l) * L2, '#7CFC9A');
      ctx.lineWidth = lw; ctx.strokeStyle = '#7CFC9A';
    }
    ctx.beginPath();
    ctx.arc(m.x, m.y, r * Math.sqrt(m.n), 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    const label = m.n > 1 ? `~${m.n}` : m.cm != null ? `${m.cm}` : '';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(0,0,0,.7)';
    if (label) {
      ctx.strokeText(label, m.x, m.y - r * Math.sqrt(m.n) - 8);
      ctx.fillStyle = maaske ? '#bfe9ff' : '#fff';
      ctx.fillText(label, m.x, m.y - r * Math.sqrt(m.n) - 8);
    }
    ctx.lineWidth = lw;
  });
  if (calib) {
    ctx.save();
    ctx.translate(16 + len / 2, 16 + len / 4);
    ctx.fillStyle = 'rgba(242,193,78,.35)';
    ctx.strokeStyle = '#f2c14e';
    ctx.beginPath();
    ctx.ellipse(0, 0, len / 2, len / 5, 0, 0, Math.PI * 2);
    ctx.fill(); ctx.stroke();
    ctx.restore();
  }
  view.querySelector('#count').textContent = antal();
  view.querySelector('#n-sikre').textContent = tæl('sikker');
  view.querySelector('#n-maaske').textContent = tæl('maaske');
  // Urimeligt mange fund betyder næsten altid, at karpens længde på billedet er sat forkert
  const adv = view.querySelector('#for-mange');
  if (adv) adv.hidden = !(tæl('maaske') > 60 && !state.mPrPx);
  const med = state.markers.filter((m) => m.cm != null);
  view.querySelector('#sizes').innerHTML = med.length
    ? STR.map(([a, b, navn, farve]) => { const n = med.filter((m) => m.cm >= a && m.cm < b).length; return n ? `<span class="chip"><i class="sw" style="background:${farve}"></i>${navn}: <b>${n}</b></span>` : ''; }).join('') +
      `<span class="chip">Gns.: <b>${Math.round(med.reduce((s, m) => s + m.cm, 0) / med.length)} cm</b></span>`
    : '';
}

