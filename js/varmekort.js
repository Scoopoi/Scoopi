// "Hvor står de?": varmekort over, hvor karperne står i forskelligt vejr – ud fra dine drone-overflyvninger.
// Simpelt og forklarligt: karper pr. overflyvning i hvert felt (felter, der kun er fotograferet få gange, er usikre).
import * as db from './db.js';
import { esc, fmt, datoTekst, fangstDato } from './util.js';
import { hentLeaflet } from './sokort.js';
import { lag } from './kortvaelger.js';
import { tilMeter, fraMeter, afstand } from './dji.js';
import { retning } from './vejr.js';
import { fiskTekst } from './fisk.js';

const VIND = ['N', 'NØ', 'Ø', 'SØ', 'S', 'SV', 'V', 'NV'];
const TID = [['morgen', 'Morgen (4–10)', 4, 10], ['dag', 'Dag (10–16)', 10, 16], ['aften', 'Aften (16–22)', 16, 22], ['nat', 'Nat (22–4)', 22, 4]];
const TRYK = [['falder', 'Faldende tryk'], ['stabilt', 'Stabilt tryk'], ['stiger', 'Stigende tryk']];
const TEMP = [['kold', 'Under 10 °C', -99, 10], ['mild', '10–18 °C', 10, 18], ['varm', 'Over 18 °C', 18, 99]];
const filt = { sted: null, vind: 'alle', tid: 'alle', tryk: 'alle', temp: 'alle' };
let felt = 15, map = null;

const tidKlasse = (kl) => { if (!kl) return null; const h = +kl.slice(0, 2); return (TID.find(([, , a, b]) => (a < b ? h >= a && h < b : h >= a || h < b)) || [])[0] || null; };
const trykKlasse = (w) => { const a = w?.trykAendring12t; return a == null ? null : a <= -1 ? 'falder' : a >= 1 ? 'stiger' : 'stabilt'; };
const tempKlasse = (w) => (w?.tempC == null ? null : (TEMP.find(([, , a, b]) => w.tempC >= a && w.tempC < b) || [])[0]);
const vindKlasse = (w) => (w?.vindRetningGrader == null || w.vindMs < 1 ? null : retning(w.vindRetningGrader));

// Én overflyvning = alle billeder med samme flyId (eller ét enkelt billede)
function overflyvninger(gemte) {
  const g = new Map();
  for (const d of gemte) {
    if (!d.geo?.hjoerner || d.type === 'mosaik') continue;
    const k = d.flyId || d.id;
    (g.get(k) || g.set(k, []).get(k)).push(d);
  }
  return [...g.values()].map((bs) => {
    const w = bs.find((b) => b.weather)?.weather || null, kl = bs.find((b) => b.kl)?.kl || null;
    return { id: bs[0].flyId || bs[0].id, place: bs[0].place || 'Uden sted', date: bs[0].date, kl, weather: w, billeder: bs,
      vind: vindKlasse(w), tid: tidKlasse(kl), tryk: trykKlasse(w), temp: tempKlasse(w) };
  });
}

// Er et punkt inden for et billedes omrids (konveks firkant)?
function inde(p, poly) {
  let tegn = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const c = (b.e - a.e) * (p.n - a.n) - (b.n - a.n) * (p.e - a.e);
    if (c !== 0) { if (tegn && Math.sign(c) !== tegn) return false; tegn = Math.sign(c); }
  }
  return true;
}

// Beregn felter: karper pr. gang feltet er fotograferet
export function beregn(flyv, o, felt) {
  const celler = new Map();
  const nøgle = (e, n) => `${Math.floor(e / felt)},${Math.floor(n / felt)}`;
  const celle = (k) => celler.get(k) || celler.set(k, { k, gange: 0, karper: 0, cm: [] }).get(k);
  for (const f of flyv) {
    const dækket = new Set(), set = [];
    for (const b of f.billeder) {
      const poly = b.geo.hjoerner.map((p) => tilMeter(p, o));
      const es = poly.map((p) => p.e), ns = poly.map((p) => p.n);
      for (let e = Math.floor(Math.min(...es) / felt) * felt; e < Math.max(...es); e += felt)
        for (let n = Math.floor(Math.min(...ns) / felt) * felt; n < Math.max(...ns); n += felt)
          if (inde({ e: e + felt / 2, n: n + felt / 2 }, poly)) dækket.add(nøgle(e + felt / 2, n + felt / 2));
      // Karper (samme fisk på to billeder tælles én gang: inden for 1,5 m)
      for (const m of b.markers || []) {
        if (m.lat == null) continue;
        if (set.some((x) => x.b !== b && afstand(x, m) < 1.5)) continue;
        set.push({ ...m, b });
      }
    }
    dækket.forEach((k) => { celle(k).gange++; });
    for (const m of set) {
      const p = tilMeter(m, o), c = celle(nøgle(p.e, p.n));
      if (!dækket.has(c.k)) { dækket.add(c.k); c.gange++; }
      c.karper += m.n; if (m.cm) c.cm.push(m.cm);
    }
  }
  return [...celler.values()].map((c) => {
    const [x, y] = c.k.split(',').map(Number);
    return { ...c, x, y, pr: c.gange ? c.karper / c.gange : 0 };
  });
}

// Hvor i søen ligger et felt? (i forhold til midten af alle fotograferede felter)
function område(c, alle, felt) {
  const mx = alle.reduce((s, a) => s + a.x, 0) / alle.length, my = alle.reduce((s, a) => s + a.y, 0) / alle.length;
  const de = (c.x - mx) * felt, dn = (c.y - my) * felt;
  const spænd = Math.max(...alle.map((a) => Math.hypot((a.x - mx) * felt, (a.y - my) * felt)), 1);
  if (Math.hypot(de, dn) < spænd * 0.25) return 'midten af søen';
  const navne = { N: 'den nordlige del', NØ: 'den nordøstlige del', Ø: 'den østlige del', SØ: 'den sydøstlige del', S: 'den sydlige del', SV: 'den sydvestlige del', V: 'den vestlige del', NV: 'den nordvestlige del' };
  return navne[retning(((Math.atan2(de, dn) * 180) / Math.PI + 360) % 360)];
}
const bedst = (celler) => celler.filter((c) => c.gange >= 1 && c.karper > 0).sort((a, b) => b.pr - a.pr || b.gange - a.gange)[0];

export async function mount(el, gemte) {
  const trips = await db.getAll('trips');
  const alle = overflyvninger(gemte);
  const steder = [...new Set(alle.map((f) => f.place))].sort((a, b) => a.localeCompare(b, 'da'));
  if (!alle.length) {
    el.innerHTML = `<section class="card"><h2>🔥 Hvor står de?</h2>
      <p class="muted">Her lærer appen, <b>hvor karperne står i forskelligt vejr</b> – fx "ved sydvestenvind står de i den nordlige del".</p>
      <p class="muted small">Gem overflyvninger med GPS (DJI-video med .SRT-fil) og <b>klokkeslæt</b>. Appen henter selv vejret. Jo flere overflyvninger i forskelligt vejr, jo bedre bliver kortet.</p></section>`;
    return;
  }
  if (!steder.includes(filt.sted)) filt.sted = steder[0];
  const iSted = alle.filter((f) => f.place === filt.sted);
  const ok = (f) => (filt.vind === 'alle' || f.vind === filt.vind) && (filt.tid === 'alle' || f.tid === filt.tid)
    && (filt.tryk === 'alle' || f.tryk === filt.tryk) && (filt.temp === 'alle' || f.temp === filt.temp);
  const valgte = iSted.filter(ok);
  const o = iSted[0].billeder[0].geo;
  const celler = beregn(valgte, o, felt);
  const alleCeller = beregn(iSted, o, felt);
  const top = bedst(celler);
  const udenVejr = iSted.filter((f) => !f.weather).length;
  // Mønstre: hvor står de ved hver vindretning?
  const mønstre = VIND.map((v) => {
    const fl = iSted.filter((f) => f.vind === v);
    if (!fl.length) return null;
    const b = bedst(beregn(fl, o, felt));
    return b ? { v, n: fl.length, b, hvor: område(b, alleCeller, felt) } : null;
  }).filter(Boolean);
  const sel = (navn, liste, alleTekst) => `<select data-vf="${navn}" class="mini-select"><option value="alle">${alleTekst}</option>${liste.map(([v, t]) => `<option value="${v}" ${filt[navn] === v ? 'selected' : ''}>${t}</option>`).join('')}</select>`;
  // Fangster i samme vejr
  const fangster = trips.filter((t) => t.place === filt.sted).flatMap((t) => t.catches.map((c) => ({ c, t })))
    .filter((x) => x.c.spot || x.c.plads)
    .filter(({ c, t }) => { const w = c.weather || t.weather; const kl = c.time || t.start; return ok({ vind: vindKlasse(w), tid: tidKlasse(kl), tryk: trykKlasse(w), temp: tempKlasse(w) }); });

  el.innerHTML = `
    <section class="card">
      <h2>🔥 Hvor står de?</h2>
      <div class="filtre">
        <select data-vf="sted" class="mini-select">${steder.map((s) => `<option ${s === filt.sted ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select>
        ${sel('vind', VIND.map((v) => [v, `Vind fra ${v}`]), 'Al vind')}
        ${sel('tryk', TRYK, 'Alt tryk')}
        ${sel('tid', TID, 'Hele døgnet')}
        ${sel('temp', TEMP, 'Alle temp.')}
      </div>
      <p class="small">${valgte.length ? `<b>${valgte.length}</b> af ${iSted.length} overflyvning${iSted.length > 1 ? 'er' : ''} passer.` : `Ingen af dine ${iSted.length} overflyvninger passer med det valgte vejr.`}
      ${top ? ` Flest karper i <b>${område(top, alleCeller, felt)}</b>: ca. <b>${fmt(top.pr, 1)}</b> pr. gang${top.gange < 2 ? ' (kun fotograferet én gang – usikkert)' : ` (fotograferet ${top.gange} gange)`}.` : ''}</p>
      ${udenVejr ? `<p class="muted small">${udenVejr} overflyvning${udenVejr > 1 ? 'er' : ''} mangler vejr (kræver klokkeslæt og net – hentes automatisk).</p>` : ''}
      ${mønstre.length ? `<h3>Mønstre efter vindretning</h3><ul class="mønstre">${mønstre.map((m) => `<li>💨 Vind fra <b>${m.v}</b> → flest i <b>${m.hvor}</b> <span class="muted small">(${m.n} overflyvning${m.n > 1 ? 'er' : ''}, ca. ${fmt(m.b.pr, 1)} karper pr. gang)</span></li>`).join('')}</ul>
        <p class="muted small">Få overflyvninger = usikkert. Se det som et fingerpeg, ikke en facitliste.</p>` : ''}
    </section>
    <section class="card map-card">
      <div class="row-btns map-ctrl"><span class="small">Felter:</span>${[10, 15, 25].map((f) => `<button type="button" class="ghost sm ${f === felt ? 'on' : ''}" data-vfelt="${f}">${f} m</button>`).join('')}</div>
      <div id="vk-kort"></div>
      <div class="legend"><span><i class="sw" style="background:rgba(255,80,40,.75)"></i>Mange karper pr. gang</span><span><i class="sw" style="background:rgba(255,200,60,.4)"></i>Få</span><span><i class="sw sw-stiplet"></i>Ingen karper set</span><span>🎣 Fangst i samme vejr</span></div>
    </section>
    <section class="card"><h3>Overflyvninger</h3><ul class="vk-liste">${iSted.map((f) => `<li class="${ok(f) ? '' : 'muted'}">${datoTekst(f.date)}${f.kl ? ` kl. ${f.kl}` : ''} · ${f.billeder.length} billeder · ${f.billeder.reduce((s, b) => s + (b.count || 0), 0)} fund
      ${f.weather ? `<br><span class="small">💨 ${f.vind ? `${f.vind} ` : ''}${fmt(f.weather.vindMs, 1)} m/s · 🌡️ ${fmt(f.weather.tempC, 1)} °C · 🧭 ${f.tryk === 'falder' ? 'faldende' : f.tryk === 'stiger' ? 'stigende' : 'stabilt'} tryk</span>` : '<br><span class="small muted">Vejr mangler</span>'}</li>`).join('')}</ul></section>`;

  el.querySelectorAll('[data-vf]').forEach((s) => s.onchange = () => { filt[s.dataset.vf] = s.value; mount(el, gemte); });
  el.querySelectorAll('[data-vfelt]').forEach((b) => b.onclick = () => { felt = +b.dataset.vfelt; mount(el, gemte); });

  let L;
  try { L = await hentLeaflet(); } catch { return; }
  if (map) { map.stop(); map.remove(); map = null; }
  map = L.map(el.querySelector('#vk-kort'));
  const { sat, osm } = lag(L); sat.addTo(map);
  L.control.layers({ Luftfoto: sat, Kort: osm }, null, { position: 'topright' }).addTo(map);
  const max = Math.max(0.5, ...celler.map((c) => c.pr));
  const pkt = [];
  for (const c of (celler.length ? celler : alleCeller)) {
    const sw = fraMeter({ e: c.x * felt, n: c.y * felt }, o), ne = fraMeter({ e: (c.x + 1) * felt, n: (c.y + 1) * felt }, o);
    pkt.push([sw.lat, sw.lon], [ne.lat, ne.lon]);
    const a = celler.length ? c.pr / max : 0;
    const r = L.rectangle([[sw.lat, sw.lon], [ne.lat, ne.lon]], c.karper
      ? { color: '#ff5028', weight: c.gange < 2 ? 1 : 0, dashArray: c.gange < 2 ? '3 3' : null, fillColor: `rgb(255,${Math.round(200 - 150 * a)},40)`, fillOpacity: 0.25 + 0.5 * a }
      : { color: '#fff', weight: 1, opacity: 0.4, dashArray: '2 4', fill: false }).addTo(map);
    r.bindTooltip(c.karper ? `${fmt(c.pr, 1)} karper pr. gang · fotograferet ${c.gange}×${c.cm.length ? ` · gns. ${Math.round(c.cm.reduce((s, x) => s + x, 0) / c.cm.length)} cm` : ''}` : `Ingen karper set (fotograferet ${c.gange}×)`);
  }
  for (const { c, t } of fangster) {
    const p = c.spot || c.plads;
    L.marker([p.lat, p.lon], { icon: L.divIcon({ className: 'kort-ikon', html: '🎣', iconSize: [28, 28], iconAnchor: [14, 24] }) }).addTo(map)
      .bindPopup(`<div class="pop">${fiskTekst(c)}<br><span class="muted">${fangstDato(c, t)}</span></div>`);
    pkt.push([p.lat, p.lon]);
  }
  if (pkt.length) map.fitBounds(pkt, { padding: [20, 20], maxZoom: 19, animate: false });
  setTimeout(() => map.invalidateSize(), 50);
}
