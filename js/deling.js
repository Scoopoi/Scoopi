// Del drone-analyser, søkort-mosaikker og spots med venner – uden server.
// "📤 Del" laver ÉN html-fil: åbnes den i en browser, ser man søkortet (virker uden appen);
// åbnes den i Karpeloggen ("📥 Åbn delt fil"), lægges indholdet ind i appen.
import * as db from './db.js';
import { esc, toast, datoTekst } from './util.js';

const FORMAT = 1;
const læs = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const skriv = (k, v) => { try { localStorage.setItem(k, v); } catch { /* ok */ } };

const tilDataUrl = (blob) => new Promise((ok, fejl) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = fejl; r.readAsDataURL(blob); });
const fraDataUrl = async (u) => (await fetch(u)).blob();
const mb = (n) => (n / 1e6).toLocaleString('da-DK', { maximumFractionDigits: 1 });

// Hvad skal deles? valg: { sted, flyId, ids, medBilleder, medSpots, dato }
async function vælg({ sted, flyId, ids, dato }) {
  const alle = await db.getAll('drone');
  let drone;
  if (ids) drone = alle.filter((d) => ids.includes(d.id));
  else if (flyId) drone = alle.filter((d) => d.flyId === flyId);
  else drone = alle.filter((d) => (d.place || 'Uden sted') === sted && (!dato || dato === 'alle' || d.date === dato) && (d.geo || d.type === 'mosaik'));
  const steder = [...new Set(drone.map((d) => d.place).filter(Boolean))];
  if (sted && !steder.includes(sted)) steder.push(sted);
  const spots = (await db.getAll('spots')).filter((s) => steder.includes(s.place));
  return { drone, spots, steder };
}

export async function lavPakke(valg) {
  const { drone, spots, steder } = await vælg(valg);
  const ud = [];
  for (const d of valg.spotsAlene ? [] : drone) {
    const { image, ...rest } = d;
    // Billeder: mosaikken er altid med; de enkelte drone-billeder kun hvis man vil
    const medBillede = image && (d.type === 'mosaik' || valg.medBilleder);
    ud.push({ ...rest, image: medBillede ? await tilDataUrl(image) : null });
  }
  return {
    app: 'Karpeloggen', format: FORMAT, af: valg.af || 'en ven', laget: new Date().toISOString(),
    steder, drone: ud, spots: valg.medSpots === false ? [] : spots,
  };
}

// Én html-fil med søkortet (Leaflet er bagt ind, så den virker uden appen) + data til import
export async function lavHtml(pakke) {
  const [ljs, lcss0] = await Promise.all(['./vendor/leaflet/leaflet.js', './vendor/leaflet/leaflet.css'].map((u) => fetch(u).then((r) => r.text())));
  // Leaflets små ikoner (fx lag-knappen) bages ind, så filen virker alene
  let lcss = lcss0;
  for (const navn of [...new Set(lcss0.match(/images\/[\w.-]+\.(?:png|svg)/g) || [])]) {
    try { lcss = lcss.split(navn).join(await tilDataUrl(await (await fetch(`./vendor/leaflet/${navn}`)).blob())); } catch { /* uden ikon */ }
  }
  const json = JSON.stringify(pakke).replace(/</g, '\\u003c');
  const titel = `Karpeloggen – ${pakke.steder.join(', ') || 'drone'}`;
  return `<!doctype html>
<html lang="da"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(titel)}</title>
<style>${lcss}</style>
<style>
:root{--bg:#f3efe2;--card:#fffdf6;--ink:#1f2a1c;--muted:#6b6b5a;--brand:#1f2a1c;--guld:#c9a24a;--line:#e2dccb}
@media (prefers-color-scheme:dark){:root{--bg:#141a12;--card:#1e261b;--ink:#eee8d4;--muted:#a9a58f;--line:#33402e}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{background:#1f2a1c;color:#f3e6bf;padding:14px 16px;border-bottom:3px solid var(--guld)}header h1{margin:0;font-size:1.2rem}header p{margin:2px 0 0;font-size:.85rem;opacity:.85}
main{max-width:1000px;margin:0 auto;padding:12px 16px 40px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin:12px 0}
#kort{height:62vh;min-height:320px;border-radius:10px}.kpis{display:flex;flex-wrap:wrap;gap:8px}.kpis div{flex:1;min-width:90px;background:var(--bg);border-radius:10px;padding:8px;text-align:center}.kpis b{display:block;font-size:1.3rem}.kpis span{font-size:.8rem;color:var(--muted)}
.legend{display:flex;flex-wrap:wrap;gap:6px 12px;font-size:.8rem;margin-top:8px;color:var(--muted)}.sw{display:inline-block;width:11px;height:11px;border-radius:50%;margin-right:4px;vertical-align:middle;border:1px solid #0006}
.gitter{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:6px}.gitter button{padding:0;border:0;background:none;cursor:zoom-in;position:relative}.gitter img{width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:6px;display:block}.gitter span{position:absolute;left:4px;bottom:4px;background:#000a;color:#fff;font-size:.72rem;padding:1px 6px;border-radius:99px}
.muted{color:var(--muted)}.small{font-size:.85rem}select{font:inherit;padding:6px;border-radius:8px}
#stor{position:fixed;inset:0;background:#000e;display:none;align-items:center;justify-content:center;z-index:2000}#stor img{max-width:100%;max-height:100%}
.pil{color:#7CFC9A;font-size:16px;text-shadow:0 0 3px #000;display:flex;align-items:center;justify-content:center}.pil span{display:block;width:44px;text-align:right}
.ikon{font-size:22px;line-height:1;text-shadow:0 0 3px #fff}
</style></head><body>
<header><h1>🎣 ${esc(titel)}</h1><p>Delt af ${esc(pakke.af)} · ${new Date(pakke.laget).toLocaleDateString('da-DK', { day: 'numeric', month: 'long', year: 'numeric' })}</p></header>
<main>
<section class="card"><div id="vaelg"></div><div class="kpis" id="kpis"></div></section>
<section class="card"><div id="kort"></div>
<div class="legend"><span><i class="sw" style="background:#4fc3f7"></i>Under 50 cm</span><span><i class="sw" style="background:#81c784"></i>50–70 cm</span><span><i class="sw" style="background:#ffb74d"></i>70–90 cm</span><span><i class="sw" style="background:#e57373"></i>Over 90 cm</span><span><i class="sw" style="background:#f2c14e"></i>Ukendt str.</span><span style="color:#3fbf5f">➤ svømmer</span><span><i class="sw" style="background:#7bd88f"></i>Grødefrit</span><span>📍 Spot · 🏕️ Plads</span></div>
<p class="muted small">Karperne er fundet automatisk og rettet til – tallene er et skøn. Brug lag-knappen øverst til højre.</p></section>
<section class="card" id="billeder-kort" hidden><h2 style="margin:0 0 8px;font-size:1.05rem">Billeder</h2><div class="gitter" id="billeder"></div></section>
<p class="muted small">Har du Karpeloggen? Gå til <b>Drone → 📥 Åbn delt fil</b> og vælg denne fil, så kommer kortet ind i din app.</p>
</main>
<div id="stor" onclick="this.style.display='none'"><img alt=""></div>
<script type="application/json" id="karpeloggen-data">${json}</script>
<script>${ljs}</script>
<script>
(function(){
var P=JSON.parse(document.getElementById('karpeloggen-data').textContent);
var STR=[[0,50,'#4fc3f7'],[50,70,'#81c784'],[70,90,'#ffb74d'],[90,999,'#e57373']];
function farve(cm){if(cm==null)return '#f2c14e';for(var i=0;i<STR.length;i++)if(cm>=STR[i][0]&&cm<STR[i][1])return STR[i][2];return STR[0][2]}
function afst(a,b){var R=6371000,r=Math.PI/180,dl=(b.lat-a.lat)*r,dn=(b.lon-a.lon)*r,h=Math.pow(Math.sin(dl/2),2)+Math.cos(a.lat*r)*Math.cos(b.lat*r)*Math.pow(Math.sin(dn/2),2);return 2*R*Math.asin(Math.sqrt(h))}
var steder=P.steder.length?P.steder:['Uden sted'],sted=steder[0];
var vaelg=document.getElementById('vaelg');
if(steder.length>1){vaelg.innerHTML='<label class="small">Sø <select id="s"></select></label>';var s=document.getElementById('s');steder.forEach(function(n){var o=document.createElement('option');o.textContent=n;s.append(o)});s.onchange=function(){sted=s.value;tegn()}}
var map=L.map('kort');
var sat=L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',{maxZoom:21,maxNativeZoom:19,attribution:'Luftfoto © Esri'}).addTo(map);
var osm=L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:21,maxNativeZoom:19,attribution:'© OpenStreetMap'});
var lag={mos:L.layerGroup().addTo(map),omr:L.layerGroup(),karper:L.layerGroup().addTo(map),grode:L.layerGroup().addTo(map),spots:L.layerGroup().addTo(map)};
L.control.layers({'Luftfoto':sat,'Kort':osm},{'🧩 Mosaik':lag.mos,'Billeder (omrids)':lag.omr,'🐟 Karper':lag.karper,'🌿 Grødefrie spots':lag.grode,'📍 Spots':lag.spots},{position:'topright'}).addTo(map);
function tegn(){
 for(var k in lag)lag[k].clearLayers();
 var D=P.drone.filter(function(d){return (d.place||'Uden sted')===sted});
 var mos=D.filter(function(d){return d.type==='mosaik'&&d.bounds}),bil=D.filter(function(d){return d.type!=='mosaik'});
 var pkt=[],karper=[],gs=[];
 mos.forEach(function(d){var b=[[d.bounds[0].lat,d.bounds[0].lon],[d.bounds[1].lat,d.bounds[1].lon]];if(d.image)L.imageOverlay(d.image,b).addTo(lag.mos);pkt.push(b[0],b[1]);(d.fisk||[]).forEach(function(f){karper.push(f)})});
 bil.forEach(function(d){if(d.geo&&d.geo.hjoerner){var h=d.geo.hjoerner.map(function(p){return[p.lat,p.lon]});L.polygon(h,{color:'#fff',weight:1,dashArray:'4 4',fill:false}).addTo(lag.omr);pkt=pkt.concat(h)}
  if(!mos.length||!mos.some(function(m){return m.flyId&&m.flyId===d.flyId}))(d.markers||[]).forEach(function(m){if(m.lat!=null&&!karper.some(function(k){return afst(k,m)<1.5}))karper.push(m)});
  ((d.grode&&d.grode.spots)||[]).forEach(function(s){if(s.lat!=null&&!gs.some(function(g){return afst(g,s)<3}))gs.push(s)})});
 karper.forEach(function(k){var r=k.cm?Math.max(4,Math.min(12,k.cm/8)):5;
  L.circleMarker([k.lat,k.lon],{radius:r*Math.sqrt(k.n||1),color:k.bevæger?'#7CFC9A':'#000',weight:k.bevæger?2:1,fillColor:farve(k.cm),fillOpacity:.9}).addTo(lag.karper).bindPopup((k.n>1?'Gruppe på ca. '+k.n+' karper':k.cm?'Karpe ca. '+k.cm+' cm':'Karpe')+(k.bevæger?'<br>Svømmer':''));
  if(k.bevæger&&k.kurs!=null)L.marker([k.lat,k.lon],{interactive:false,icon:L.divIcon({className:'pil',html:'<span style="transform:rotate('+(k.kurs-90)+'deg)">➤</span>',iconSize:[44,44],iconAnchor:[22,22]})}).addTo(lag.karper);
  pkt.push([k.lat,k.lon])});
 gs.forEach(function(s){L.circle([s.lat,s.lon],{radius:Math.max(1.5,Math.sqrt((s.m2||4)/Math.PI)),color:'#1f2a1c',weight:1,fillColor:'#7bd88f',fillOpacity:.55}).addTo(lag.grode).bindPopup('Grødefrit spot'+(s.m2?' · '+Math.round(s.m2)+' m²':''))});
 P.spots.filter(function(s){return s.place===sted}).forEach(function(s){L.marker([s.lat,s.lon],{icon:L.divIcon({className:'ikon',html:s.type==='plads'?'🏕️':'📍',iconSize:[28,28],iconAnchor:[14,24]})}).addTo(lag.spots).bindTooltip(s.navn+(s.note?' – '+s.note:''));pkt.push([s.lat,s.lon])});
 if(pkt.length)map.fitBounds(pkt,{padding:[20,20],maxZoom:19,animate:false});else map.setView([55.637,12.37],14);
 var sum=karper.reduce(function(a,k){return a+(k.n||1)},0),sv=karper.filter(function(k){return k.bevæger}).length,cm=karper.filter(function(k){return k.cm}).map(function(k){return k.cm});
 document.getElementById('kpis').innerHTML='<div><b>'+sum+'</b><span>karper (skøn)</span></div><div><b>'+sv+'</b><span>svømmer</span></div><div><b>'+(cm.length?Math.round(cm.reduce(function(a,b){return a+b},0)/cm.length):'–')+'</b><span>gns. cm</span></div><div><b>'+gs.length+'</b><span>grødefri spots</span></div>';
 var g=document.getElementById('billeder'),med=D.filter(function(d){return d.image});document.getElementById('billeder-kort').hidden=!med.length;g.innerHTML='';
 med.forEach(function(d){var b=document.createElement('button');b.innerHTML='<img alt="" src="'+d.image+'"><span>'+(d.type==='mosaik'?'🧩 Mosaik':(d.count||0)+' karper')+'</span>';b.onclick=function(){var s=document.getElementById('stor');s.querySelector('img').src=d.image;s.style.display='flex'};g.append(b)});
}
tegn();
})();
</script></body></html>`;
}

// Del filen (telefonens del-menu), ellers hent den
export async function delFil(navn, html, tekst, ekstra = []) {
  const fil = new File([html], navn, { type: 'text/html' });
  const filer = [fil, ...ekstra];
  try {
    if (navigator.canShare?.({ files: filer })) { await navigator.share({ files: filer, title: navn, text: tekst }); return 'delt'; }
    if (navigator.canShare?.({ files: [fil] })) { await navigator.share({ files: [fil], title: navn, text: tekst }); return 'delt'; }
  } catch (e) { if (e.name === 'AbortError') return 'annulleret'; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(fil); a.download = navn; a.hidden = true; document.body.append(a); a.click();
  setTimeout(() => a.remove(), 1000);
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  return 'hentet';
}

// Dialog: hvad skal med? Viser størrelsen og deler.
export async function visDelDialog(valg, overskrift) {
  const { drone, spots, steder } = await vælg(valg);
  const flyvninger = new Set(drone.map((d) => d.flyId || d.id)).size;
  const billeder = drone.filter((d) => d.type !== 'mosaik' && d.image);
  const mos = drone.filter((d) => d.type === 'mosaik');
  const str = (medB) => drone.reduce((s, d) => s + ((d.type === 'mosaik' || medB) && d.image ? d.image.size * 1.37 : 0), 0) + 200e3;
  const ark = document.createElement('div');
  ark.className = 'sheet';
  ark.innerHTML = `
    <div class="sheet-box del-boks">
      <h2>📤 ${esc(overskrift)}</h2>
      <p class="small">${steder.length ? `<b>${esc(steder.join(', '))}</b> · ` : ''}${valg.spotsAlene ? '' : `${flyvninger} overflyvning${flyvninger === 1 ? '' : 'er'}/analyse${flyvninger === 1 ? '' : 'r'}${mos.length ? `, ${mos.length} søkort-mosaik${mos.length > 1 ? 'ker' : ''}` : ''} · `}${spots.length} spots/pladser</p>
      ${!valg.spotsAlene && billeder.length ? `<label class="check"><input type="checkbox" id="del-bil" checked> Med alle ${billeder.length} drone-billeder</label>` : ''}
      ${!valg.spotsAlene ? `<label class="check"><input type="checkbox" id="del-spots" ${spots.length ? 'checked' : 'disabled'}> Med mine spots og pladser (${spots.length})</label>` : ''}
      <label>Dit navn (vises for modtageren) <input type="text" id="del-af" value="${esc(læs('mit-navn', 'Scoopi'))}"></label>
      <p class="muted small">Du får én fil, som du kan sende med fx Messenger, SMS eller mail. Vennen kan åbne den i en browser og se kortet – også uden appen. Har vennen Karpeloggen, kan filen åbnes under <b>Drone → 📥 Åbn delt fil</b>. Selve videoerne deles ikke (de er for store) – kun billederne, kortet og tallene.</p>
      <p class="small" id="del-str"></p>
      <div class="actions"><button type="button" class="ghost" id="del-luk">Annullér</button><button type="button" id="del-ok">📤 Del</button></div>
    </div>`;
  document.body.append(ark);
  const $ = (s) => ark.querySelector(s);
  const visStr = () => { $('#del-str').textContent = `Filen fylder ca. ${mb(str($('#del-bil')?.checked ?? false))} MB.`; };
  $('#del-bil')?.addEventListener('change', visStr); visStr();
  const luk = () => ark.remove();
  $('#del-luk').onclick = luk;
  ark.addEventListener('click', (e) => { if (e.target === ark) luk(); });
  $('#del-ok').onclick = async () => {
    const af = $('#del-af').value.trim() || 'en ven'; skriv('mit-navn', af);
    $('#del-ok').disabled = true; $('#del-ok').textContent = 'Laver filen …';
    try {
      const pakke = await lavPakke({ ...valg, af, medBilleder: $('#del-bil')?.checked ?? false, medSpots: valg.spotsAlene ? true : $('#del-spots')?.checked });
      const html = await lavHtml(pakke);
      const ren = (t) => t.replace(/æ/g, 'ae').replace(/ø/g, 'oe').replace(/å/g, 'aa').replace(/Æ/g, 'Ae').replace(/Ø/g, 'Oe').replace(/Å/g, 'Aa').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '');
      const navn = `Karpeloggen-${ren(steder[0] || 'drone')}-${new Date().toISOString().slice(0, 10)}.html`;
      // Mosaikken som billede, så den kan ses direkte i fx Messenger
      const ekstra = [];
      const m = mos.find((d) => d.image);
      if (m) ekstra.push(new File([m.image], `${navn.replace(/\.html$/, '')}-mosaik.jpg`, { type: 'image/jpeg' }));
      const svar = await delFil(navn, html, `${af} har delt ${steder.join(', ') || 'drone-kort'} fra Karpeloggen`, ekstra);
      luk();
      if (svar === 'hentet') toast('Filen er hentet – send den til din ven');
      else if (svar === 'delt') toast('Delt 📤');
    } catch (e) { $('#del-ok').disabled = false; $('#del-ok').textContent = '📤 Del'; toast(`Kunne ikke dele: ${e.message}`); }
  };
}

// Læs en delt fil (html fra "Del" – eller ren json) ind i appen
export async function importér(fil) {
  const tekst = await fil.text();
  let pakke;
  const m = tekst.match(/<script type="application\/json" id="karpeloggen-data">([\s\S]*?)<\/script>/);
  try { pakke = JSON.parse(m ? m[1] : tekst); } catch { throw new Error('Filen er ikke en delt Karpeloggen-fil.'); }
  if (pakke?.app !== 'Karpeloggen' || !Array.isArray(pakke.drone)) throw new Error('Filen er ikke en delt Karpeloggen-fil.');
  const delt = { af: pakke.af || 'en ven', dato: pakke.laget };
  const id = (x) => (x == null ? x : String(x).startsWith('delt-') ? x : `delt-${x}`);
  let n = 0, s = 0;
  for (const d of pakke.drone) {
    const { image, ...rest } = d;
    await db.put('drone', { ...rest, id: id(d.id), flyId: id(d.flyId) ?? undefined, delt, image: image ? await fraDataUrl(image) : null });
    n++;
  }
  const mine = await db.getAll('spots');
  for (const sp of pakke.spots || []) {
    if (mine.some((x) => x.id === sp.id)) continue; // egne spots, der er delt tilbage
    await db.put('spots', { ...sp, id: id(sp.id), navn: `${sp.navn} (${delt.af})`, delt });
    s++;
  }
  return { analyser: n, spots: s, af: delt.af, steder: pakke.steder || [] };
}

export const deltTekst = (d) => (d?.delt ? ` <span class="tag">📨 fra ${esc(d.delt.af)}</span>` : '');
export const importérTekst = (r) => `Fra ${r.af}: ${r.analyser} analyse${r.analyser === 1 ? '' : 'r'} og ${r.spots} spot${r.spots === 1 ? '' : 's'}${r.steder.length ? ` (${r.steder.join(', ')})` : ''}`;
export { datoTekst };
