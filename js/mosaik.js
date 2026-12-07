// Overflyvning: læg billederne sammen (GPS + billedmatch), find fisk der flytter sig mellem billederne,
// og tegn ét samlet billede (mosaik) af søen.
import { tilMeter, fraMeter, afstand } from './dji.js';

const rad = (d) => (d * Math.PI) / 180;

// Billedpixel -> lokale meter (øst, nord) for et placeret billede
export function tilVerden(b, x, y) {
  const m = b.skala, th = rad(b.th);
  const dx = (x - b.w / 2) * m, dy = (y - b.h / 2) * m;
  return { e: b.pos.e + dx * Math.cos(th) - dy * Math.sin(th), n: b.pos.n - (dx * Math.sin(th) + dy * Math.cos(th)) };
}
export function fraVerden(b, p) {
  const m = b.skala, th = rad(b.th);
  const ce = p.e - b.pos.e, cy = -(p.n - b.pos.n); // øst og "ned"
  const dx = ce * Math.cos(th) + cy * Math.sin(th), dy = -ce * Math.sin(th) + cy * Math.cos(th);
  return { x: b.w / 2 + dx / m, y: b.h / 2 + dy / m };
}

const hentBillede = async (b) => b.bitmap || (b.bitmap = await createImageBitmap(b.blob));

// Lille gråtone-flise, drejet så nord er op, til billedmatch
async function flise(b, R) {
  const img = await hentBillede(b);
  const diag = Math.hypot(b.w, b.h) * b.skala;
  const T = Math.ceil(diag / R) + 2;
  const c = new OffscreenCanvas(T, T), cx = c.getContext('2d', { willReadFrequently: true });
  cx.translate(T / 2, T / 2); cx.rotate(rad(b.th)); cx.scale(b.skala / R, b.skala / R);
  cx.drawImage(img, -b.w / 2, -b.h / 2, b.w, b.h);
  const d = cx.getImageData(0, 0, T, T).data;
  const g = new Float32Array(T * T);
  for (let i = 0; i < T * T; i++) g[i] = d[i * 4 + 3] > 250 ? d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11 : NaN;
  return { g, T };
}

// Normaliseret krydskorrelation for én forskydning (B's centrum i forhold til A's, i flise-pixels)
function ncc(A, B, ox, oy, trin) {
  let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  const dA = (A.T - B.T) / 2;
  for (let by = 0; by < B.T; by += trin) {
    const ay = Math.round(by + oy + dA);
    if (ay < 0 || ay >= A.T) continue;
    for (let bx = 0; bx < B.T; bx += trin) {
      const ax = Math.round(bx + ox + dA);
      if (ax < 0 || ax >= A.T) continue;
      const a = A.g[ay * A.T + ax], b = B.g[by * B.T + bx];
      if (a !== a || b !== b) continue; // NaN = uden for billedet
      n++; sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b;
    }
  }
  if (n < 400 / (trin * trin)) return { s: -1, n };
  const va = saa - (sa * sa) / n, vb = sbb - (sb * sb) / n;
  if (va <= 1e-6 || vb <= 1e-6) return { s: -1, n };
  return { s: (sab - (sa * sb) / n) / Math.sqrt(va * vb), n };
}

function søg(A, B, px, py, S, trin) {
  let best = { s: -2, x: px, y: py };
  for (let oy = py - S; oy <= py + S; oy += trin) for (let ox = px - S; ox <= px + S; ox += trin) {
    const r = ncc(A, B, ox, oy, 2);
    if (r.s > best.s) best = { s: r.s, x: ox, y: oy };
  }
  for (let oy = best.y - trin; oy <= best.y + trin; oy++) for (let ox = best.x - trin; ox <= best.x + trin; ox++) {
    const r = ncc(A, B, ox, oy, 1);
    if (r.s > best.s) best = { s: r.s, x: ox, y: oy };
  }
  return best;
}

// Placér alle billeder. billeder: [{ t, blob, w, h, mPrPx, meta:{lat,lon,retning} }]
export async function placer(billeder, { fremskridt } = {}) {
  const medGps = billeder.every((b) => b.meta?.lat != null && b.mPrPx);
  const o = medGps ? { lat: billeder[0].meta.lat, lon: billeder[0].meta.lon } : null;
  const metrisk = billeder.every((b) => b.mPrPx);
  billeder.forEach((b) => {
    b.skala = b.mPrPx || 1; // meter pr. pixel (eller "pixel" uden højde)
    b.th = medGps ? (b.meta.retning ?? 0) : 0;
    b.gps = medGps ? tilMeter(b.meta, o) : null;
  });
  const R = (billeder[0].w * billeder[0].skala) / 200; // flisernes opløsning: ca. 200 felter i bredden
  // Kameraets retning: Mini 3 Pro gemmer den ikke. Find den ved at sammenligne, hvordan billedet flytter sig, med GPS'en.
  let retningKilde = billeder[0].meta?.retningKilde || null;
  const harYaw = billeder.every((b) => ['SRT', 'billede'].includes(b.meta?.retningKilde));
  if (medGps && !harYaw && billeder.length > 1) {
    const vinkler = [];
    let A = await flise({ ...billeder[0], th: 0 }, R);
    for (let i = 1; i < billeder.length; i++) {
      const a = billeder[i - 1], b = billeder[i];
      const B = await flise({ ...b, th: 0 }, R);
      const de = b.gps.e - a.gps.e, dn = b.gps.n - a.gps.n, D = Math.hypot(de, dn);
      if (D >= 2) {
        const r = søg(A, B, 0, 0, Math.round((D + 2.5) / R), 2);
        const v = Math.hypot(r.x, r.y) * R;
        // Billedets flytning skal passe nogenlunde med GPS'ens længde
        if (r.s > 0.5 && v > D * 0.5 && v < D * 1.6) vinkler.push({ i, vx: r.x * R, vy: r.y * R, de, dn: -dn });
      }
      A = B;
      fremskridt?.((i / billeder.length) * 0.5);
      await new Promise((res) => setTimeout(res, 0));
    }
    if (vinkler.length) {
      billeder.forEach((b, i) => {
        // Drejning, der bedst lægger billedets flytninger oven på GPS'ens (flere billeder ad gangen udligner GPS-støj)
        const nær = vinkler.filter((v) => Math.abs(v.i - i) <= 4);
        const brug = nær.length ? nær : [vinkler.reduce((x, y) => (Math.abs(y.i - i) < Math.abs(x.i - i) ? y : x))];
        const V = brug.reduce((a, v) => ({ x: a.x + v.vx, y: a.y + v.vy }), { x: 0, y: 0 });
        const D = brug.reduce((a, v) => ({ x: a.x + v.de, y: a.y + v.dn }), { x: 0, y: 0 });
        b.th = ((Math.atan2(V.x * D.y - V.y * D.x, V.x * D.x + V.y * D.y) * 180) / Math.PI + 360) % 360;
      });
      retningKilde = 'billedmatch';
    }
  }
  let forrige = null, sidsteOff = { x: 0, y: 0 };
  const kæde = [];
  let ok = 0;
  for (let i = 0; i < billeder.length; i++) {
    const b = billeder[i];
    if (!forrige) { kæde.push({ e: 0, n: 0 }); forrige = await flise(b, R); continue; }
    const a = billeder[i - 1];
    // Forventet forskydning: fra GPS, ellers som sidst
    const pred = medGps ? { x: (b.gps.e - a.gps.e) / R, y: -(b.gps.n - a.gps.n) / R } : sidsteOff;
    // Prøv små drejninger (dronen svinger lidt), og behold den, der passer bedst
    let r = { s: -2 }, F = null;
    for (const dθ of [0, -3, 3, -6, 6]) {
      const Fd = await flise({ ...b, th: b.th + dθ }, R);
      const S = medGps ? Math.round(3 / R) : Math.round(Fd.T * 0.3);
      const rd = søg(forrige, Fd, Math.round(pred.x), Math.round(pred.y), S, medGps ? 2 : 3);
      if (rd.s > r.s + 0.01) { r = { ...rd, dθ }; F = Fd; }
      if (dθ === 3 && r.dθ === 0) break; // ingen forbedring ved ±3°
    }
    if (r.dθ) b.th = (b.th + r.dθ + 360) % 360;
    const off = r.s > 0.45 ? r : pred;
    if (r.s > 0.45) ok++;
    b.match = r.s;
    sidsteOff = { x: off.x, y: off.y };
    const p = kæde[i - 1];
    kæde.push({ e: p.e + off.x * R, n: p.n - off.y * R });
    forrige = F;
    fremskridt?.(0.5 + (i / billeder.length) * 0.5);
    await new Promise((res) => setTimeout(res, 0));
  }
  // Med GPS: behold billedmatchets fine placering, men træk det hele mod GPS (fjerner langsom drift)
  if (medGps) {
    const rest = billeder.map((b, i) => ({ e: b.gps.e - kæde[i].e, n: b.gps.n - kæde[i].n }));
    billeder.forEach((b, i) => {
      let se = 0, sn = 0, n = 0;
      for (let k = Math.max(0, i - 6); k <= Math.min(billeder.length - 1, i + 6); k++) { se += rest[k].e; sn += rest[k].n; n++; }
      b.pos = { e: kæde[i].e + se / n, n: kæde[i].n + sn / n };
    });
  } else billeder.forEach((b, i) => { b.pos = kæde[i]; });
  return { medGps, metrisk, o, matchet: ok, par: billeder.length - 1, retningKilde };
}

// Find fisk, der er med på to billeder efter hinanden. Flytter de sig, er det næsten sikkert fisk – og vi kender retningen.
export function bevægelse(billeder, info) {
  const stille = info.metrisk ? 0.5 : 6; // meter (eller pixels uden højde); mindre flytning = måling-usikkerhed
  billeder.forEach((b) => b.markers.forEach((m) => { m.W = tilVerden(b, m.x, m.y); delete m.spor; }));
  const links = [];
  for (let i = 1; i < billeder.length; i++) {
    const a = billeder[i - 1], b = billeder[i];
    const dt = Math.max(0.2, (b.tAbs ?? b.t) - (a.tAbs ?? a.t));
    const kunStille = dt > 8; // lang pause (fx mellem to videoer): fisk kan have flyttet sig for langt til at følge
    const maks = info.metrisk ? Math.min(3, 0.4 + 0.8 * dt) : b.w * 0.05;
    const par = [];
    for (const [ia, ma] of a.markers.entries()) {
      const p = fraVerden(b, ma.W);
      if (p.x < 0 || p.y < 0 || p.x > b.w || p.y > b.h) continue; // ikke med på næste billede
      const mine = [];
      for (const [ib, mb] of b.markers.entries()) {
        const d = Math.hypot(mb.W.e - ma.W.e, mb.W.n - ma.W.n);
        if (d > maks) continue;
        if (ma.cm && mb.cm && Math.abs(ma.cm - mb.cm) > 0.35 * Math.max(ma.cm, mb.cm)) continue;
        if (ma.farve && mb.farve) { // samme fisk ser ens ud (krop mod vand)
          const f = Math.hypot(...ma.farve.map((v, k) => v - mb.farve[k]));
          if (f > Math.max(14, 0.45 * Math.max(Math.hypot(...ma.farve), Math.hypot(...mb.farve)))) continue;
        }
        if (d >= stille) {
          if (kunStille) continue;
          if (!tydelig(ma) || !tydelig(mb)) continue; // svage fund kan ikke bruges som bevis for bevægelse
          // En fisk, der svømmer, efterlader et tomt sted: ligger "fisken" der stadig på det andet billede, har den ikke flyttet sig
          if (ligerDerStadig(a, ma, b) || ligerDerStadig(b, mb, a)) continue;
          // En fisk svømmer med hovedet forrest: flytningen skal gå langs kroppen, og kroppen skal pege samme vej på begge billeder
          const ka = krop(a, ma), kb = krop(b, mb);
          if (ka != null && kb != null && vinkelForskel(ka, kb) > 35) continue;
          const bev = ((Math.atan2(mb.W.e - ma.W.e, mb.W.n - ma.W.n) * 180) / Math.PI + 360) % 180;
          const k = ka ?? kb;
          if (k != null && vinkelForskel(bev, k) > 35) continue;
        }
        mine.push({ ia, ib, d });
      }
      // Entydigt? Er der to mulige fisk næsten lige langt væk, så gætter vi ikke
      mine.sort((x, y) => x.d - y.d);
      if (mine[0]?.d >= stille && mine[1] && mine[1].d < mine[0].d * 1.6) continue;
      par.push(...mine);
    }
    par.sort((x, y) => x.d - y.d);
    const brugtA = new Set(), brugtB = new Set();
    for (const p of par) {
      if (brugtA.has(p.ia) || brugtB.has(p.ib)) continue;
      brugtA.add(p.ia); brugtB.add(p.ib);
      const ma = a.markers[p.ia], mb = b.markers[p.ib];
      links.push([ma, mb]);
      const de = mb.W.e - ma.W.e, dn = mb.W.n - ma.W.n;
      if (p.d < stille) { ma.spor = ma.spor || { status: 'stille' }; mb.spor = mb.spor || { status: 'stille' }; continue; }
      const kurs = ((Math.atan2(de, dn) * 180) / Math.PI + 360) % 360;
      const fart = info.metrisk ? p.d / dt : null;
      // Pil i hvert billedes egne pixels
      const pil = (bb, m) => { const q = fraVerden(bb, { e: m.W.e + de, n: m.W.n + dn }); return { dx: q.x - m.x, dy: q.y - m.y }; };
      ma.spor = { status: 'bevæger', kurs, fart, pil: pil(a, ma) };
      mb.spor = { status: 'bevæger', kurs, fart, pil: pil(b, mb) };
    }
  }
  // Saml fisk, der er set på flere billeder, til én (så de kun tælles én gang)
  const forælder = new Map();
  const find = (m) => { while (forælder.get(m) && forælder.get(m) !== m) m = forælder.get(m); return m; };
  billeder.forEach((b) => b.markers.forEach((m) => forælder.set(m, m)));
  links.forEach(([x, y]) => forælder.set(find(y), find(x)));
  const grupper = new Map();
  billeder.forEach((b) => b.markers.forEach((m) => { const r = find(m); (grupper.get(r) || grupper.set(r, []).get(r)).push(m); }));
  const fisk = [...grupper.values()].map((g) => {
    const bev = g.find((m) => m.spor?.status === 'bevæger');
    const sidst = g[g.length - 1];
    return {
      W: sidst.W, n: Math.max(...g.map((m) => m.n)), cm: g.find((m) => m.cm)?.cm ?? null,
      status: g.some((m) => m.status === 'sikker') ? 'sikker' : 'maaske',
      bevæger: !!bev, kurs: bev?.spor.kurs ?? null, fart: bev?.spor.fart ?? null, set: g.length,
    };
  });
  return { fisk, ...opsummer(fisk) };
}

// Fiskens kropsakse som kompasvinkel (0–180°), hvis tælleren kender den
function krop(b, m) {
  if (m.vinkel == null) return null;
  const th = rad(b.th), dx = Math.cos(m.vinkel), dy = Math.sin(m.vinkel);
  const e = dx * Math.cos(th) - dy * Math.sin(th), n = -(dx * Math.sin(th) + dy * Math.cos(th));
  return ((Math.atan2(e, n) * 180) / Math.PI + 360) % 180;
}
// Halv opløsning (RGBA) af et billede – nok til at se kroppens farve
export function halvBillede(data, w, h) {
  const W = Math.floor(w / 2), H = Math.floor(h / 2), ud = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = ((y * 2) * w + x * 2) * 4, j = (y * W + x) * 4;
    ud[j] = data[i]; ud[j + 1] = data[i + 1]; ud[j + 2] = data[i + 2]; ud[j + 3] = 255;
  }
  return { data: ud, w: W, h: H, f: 0.5 };
}
// Kroppens farve minus vandet ved siden af (bruges til at genkende samme fisk på næste billede)
export function kropFarve(data, w, h, c, f = 1) {
  const L = (c.lengthPx || 20) * f, dx = Math.cos(c.vinkel || 0), dy = Math.sin(c.vinkel || 0);
  const x0 = c.x * f, y0 = c.y * f;
  const k = [0, 0, 0], b = [0, 0, 0]; let nk = 0, nb = 0;
  const læg = (arr, x, y) => { x = Math.round(x); y = Math.round(y); if (x < 0 || y < 0 || x >= w || y >= h) return 0; const i = (y * w + x) * 4; arr[0] += data[i]; arr[1] += data[i + 1]; arr[2] += data[i + 2]; return 1; };
  const trin = Math.max(1, L / 12);
  for (let t = -L * 0.3; t <= L * 0.3; t += trin) {
    nk += læg(k, x0 + t * dx, y0 + t * dy);
    for (const sd of [L * 0.28, -L * 0.28]) nb += læg(b, x0 + t * dx - sd * dy, y0 + t * dy + sd * dx);
  }
  if (!nk || !nb) return null;
  return k.map((v, i) => Math.round(v / nk - b[i] / nb));
}
// Ser det andet billede stadig det samme på fiskens gamle plads?
function ligerDerStadig(fra, m, til) {
  if (!til.px || !m.farve) return false;
  const styrke = Math.hypot(...m.farve);
  if (styrke < 6) return false;
  const q = fraVerden(til, m.W);
  const vinkel = (m.vinkel || 0) + rad(fra.th - til.th);
  const f = kropFarve(til.px.data, til.px.w, til.px.h, { x: q.x, y: q.y, vinkel, lengthPx: m.lengthPx }, til.px.f);
  if (!f) return false;
  return Math.hypot(...f.map((v, i) => v - m.farve[i])) < styrke * 0.5;
}
const tydelig = (m) => m.status === 'sikker' || m.p == null || m.p >= 0.45;
const vinkelForskel = (a, b) => { const d = Math.abs(a - b) % 180; return Math.min(d, 180 - d); };

const RETN = ['N', 'NØ', 'Ø', 'SØ', 'S', 'SV', 'V', 'NV'];
export function opsummer(fisk) {
  const bev = fisk.filter((f) => f.bevæger && f.kurs != null);
  const pr = RETN.map(() => 0);
  bev.forEach((f) => { pr[Math.round(f.kurs / 45) % 8]++; });
  const top = pr.indexOf(Math.max(...pr));
  return {
    unikke: fisk.reduce((s, f) => s + f.n, 0),
    bevæger: bev.length,
    stille: fisk.filter((f) => !f.bevæger && f.set > 1).length,
    retninger: pr,
    hovedretning: bev.length >= 2 && pr[top] >= 2 ? { navn: RETN[top], antal: pr[top] } : null,
  };
}

// Vælg tidspunkter, så hele søen dækkes med overlap (ud fra .SRT): nyt billede, når dronen har flyttet sig ca. 40 % af billedet.
export function vælgTider(srt, varighed, w, h, mPrPx0, vedTid) {
  const tider = [];
  let sidst = null, sidstT = -99;
  for (let t = 0.3; t < varighed; t += 0.25) {
    const e = vedTid(srt, t);
    if (!e || e.lat == null) continue;
    const fod = Math.min(w, h) * (mPrPx0(e) || 0.03);
    if (!sidst || afstand(sidst, e) >= 0.4 * fod || t - sidstT >= 4) { tider.push(t); sidst = e; sidstT = t; }
  }
  return tider;
}

// Tegn ét samlet billede. Med GPS vender nord op, og vi kender billedets hjørner på kortet.
export async function tegnMosaik(billeder, info, fisk, { maks = 3200 } = {}) {
  let minE = Infinity, maxE = -Infinity, minN = Infinity, maxN = -Infinity;
  for (const b of billeder) for (const [x, y] of [[0, 0], [b.w, 0], [b.w, b.h], [0, b.h]]) {
    const p = tilVerden(b, x, y);
    minE = Math.min(minE, p.e); maxE = Math.max(maxE, p.e); minN = Math.min(minN, p.n); maxN = Math.max(maxN, p.n);
  }
  const fin = Math.min(...billeder.map((b) => b.skala));
  const S = Math.max(fin, Math.max(maxE - minE, maxN - minN) / maks);
  const W = Math.ceil((maxE - minE) / S), H = Math.ceil((maxN - minN) / S);
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#1f2a1c'; ctx.fillRect(0, 0, W, H);
  for (const b of billeder) {
    const img = await hentBillede(b);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.translate((b.pos.e - minE) / S, (maxN - b.pos.n) / S);
    ctx.rotate(rad(b.th)); ctx.scale(b.skala / S, b.skala / S);
    ctx.drawImage(img, -b.w / 2, -b.h / 2, b.w, b.h);
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const tilPx = (W0) => ({ x: (W0.e - minE) / S, y: (maxN - W0.n) / S });
  tegnFisk(ctx, fisk.map((f) => ({ ...f, ...tilPx(f.W) })), Math.max(8, Math.min(22, 0.3 / S)), info.metrisk ? 1 / S : 1);
  const bounds = info.medGps ? [fraMeter({ e: minE, n: minN }, info.o), fraMeter({ e: maxE, n: maxN }, info.o)] : null;
  return { canvas: c, bounds, S, W, H };
}

const STR = [[0, 50, '#4fc3f7'], [50, 70, '#81c784'], [70, 90, '#ffb74d'], [90, 999, '#e57373']];
export function tegnFisk(ctx, fisk, r, pxPrM) {
  ctx.save();
  for (const f of fisk) {
    const farve = f.cm == null ? '#f2c14e' : STR.find(([a, b]) => f.cm >= a && f.cm < b)[2];
    ctx.lineWidth = Math.max(2, r / 3);
    ctx.strokeStyle = f.status === 'maaske' && !f.bevæger ? '#4fc3f7' : farve;
    ctx.setLineDash(f.status === 'maaske' && !f.bevæger ? [5, 4] : []);
    ctx.beginPath(); ctx.arc(f.x, f.y, r, 0, Math.PI * 2); ctx.stroke();
    ctx.setLineDash([]);
    if (f.bevæger && f.kurs != null) pilTegn(ctx, f.x, f.y, f.kurs, Math.max(r * 2.5, 1.2 * pxPrM), '#7CFC9A');
  }
  ctx.restore();
}
// Pil i kompasretning (nord = op)
export function pilTegn(ctx, x, y, kurs, len, farve) {
  const a = rad(kurs), dx = Math.sin(a) * len, dy = -Math.cos(a) * len;
  pilXY(ctx, x, y, dx, dy, farve);
}
export function pilXY(ctx, x, y, dx, dy, farve) {
  const l = Math.hypot(dx, dy) || 1, ux = dx / l, uy = dy / l, s = Math.max(5, l * 0.3);
  ctx.save();
  ctx.strokeStyle = farve; ctx.fillStyle = farve; ctx.lineWidth = Math.max(2, l / 12);
  ctx.shadowColor = 'rgba(0,0,0,.8)'; ctx.shadowBlur = 3;
  ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + dx, y + dy); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(x + dx, y + dy);
  ctx.lineTo(x + dx - ux * s - uy * s * 0.6, y + dy - uy * s + ux * s * 0.6);
  ctx.lineTo(x + dx - ux * s + uy * s * 0.6, y + dy - uy * s - ux * s * 0.6);
  ctx.closePath(); ctx.fill();
  ctx.restore();
}
