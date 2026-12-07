// Spots og wraps: gem dine pladser og spots pr. sø, og se afstand i meter og wraps samt retning fra pladsen.
import * as db from './db.js';
import { esc, fmt, uid, toast } from './util.js';
import { afstand, kurs } from './dji.js';
import { hentLeaflet } from './sokort.js';
import { lag, ikon, STANDARD_CENTER } from './kortvaelger.js';
import { retning } from './vejr.js';

export const WRAPS = [
  { id: '12', navn: '12 ft stang (3,66 m)', m: 3.66 },
  { id: '13', navn: '13 ft stang (3,96 m)', m: 3.96 },
  { id: '10', navn: '10 ft stang (3,05 m)', m: 3.05 },
  { id: '6', navn: '6 ft (1,83 m)', m: 1.83 },
];
const læs = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const skriv = (k, v) => { try { localStorage.setItem(k, v); } catch { /* ok */ } };
export const wrapM = () => (WRAPS.find((w) => w.id === læs('wrap-len', '12')) || WRAPS[0]).m;
export const wrapsTekst = (m, wm = wrapM()) => {
  const w = Math.round((m / wm) * 2) / 2;
  return `${Math.floor(w)}${w % 1 ? '½' : ''} wrap${w === 1 ? '' : 's'}`;
};
export const retningTekst = (a, b) => { const k = kurs(a, b); return `${Math.round(k)}° ${retning(k)}`; };

export const hentSpots = async (sted) => (await db.getAll('spots')).filter((s) => !sted || s.place === sted);
export async function gemSpot(s) {
  const alle = await hentSpots(s.place);
  const nr = alle.filter((x) => x.type === s.type).length + 1;
  const ny = { id: uid(), navn: `${s.type === 'plads' ? 'Plads' : 'Spot'} ${nr}`, note: '', createdAt: new Date().toISOString(), ...s };
  await db.put('spots', ny);
  return ny;
}

let sted = null, tilstand = 'spot', map = null;

export async function mount(el) {
  const [trips, drone, spots] = await Promise.all([db.getAll('trips'), db.getAll('drone'), db.getAll('spots')]);
  const steder = [...new Set([...spots.map((s) => s.place), ...trips.map((t) => t.place), ...drone.map((d) => d.place), 'Vallensbæk Sø', 'Tueholm Sø'].filter(Boolean))];
  if (!steder.includes(sted)) sted = spots[0]?.place || trips.find((t) => t.lat != null)?.place || steder[0];
  const her = spots.filter((s) => s.place === sted);
  const pladser = her.filter((s) => s.type === 'plads'), mine = her.filter((s) => s.type === 'spot');
  const aktivNøgle = `aktiv-plads:${sted}`;
  let aktiv = pladser.find((p) => p.id === læs(aktivNøgle, '')) || pladser[0] || null;
  // Forslag: pladser fra fangster og grødefrie spots fra drone-analyser
  const fraFangst = trips.filter((t) => t.place === sted).flatMap((t) => t.catches).filter((c) => c.plads)
    .filter((c, i, a) => a.findIndex((x) => afstand(x.plads, c.plads) < 8) === i && !pladser.some((p) => afstand(p, c.plads) < 8));
  const grodeSpots = drone.filter((d) => d.place === sted && d.grode?.spots).flatMap((d) => d.grode.spots.filter((s) => s.lat != null).map((s) => ({ ...s, dato: d.date })))
    .filter((s) => !mine.some((m) => afstand(m, s) < 3))
    .filter((s, i, a) => a.findIndex((x) => afstand(x, s) < 3) === i); // samme spot fra flere billeder

  el.innerHTML = `
    <section class="card">
      <div class="trip-top"><h2>📏 Spots og wraps</h2><button type="button" class="ghost sm" id="sp-del">📤 Del spots</button></div>
      <label>Sø <input type="text" id="sp-sted" list="sp-steder" value="${esc(sted || '')}" autocomplete="off"></label>
      <label>Wraps med <select id="sp-wrap">${WRAPS.map((w) => `<option value="${w.id}" ${w.m === wrapM() ? 'selected' : ''}>${w.navn}</option>`).join('')}</select></label>
      <datalist id="sp-steder">${steder.map((s) => `<option value="${esc(s)}">`).join('')}</datalist>
      <p class="muted small">Sæt din plads 🏕️ og dine spots 📍 på luftfotoet. Appen viser afstand i meter og wraps og retningen fra pladsen. Markeringerne kan trækkes.</p>
      <div class="seg" id="sp-tilstand">
        <label><input type="radio" name="spt" value="plads" ${tilstand === 'plads' ? 'checked' : ''}><span>🏕️ Tryk = plads</span></label>
        <label><input type="radio" name="spt" value="spot" ${tilstand === 'spot' ? 'checked' : ''}><span>📍 Tryk = spot</span></label>
      </div>
    </section>
    <section class="card map-card"><div id="sp-kort"></div>
      <div class="legend"><span>🏕️ Plads</span><span>📍 Spot</span><span><i class="sw" style="background:#7bd88f"></i>Grødefrit (drone)</span><span><i class="sw" style="background:#bbb"></i>Plads fra fangst</span></div>
    </section>
    <section class="card">
      ${pladser.length > 1 ? `<label>Fra plads <select id="sp-aktiv">${pladser.map((p) => `<option value="${p.id}" ${p === aktiv ? 'selected' : ''}>${esc(p.navn)}</option>`).join('')}</select></label>` : ''}
      ${!aktiv ? '<p class="muted">Sæt først din plads 🏕️ på kortet.</p>' : !mine.length ? `<p class="muted">Fra <b>${esc(aktiv.navn)}</b>: sæt dine spots 📍 på kortet.</p>` : `
      <h3>Fra ${esc(aktiv.navn)}</h3>
      <ul class="sp-liste">${mine.map((s) => { const d = afstand(aktiv, s); return `
        <li>
          <div><b>${esc(s.navn)}</b>${s.note ? ` <span class="muted small">${esc(s.note)}</span>` : ''}</div>
          <div class="sp-tal"><span><b>${fmt(Math.round(d), 0)} m</b></span><span class="wraps"><b>${wrapsTekst(d)}</b></span><span>🧭 ${retningTekst(aktiv, s)}</span></div>
          <div class="row-btns"><button type="button" class="ghost sm" data-navn="${s.id}">✏️ Navn/note</button><button type="button" class="ghost sm danger" data-slet="${s.id}">Slet</button></div>
        </li>`; }).join('')}</ul>`}
      ${pladser.length ? `<details class="tune"><summary>Pladser (${pladser.length})</summary><ul class="sp-liste">${pladser.map((p) => `<li><b>${esc(p.navn)}</b><div class="row-btns"><button type="button" class="ghost sm" data-navn="${p.id}">✏️ Navn</button><button type="button" class="ghost sm danger" data-slet="${p.id}">Slet</button></div></li>`).join('')}</ul></details>` : ''}
      <p class="muted small">Sådan: sæt to wrap-pinde med én stang-længdes afstand, og vikl linen rundt om dem det antal gange, der står. Sigt i retningen (kompas) mod et fast punkt på den anden bred, og læg en klip på linen.</p>
    </section>`;

  el.querySelector('#sp-del').onclick = async () => {
    if (!her.length) { toast('Ingen spots eller pladser ved denne sø endnu'); return; }
    const { visDelDialog } = await import('./deling.js');
    visDelDialog({ sted, spotsAlene: true }, `Del spots og pladser ved ${sted}`);
  };
  el.querySelector('#sp-sted').onchange = (e) => { sted = e.target.value.trim(); mount(el); };
  el.querySelector('#sp-wrap').onchange = (e) => { skriv('wrap-len', e.target.value); mount(el); };
  el.querySelector('#sp-aktiv')?.addEventListener('change', (e) => { skriv(aktivNøgle, e.target.value); mount(el); });
  el.querySelectorAll('input[name=spt]').forEach((r) => r.onchange = () => { tilstand = r.value; });
  el.querySelectorAll('[data-slet]').forEach((b) => b.onclick = async () => { if (!confirm('Slet?')) return; await db.remove('spots', b.dataset.slet); mount(el); });
  el.querySelectorAll('[data-navn]').forEach((b) => b.onclick = async () => {
    const s = her.find((x) => x.id === b.dataset.navn);
    const navn = prompt('Navn', s.navn); if (navn == null) return;
    const note = s.type === 'spot' ? prompt('Note (fx dybde, bund, agn)', s.note || '') : s.note;
    await db.put('spots', { ...s, navn: navn.trim() || s.navn, note: (note ?? s.note ?? '').trim() });
    mount(el);
  });

  let L;
  try { L = await hentLeaflet(); } catch { el.querySelector('#sp-kort').textContent = 'Kortet kunne ikke indlæses.'; return; }
  if (map) { map.stop(); map.remove(); map = null; }
  const kendt = [...her, ...fraFangst.map((c) => c.plads), ...grodeSpots];
  const tur = trips.find((t) => t.place === sted && t.lat != null);
  const c0 = kendt[0] || tur || STANDARD_CENTER;
  map = L.map(el.querySelector('#sp-kort')).setView([c0.lat, c0.lon], kendt.length || tur ? 17 : STANDARD_CENTER.zoom);
  const { sat, osm } = lag(L); sat.addTo(map);
  L.control.layers({ Luftfoto: sat, Kort: osm }, null, { position: 'topright' }).addTo(map);

  const flyt = (s) => async (e) => { const ll = e.target.getLatLng(); await db.put('spots', { ...s, lat: +ll.lat.toFixed(6), lon: +ll.lng.toFixed(6) }); mount(el); };
  for (const p of pladser) {
    L.marker([p.lat, p.lon], { draggable: true, icon: ikon(L, '🏕️', 'plads') }).addTo(map)
      .bindTooltip(p.navn + (p === aktiv ? ' (valgt)' : ''), { direction: 'top', offset: [0, -24] })
      .on('dragend', flyt(p)).on('click', () => { skriv(aktivNøgle, p.id); mount(el); });
  }
  for (const s of mine) {
    const m = L.marker([s.lat, s.lon], { draggable: true, icon: ikon(L, '📍', 'spot') }).addTo(map).on('dragend', flyt(s));
    if (aktiv) {
      const d = afstand(aktiv, s);
      L.polyline([[aktiv.lat, aktiv.lon], [s.lat, s.lon]], { color: '#f2c14e', weight: 2, dashArray: '6 6' }).addTo(map);
      m.bindTooltip(`${esc(s.navn)}: ${Math.round(d)} m · ${wrapsTekst(d)}`, { permanent: true, direction: 'right', offset: [12, -14], className: 'sp-tip' });
    } else m.bindTooltip(esc(s.navn), { direction: 'top', offset: [0, -24] });
  }
  const forslag = (ll, tekst, gem) => {
    const mk = L.circleMarker(ll, { radius: 8, color: '#1f2a1c', weight: 1, fillColor: tekst.farve, fillOpacity: 0.8 }).addTo(map);
    const div = document.createElement('div');
    div.innerHTML = `${tekst.html}<br><button type="button" class="sm">${tekst.knap}</button>`;
    div.querySelector('button').onclick = async () => { await gem(); mount(el); };
    mk.bindPopup(div);
  };
  fraFangst.forEach((c) => forslag([c.plads.lat, c.plads.lon], { farve: '#bbb', html: `Plads fra fangst${c.weightKg ? ` (${fmt(c.weightKg)} kg)` : ''}`, knap: '🏕️ Gem som plads' },
    () => gemSpot({ type: 'plads', place: sted, lat: c.plads.lat, lon: c.plads.lon, kilde: 'fangst' })));
  grodeSpots.forEach((s) => forslag([s.lat, s.lon], { farve: '#7bd88f', html: `Grødefrit spot${s.m2 ? ` · ${fmt(s.m2, 0)} m²` : ''}${s.bund ? ` · ${s.bund} % lys bund` : ''}<br><span class="muted small">Drone ${s.dato}</span>`, knap: '📍 Gem som spot' },
    () => gemSpot({ type: 'spot', place: sted, lat: s.lat, lon: s.lon, kilde: 'drone', note: s.m2 ? `grødefrit ${fmt(s.m2, 0)} m²` : '' })));

  map.on('click', async (e) => {
    if (!sted) { toast('Skriv søens navn først'); return; }
    const ny = await gemSpot({ type: tilstand, place: sted, lat: +e.latlng.lat.toFixed(6), lon: +e.latlng.lng.toFixed(6), kilde: 'kort' });
    if (tilstand === 'plads') { skriv(aktivNøgle, ny.id); tilstand = 'spot'; }
    mount(el);
  });
  const alle = [...pladser, ...mine].map((s) => [s.lat, s.lon]);
  if (alle.length > 1) map.fitBounds(alle, { padding: [50, 50], maxZoom: 19, animate: false });
  setTimeout(() => map.invalidateSize(), 50);
}
