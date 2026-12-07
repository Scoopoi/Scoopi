// HEVC (H.265) fra DJI-droner: mange browsere kan ikke afspille det.
// Kan browseren ikke, trækker vi billeder ud af videoen med ffmpeg.wasm – direkte i browseren, intet uploades.
// ffmpeg.wasm-pakken ligger i vendor/ffmpeg (lille). Selve kernen (ca. 31 MB) hentes først, når der er brug for den,
// og gemmes i Cache Storage, så den kun hentes én gang.

const KERNE_VERSION = '0.12.9';
const CDN = [
  `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${KERNE_VERSION}/dist/esm/`,
  `https://unpkg.com/@ffmpeg/core@${KERNE_VERSION}/dist/esm/`,
];
const CACHE = `ffmpeg-core-${KERNE_VERSION}`;
export const KERNE_MB = 31;
const HEVC_TYPE = 'video/mp4; codecs="hvc1.1.6.L153.B0"';

// Hvilket codec bruger MP4-filen? (leder efter sample-entry 'hvc1'/'hev1' eller 'avc1' i starten og slutningen)
export async function codec(file) {
  const MB = 1 << 20;
  const dele = [file.slice(0, 4 * MB)];
  if (file.size > 8 * MB) dele.push(file.slice(file.size - 4 * MB));
  let h264 = false;
  for (const d of dele) {
    const s = new TextDecoder('latin1').decode(await d.arrayBuffer());
    if (/hvc1|hev1/.test(s)) return 'hevc';
    if (/avc1|avc3/.test(s)) h264 = true;
  }
  return h264 ? 'h264' : null;
}

// Kan browseren vise billeder fra videoen? Tjekker codec (canPlayType + MediaCapabilities) og prøver derefter rigtigt.
export async function kanAfspille(file, url) {
  const c = await codec(file).catch(() => null);
  if (c === 'hevc') {
    const v = document.createElement('video');
    if (!v.canPlayType(HEVC_TYPE)) return { ok: false, codec: c };
    try {
      const r = await navigator.mediaCapabilities?.decodingInfo({ type: 'file', video: { contentType: HEVC_TYPE, width: 3840, height: 2160, bitrate: 100e6, framerate: 30 } });
      if (r && !r.supported) return { ok: false, codec: c };
    } catch { /* ukendt – prøv rigtigt nedenfor */ }
  }
  return { ok: await prøvAfspil(url), codec: c };
}
function prøvAfspil(url) {
  return new Promise((ok) => {
    const v = document.createElement('video');
    v.muted = true; v.preload = 'auto'; v.playsInline = true;
    const slut = (svar) => { clearTimeout(t); v.removeAttribute('src'); v.load(); ok(svar); };
    const t = setTimeout(() => slut(false), 10000);
    v.onloadeddata = () => slut(v.videoWidth > 0);
    v.onerror = () => slut(false);
    v.src = url;
  });
}

// ---------- ffmpeg.wasm ----------
let ff = null, ffP = null;

export async function kerneHentet() {
  try { const c = await caches.open(CACHE); return !!(await c.match(CDN[0] + 'ffmpeg-core.wasm') || await c.match(CDN[1] + 'ffmpeg-core.wasm')); } catch { return false; }
}

async function hentKerneFil(navn, fremskridt) {
  const cache = await caches.open(CACHE).catch(() => null);
  const type = navn.endsWith('.wasm') ? 'application/wasm' : 'text/javascript';
  for (const base of CDN) {
    const url = base + navn;
    const gemt = cache && await cache.match(url).catch(() => null);
    if (gemt) return URL.createObjectURL(new Blob([await gemt.arrayBuffer()], { type }));
    let res;
    try { res = await fetch(url); } catch { continue; }
    if (!res.ok || !res.body) continue;
    const total = +res.headers.get('content-length') || 0;
    const læser = res.body.getReader(), dele = [];
    let n = 0;
    for (;;) {
      const { done, value } = await læser.read();
      if (done) break;
      dele.push(value); n += value.length;
      fremskridt?.(n, total);
    }
    const blob = new Blob(dele, { type });
    try { await cache?.put(url, new Response(blob, { headers: { 'content-type': type } })); } catch { /* fx privat vindue */ }
    return URL.createObjectURL(blob);
  }
  throw new Error('ffmpeg kunne ikke hentes. Der skal være net første gang.');
}

export function hentFFmpeg(status) {
  if (ff) return Promise.resolve(ff);
  if (!ffP) {
    ffP = (async () => {
      status?.('Starter ffmpeg …', null);
      const { FFmpeg } = await import('../vendor/ffmpeg/index.js');
      const f = new FFmpeg();
      const coreURL = await hentKerneFil('ffmpeg-core.js');
      const wasmURL = await hentKerneFil('ffmpeg-core.wasm', (n, t) =>
        status?.(`Henter ffmpeg (kun første gang): ${Math.round(n / 1e6)} af ${Math.round((t || KERNE_MB * 1e6) / 1e6)} MB`, t ? n / t : null));
      status?.('Starter ffmpeg …', null);
      await f.load({ coreURL, wasmURL });
      ff = f;
      return f;
    })().catch((e) => { ffP = null; throw e; });
  }
  return ffP;
}

// Træk billeder ud af en video. tilstand: 'sek' = 1 pr. sekund (dekoder hele videoen), 'nøgle' = kun nøglebilleder (hurtigt).
// Giver [{ t (sek), blob (JPEG) }]. signal: AbortSignal til "Stop".
export async function udtræk(file, { tilstand = 'sek', bredde = 1280, varighed = null, status, signal } = {}) {
  const f = await hentFFmpeg(status);
  if (signal?.aborted) throw new Error('Stoppet');
  const id = Math.random().toString(36).slice(2, 8);
  const ind = `/ind_${id}`, ud = `/ud_${id}`;
  await f.createDir(ind);
  await f.mount('WORKERFS', { files: [file] }, ind); // filen læses direkte – kopieres ikke ind i hukommelsen
  await f.createDir(ud);
  const tider = [];
  let dur = varighed, sidst = 0;
  const vis = (sek) => {
    if (!dur || sek <= sidst) return;
    sidst = sek;
    status?.(`Trækker billeder ud af ${file.name} … ${Math.min(99, Math.round((sek / dur) * 100))} % (${tider.length} billeder)`, Math.min(0.99, sek / dur));
  };
  const log = ({ message }) => {
    const p = message.match(/pts_time:\s*(-?[\d.]+)/);
    if (p) { tider.push(+p[1]); vis(+p[1]); return; }
    const d = message.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
    if (d && !dur) dur = +d[1] * 3600 + +d[2] * 60 + +d[3];
    const t = message.match(/time=\s*(\d+):(\d+):([\d.]+)/);
    if (t) vis(+t[1] * 3600 + +t[2] * 60 + +t[3]);
  };
  f.on('log', log);
  const vf = `${tilstand === 'sek' ? 'fps=1,' : ''}scale=w='min(${bredde},iw)':h=-2,showinfo`;
  const args = [
    ...(tilstand === 'nøgle' ? ['-skip_frame', 'nokey'] : []),
    '-i', `${ind}/${file.name}`, '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', vf, ...(tilstand === 'nøgle' ? ['-vsync', '0'] : []),
    '-q:v', '3', `${ud}/b%05d.jpg`,
  ];
  const stop = () => { f.terminate(); ff = null; ffP = null; };
  signal?.addEventListener('abort', stop);
  status?.(`Trækker billeder ud af ${file.name} …`, 0);
  let ret;
  try { ret = await f.exec(args); } catch (e) {
    if (signal?.aborted) throw new Error('Stoppet');
    throw e;
  } finally { signal?.removeEventListener('abort', stop); f.off('log', log); }
  const navne = (await f.listDir(ud)).filter((x) => !x.isDir).map((x) => x.name).sort();
  const rammer = [];
  for (const [i, n] of navne.entries()) {
    const data = await f.readFile(`${ud}/${n}`);
    await f.deleteFile(`${ud}/${n}`);
    rammer.push({ t: tider[i] ?? i, blob: new Blob([data], { type: 'image/jpeg' }) });
  }
  try { await f.unmount(ind); await f.deleteDir(ind); await f.deleteDir(ud); } catch { /* ryd op så godt det går */ }
  if (!rammer.length) throw new Error(ret ? 'ffmpeg kunne ikke læse videoen.' : 'Ingen billeder i videoen.');
  return { rammer, varighed: dur };
}
