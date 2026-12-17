// Banco de luz × movimiento con RELOJ VIRTUAL: el VTO real recibe los cuadros de un video sintético uno por uno
// (cámara falsa = canvas.captureStream). El tiempo que ve la app avanza 33 ms por cuadro de cámara; el costo de
// procesar se escala con K para emular el equipo (K·ms reales) y, si no alcanza, se saltan cuadros como en la tablet.
// node run.mjs <etiqueta> <perfil mini4|mini5> <fotos,coma> <luces,coma> <movs,coma> [segundos] [query extra]
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync, appendFileSync, rmSync } from 'node:fs';

const [tag, prof, photos, lights, motions, secsArg, extraQ = ''] = process.argv.slice(2);
const SECS = Number(secsArg || 7);
// K: ms del equipo por ms de este servidor (MediaPipe CPU aquí ≈ 29 ms). mini 5 (A12, GPU) ≈ 15 ms; mini 4 (A8) ≈ 55 ms
const K = { mini5: 0.5, mini4: 1.9 }[prof] ?? 1;
mkdirSync('res/' + tag, { recursive: true });

const INIT = (K) => {
  const realNow = performance.now.bind(performance);
  let vBase = 1000, rBase = realNow();
  const vnow = () => vBase + (realNow() - rBase) * K;
  performance.now = vnow;
  window.__clock = { set: (v) => { vBase = Math.max(v, vnow() + 0.1); rBase = realNow(); }, now: vnow };
  const cv = document.createElement('canvas'); cv.width = 540; cv.height = 720;
  const g = cv.getContext('2d');
  const stream = cv.captureStream(0), track = stream.getVideoTracks()[0];
  track.getCapabilities = () => ({});
  track.applyConstraints = async () => {};
  g.fillStyle = '#333'; g.fillRect(0, 0, 540, 720); setInterval(() => { if (!window.__vto?.app?.W) track.requestFrame(); }, 100);
  navigator.mediaDevices.getUserMedia = async () => stream;
  window.__feed = async (url) => { const im = new Image(); im.src = url; await im.decode(); g.drawImage(im, 0, 0); track.requestFrame(); };
};

const RUN = async ({ dir, n }) => {
  const v = window.__vto, rec = [];
  let done = 0;
  const orig = v.renderer.draw.bind(v.renderer);
  v.renderer.draw = (...a) => { const r = orig(...a); done++; return r; };
  const shot = (i, work) => {
    const D = v.detector, sh = v.app.shapes;
    rec.push({ i, face: !!v.app.lm, tintA: +(v.app.tintA || 0).toFixed(3), bridge: +(D.bridge || 0).toFixed(2), bOn: !!D.bridgeOn,
      det: !!D.detected, gs: +D.glassesScore.toFixed(3), lite: !!v.app.lite, work: +work.toFixed(1), s: v.app.B ? +v.app.B.s.toFixed(1) : 0,
      polys: sh && v.app.B ? sh.map((x) => x.pts.filter((_, k) => k % 2 === 0).map((p) => [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10])) : null });
  };
  const total = n * 2; // dos vueltas al video
  let i = 0;
  while (i < total) {
    const fi = i % n;
    window.__clock.set(1000 + i * (1000 / 30));
    const t0 = window.__clock.now();
    const before = done;
    await window.__feed(`${dir}${String(fi).padStart(4, '0')}.jpg`);
    window.__clock.set(1000 + i * (1000 / 30)); // la decodificación del JPG no cuenta
    const tA = window.__clock.now();
    const t1 = performance.now.call(performance); // virtual
    for (let k = 0; k < 400 && done === before; k++) await new Promise((r) => setTimeout(r, 2));
    const work = window.__clock.now() - tA;
    shot(fi, work);
    i += Math.max(1, Math.ceil(work / (1000 / 30))); // cuadros que la tablet se pierde mientras procesa
  }
  return rec;
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 540, height: 720 } });
await page.route(/script\.google\.com/, (r) => r.abort());
await page.addInitScript(INIT, K);
page.on('pageerror', (e) => console.log('[pageerror]', e.message));

for (const ph of photos.split(',')) for (const M of motions.split(',')) for (const L of lights.split(',')) {
  const name = `${ph}_${L}_${M}`;
  const dir = `vids/${tag}/`; rmSync((process.env.ROOT || 'repo') + '/' + dir, { recursive: true, force: true });
  const truth = `res/${tag}/${name}.truth.json`;
  const info = execFileSync('python3', ['gen.py', `repo/media/test/${ph}.jpg`, L, M, (process.env.ROOT || 'repo') + '/' + dir, truth, String(SECS)], { encoding: 'utf8' }).trim();
  await page.goto(`http://localhost:${process.env.PORT || 5173}/?prueba&tienda=no&cpu${extraQ}`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__vto?.app?.stream && window.__vto.renderer && window.__vto.detector, null, { timeout: 60000 });
  await page.waitForFunction(() => document.querySelector('#perf') || true);
  await page.waitForTimeout(1500); // modelo cargado
  if (process.env.CFG) await page.evaluate((c) => { const v = window.__vto; for (const k in c) Object.assign(v.cfg[k], c[k]); v.basis?.configure(v.cfg.tracking); }, JSON.parse(process.env.CFG));
  const rec = await page.evaluate(RUN, { dir, n: Math.round(SECS * 30) });
  writeFileSync(`res/${tag}/${name}.json`, JSON.stringify({ name, ph, L, M, prof, info, rec }));
  const n = rec.length, med = (a) => a.sort((x, y) => x - y)[a.length >> 1] || 0;
  const line = `${name}\t${info}\tproc ${n}\tface ${(100 * rec.filter((r) => r.face).length / n).toFixed(0)}%\ttinte ${(100 * rec.filter((r) => r.tintA > 0.5).length / n).toFixed(0)}%\tlite ${(100 * rec.filter((r) => r.lite).length / n).toFixed(0)}%\twork ${med(rec.map((r) => r.work)).toFixed(0)}ms`;
  console.log(line); appendFileSync(`res/${tag}/log.tsv`, line + '\n');
}
await browser.close();
