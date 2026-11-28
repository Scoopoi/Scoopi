// Grøde, bund og grødefrie spots på et drone-billede – plus tjek af en foderplads.
// Simpel og forklarlig farveanalyse (Excess Green + lyshed). Kører lokalt i browseren.

export const KLASSER = {
  vand: { navn: 'Åbent vand', farve: [40, 110, 200, 40] },
  bund: { navn: 'Lys bund / lyst vand', farve: [255, 214, 110, 120] },
  grode: { navn: 'Grøde', farve: [70, 210, 90, 125] },
  bred: { navn: 'Bred / land', farve: [150, 105, 60, 140] },
};
const KODE = { vand: 0, bund: 1, grode: 2, bred: 3 };
const NAVNE = ['vand', 'bund', 'grode', 'bred'];

export const STANDARD = { grode: 50, bund: 50, bred: 50, minM2: 4 };

// Klassificér billedet i et gitter på ca. 320 felter i bredden (hurtigt, også på telefon).
// Åbent vand er glat og ensfarvet. Grøde er ru (mønster) og mere brun end vandet. Lys bund er lysere. Bred er grønt og lyst – eller mørk skygge.
export function klassificer(data, w, h, s = STANDARD) {
  const st = Math.max(1, Math.round(w / 320));
  const gw = Math.ceil(w / st), gh = Math.ceil(h / st), N = gw * gh;
  const L = new Float32Array(N), E = new Float32Array(N), Rd = new Float32Array(N), Sa = new Float32Array(N);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let y = gy * st; y < Math.min(h, (gy + 1) * st); y++) for (let x = gx * st; x < Math.min(w, (gx + 1) * st); x++) {
      const i = (y * w + x) * 4; r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
    }
    r /= n; g /= n; b /= n;
    const k = gy * gw + gx, sum = r + g + b + 1;
    L[k] = (r + g + b) / 3; E[k] = (2 * g - r - b) / sum; Rd[k] = (r - g) / sum; Sa[k] = (Math.max(r, g, b) - Math.min(r, g, b)) / (Math.max(r, g, b) + 1);
  }
  // Ruhed: spredning i lyshed i et lille område (ca. 5×5 felter)
  const T = new Float32Array(N);
  const rr = Math.max(2, Math.round(gw / 110));
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    let sm = 0, sq = 0, n = 0;
    for (let dy = -rr; dy <= rr; dy++) for (let dx = -rr; dx <= rr; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= gw || yy >= gh) continue;
      const v = L[yy * gw + xx]; sm += v; sq += v * v; n++;
    }
    T[y * gw + x] = Math.sqrt(Math.max(0, sq / n - (sm / n) ** 2));
  }
  // Billedets eget åbne vand = de glatteste felter
  const idx = Array.from({ length: Math.ceil(N / 3) }, (_, i) => i * 3).filter((i) => i < N).sort((a, b) => T[a] - T[b]);
  const glat = idx.slice(0, Math.max(10, Math.floor(idx.length * 0.25)));
  const med = (arr) => { const v = [...arr].sort((a, b) => a - b); return v[Math.floor(v.length / 2)]; };
  const vandL = med(glat.map((i) => L[i])), vandR = med(glat.map((i) => Rd[i])), vandT = Math.max(1.2, med(glat.map((i) => T[i])));
  const vandE = med(glat.map((i) => E[i])), vandS = med(glat.map((i) => Sa[i]));
  // Skydere (0–100): højere = mere bliver den klasse
  const gF = 1.4 + (100 - s.grode) / 100 * 2.4; // hvor meget mere ru end vandet
  const gR = 0.008 + (100 - s.grode) / 100 * 0.05; // hvor meget mere brun
  const bL = 10 + (100 - s.bund) / 100 * 45; // hvor meget lysere end vandet
  const brS = 0.08 + (100 - s.bred) / 100 * 0.24; // hvor meget mere farverig end vandet (land er farverigt, alt under vand er mat)
  let kl = new Uint8Array(N);
  for (let k = 0; k < N; k++) {
    const ru = T[k] / vandT, brun = Rd[k] - vandR;
    if ((Sa[k] - vandS > brS && L[k] > vandL + 10 && ru > 1.5) || (E[k] - vandE > 0.12 && L[k] > vandL + 25) || L[k] < vandL * 0.45) kl[k] = KODE.bred; // farverigt land – eller dyb skygge
    else if (L[k] > vandL + bL && T[k] > vandT) kl[k] = KODE.bund;
    else if ((ru > gF && brun > -0.004) || (brun > gR && ru > 1.15) || brun > gR * 2.2) kl[k] = KODE.grode; // karper er ru, men grå – ikke brune
    else kl[k] = KODE.vand;
  }
  kl = flertal(flertal(kl, gw, gh), gw, gh);
  return { kl, gw, gh, st, w, h, vandL, L };
}

// Udglat støj: hvert felt får den klasse, flest naboer har
function flertal(kl, gw, gh) {
  const ud = new Uint8Array(kl.length);
  const c = [0, 0, 0, 0];
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    c.fill(0);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < gw && yy < gh) c[kl[yy * gw + xx]]++;
    }
    let b = kl[y * gw + x];
    for (let i = 0; i < 4; i++) if (c[i] > c[b] + 1) b = i;
    ud[y * gw + x] = b;
  }
  return ud;
}

export function andele(r) {
  const n = [0, 0, 0, 0];
  for (const k of r.kl) n[k]++;
  return Object.fromEntries(NAVNE.map((nv, i) => [nv, n[i] / r.kl.length]));
}

// Grødefrie spots: huller med åbent vand/lys bund, der for det meste er omgivet af grøde.
export function findSpots(r, mPrPx, minM2 = STANDARD.minM2) {
  const { kl, gw, gh, st } = r;
  const feltM2 = mPrPx ? (st * mPrPx) ** 2 : null;
  const minFelter = feltM2 ? Math.max(4, minM2 / feltM2) : Math.max(6, (gw * gh) / 3000);
  const set = new Int32Array(gw * gh).fill(-1);
  const spots = [];
  const kø = new Int32Array(gw * gh);
  for (let s0 = 0; s0 < kl.length; s0++) {
    if (set[s0] !== -1 || kl[s0] > KODE.bund) continue;
    let a = 0, b = 0;
    kø[b++] = s0; set[s0] = spots.length;
    let n = 0, sx = 0, sy = 0, nBund = 0, kant = 0, kantGrøde = 0, rand = false;
    while (a < b) {
      const k = kø[a++], x = k % gw, y = (k / gw) | 0;
      n++; sx += x; sy += y; if (kl[k] === KODE.bund) nBund++;
      if (x === 0 || y === 0 || x === gw - 1 || y === gh - 1) rand = true;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= gw || yy >= gh) continue;
        const kk = yy * gw + xx;
        if (kl[kk] <= KODE.bund) { if (set[kk] === -1) { set[kk] = spots.length; kø[b++] = kk; } }
        else { kant++; if (kl[kk] === KODE.grode) kantGrøde++; }
      }
    }
    spots.push({ n, x: ((sx / n) + 0.5) * st, y: ((sy / n) + 0.5) * st, bund: nBund / n, grødeKant: kant ? kantGrøde / kant : 0, rand });
  }
  return spots
    .filter((s) => s.n >= minFelter && s.n < gw * gh * (s.rand ? 0.02 : 0.25) && s.grødeKant >= 0.45) // stort åbent vand ved kanten er ikke et spot
    .sort((a, b) => b.n - a.n).slice(0, 25)
    .map((s, i) => ({
      nr: i + 1, x: Math.round(s.x), y: Math.round(s.y),
      rPx: Math.round(Math.sqrt(s.n / Math.PI) * st),
      m2: feltM2 ? Math.round(s.n * feltM2 * 10) / 10 : null,
      bund: Math.round(s.bund * 100), rand: s.rand,
    }));
}

// Tegn klasserne som en gennemsigtig maske oven på billedet
export function tegnOverlay(ctx, r, vis = { vand: false, bund: true, grode: true, bred: true }) {
  const { kl, gw, gh, w, h } = r;
  const c = document.createElement('canvas'); c.width = gw; c.height = gh;
  const cx = c.getContext('2d');
  const img = cx.createImageData(gw, gh);
  for (let k = 0; k < kl.length; k++) {
    const nv = NAVNE[kl[k]];
    if (!vis[nv]) continue;
    const [R, G, B, A] = KLASSER[nv].farve;
    img.data.set([R, G, B, A], k * 4);
  }
  cx.putImageData(img, 0, 0);
  ctx.save(); ctx.imageSmoothingEnabled = false; ctx.drawImage(c, 0, 0, w, h); ctx.restore();
}

export function tegnSpots(ctx, spots, w) {
  ctx.save();
  ctx.font = `bold ${Math.max(12, Math.round(w / 70))}px system-ui, sans-serif`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  for (const s of spots) {
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = Math.max(2, w / 500); ctx.setLineDash([8, 5]);
    ctx.beginPath(); ctx.arc(s.x, s.y, Math.max(8, s.rPx), 0, Math.PI * 2); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#1f2a1c'; ctx.beginPath(); ctx.arc(s.x, s.y, Math.max(10, w / 90), 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#f2c14e'; ctx.fillText(String(s.nr), s.x, s.y + 1);
  }
  ctx.restore();
}

// Foderplads: karper i cirklen, lysere/uklart vand (mudder eller lys bund) og små lyse prikker (bobler eller glimt).
export function tjekFoderplads({ data, w, h }, r, markers, fp, mPrPx) {
  const rad = fp.rPx;
  const inde = (x, y) => Math.hypot(x - fp.x, y - fp.y) <= rad;
  const ring = (x, y) => { const d = Math.hypot(x - fp.x, y - fp.y); return d > rad && d <= rad * 2; };
  const i = markers.filter((m) => inde(m.x, m.y));
  const tæl = (st) => i.filter((m) => (m.status || 'sikker') === st).reduce((s, m) => s + m.n, 0);
  // Andel lyst vand i cirklen og i ringen udenom
  let nI = 0, lysI = 0, nR = 0, lysR = 0, grI = 0;
  for (let gy = 0; gy < r.gh; gy++) for (let gx = 0; gx < r.gw; gx++) {
    const x = (gx + 0.5) * r.st, y = (gy + 0.5) * r.st, k = r.kl[gy * r.gw + gx];
    if (inde(x, y)) { nI++; if (k === KODE.bund) lysI++; if (k === KODE.grode) grI++; } else if (ring(x, y) && k <= KODE.bund) { nR++; if (k === KODE.bund) lysR++; }
  }
  // Små lyse prikker: pixel meget lysere end naboerne 3 px væk (i fuld opløsning)
  let prikker = 0;
  const lum = (x, y) => { const j = (y * w + x) * 4; return (data[j] + data[j + 1] + data[j + 2]) / 3; };
  const x0 = Math.max(3, Math.floor(fp.x - rad)), x1 = Math.min(w - 4, Math.ceil(fp.x + rad));
  const y0 = Math.max(3, Math.floor(fp.y - rad)), y1 = Math.min(h - 4, Math.ceil(fp.y + rad));
  for (let y = y0; y <= y1; y += 2) for (let x = x0; x <= x1; x += 2) {
    if (!inde(x, y)) continue;
    const v = lum(x, y);
    if (v < 120) continue;
    const omkring = (lum(x - 3, y) + lum(x + 3, y) + lum(x, y - 3) + lum(x, y + 3)) / 4;
    if (v > omkring + 45) prikker++;
  }
  const arealM2 = mPrPx ? Math.PI * (rad * mPrPx) ** 2 : null;
  // Tæthed i cirklen sammenlignet med hele billedet
  const alle = markers.reduce((s, m) => s + m.n, 0);
  const tæthedInde = i.reduce((s, m) => s + m.n, 0) / (Math.PI * rad * rad);
  const tæthedAlle = alle / (w * h);
  return {
    sikre: tæl('sikker'), maaske: tæl('maaske'),
    lyst: nI ? Math.round((lysI / nI) * 100) : 0, lystOmkring: nR ? Math.round((lysR / nR) * 100) : 0,
    grode: nI ? Math.round((grI / nI) * 100) : 0,
    prikker, arealM2,
    gange: tæthedAlle > 0 ? tæthedInde / tæthedAlle : null,
  };
}
