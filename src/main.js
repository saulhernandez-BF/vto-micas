// Orquestación: fuente (cámara/foto/video) → tracking → luz → detección de aro → render → debug.
import { FaceTracker, HeadBasis } from './tracking.js';
import { LensDetector } from './lensDetector.js';
import { LightEstimator } from './light.js';
import { Renderer } from './renderer.js';
import { Debug } from './debug.js';
import { loadConfig, saveConfig, resetConfig, merge, applyPreset, PRESETS, PHOTO_TARGETS, VERSION, isPolarized } from './config.js';
import { PAIS } from './pais.js';
import { isTest, startHeartbeat } from './remote.js';
import { hexToRgb } from './math.js';
import { loadCatalog } from './catalog.js';
import { frameCache } from './frameCache.js';
import { AutoMatcher } from './autoMatch.js';
import { Analytics, openReport } from './analytics.js';
import { Kiosk, startUpdater } from './kiosk.js';
import { Tuner, applyTunes } from './tune.js';

const $ = (id) => document.getElementById(id);
const cfg = loadConfig();
// Mica guardada que no existe en este país (p. ej. probaste México y luego Chile en el mismo equipo) → la del país
if (!PRESETS.some((p) => p.id === cfg.lens.preset)) applyPreset(cfg, PRESETS.find((p) => p.id === PAIS.defaultPreset) || PRESETS[0]);
// Textos y controles por país (src/pais.js)
document.documentElement.dataset.pais = PAIS.id;
for (const g of ['pol', 'tint']) { $(`lens-${g}-title`).textContent = PAIS.textos[g].titulo; $(`lens-${g}-sub`).textContent = PAIS.textos[g].sub; $(`sw-${g}`).setAttribute('aria-label', PAIS.textos[g].titulo); }
if (!PAIS.fotoentintado) $('uv').style.display = 'none';
$('test-badge').hidden = !isTest();
/** Micas permitidas para el modelo elegido (sólo las que existen en este país); null = todas */
function modelTints(m) { const t = m?.tints?.filter((id) => PRESETS.some((p) => p.id === id)); return t?.length ? t : null; }
const DEFAULTS_DETECT = { rays: 64, samples: 32 }; // valores base (modo normal y ligero)
const canvas = $('view');
const ctx = canvas.getContext('2d');
const video = $('video');

const tracker = new FaceTracker();
const basis = new HeadBasis();
const detector = new LensDetector();
const light = new LightEstimator();
const renderer = new Renderer();

const app = {
  src: null, kind: null, W: 0, H: 0, facing: 'user', stream: null,
  paused: false, freeze: null, before: false,
  lm: null, B: null, shapes: null, tries: 0,
  lastVideoTime: -1, lastT: 0, fps: 0, noFace: 0,
  ms: { track: 0, detect: 0, render: 0 },
};
const catalog = { models: [] };
const analytics = new Analytics();
const kiosk = new Kiosk();
window.__vto = { app, cfg, detector, light, renderer, catalog, analytics }; // útil para inspeccionar desde la consola

// ───────────────────────── UI helpers
let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}
const setStatus = (m) => ($('status').textContent = m);

function isMirrored() { return cfg.view.mirror && app.kind === 'camera' && app.facing === 'user'; }
// Zoom: la cámara frontal del iPad mini es gran angular y deforma la cara de cerca. Con zoom la persona se ve
// del mismo tamaño parada más lejos (menos deformación). Se usa el zoom de la cámara si lo ofrece (sin perder
// resolución: recorta del sensor de 12 MP); si no, un acercamiento en pantalla del video.
function applyView() {
  canvas.classList.toggle('mirrored', isMirrored());
  const z = app.kind === 'camera' ? app.cssZoom || 1 : 1;
  canvas.style.transform = `${isMirrored() ? 'scaleX(-1) ' : ''}${z !== 1 ? `scale(${z})` : ''}`.trim();
}
async function applyZoom(track) {
  const want = cfg.view.zoom || 1;
  app.hwZoom = 1; app.cssZoom = want;
  try {
    const caps = track?.getCapabilities?.();
    if (caps?.zoom && want > 1) {
      const z = Math.min(caps.zoom.max, Math.max(caps.zoom.min, want));
      await track.applyConstraints({ advanced: [{ zoom: z }] });
      app.hwZoom = z; app.cssZoom = want / z;
    }
  } catch (e) { console.warn('[VTO] zoom de cámara no disponible', e); }
  applyView();
}

async function copyText(text, label) {
  try { await navigator.clipboard.writeText(text); toast(`${label} copiado al portapapeles`); }
  catch { openModal(label, text, null); }
}

function openModal(title, text, onApply) {
  $('modal-title').textContent = title;
  $('modal-text').value = text;
  $('modal-ok').hidden = !onApply;
  $('modal').classList.remove('hidden');
  $('modal-ok').onclick = () => { onApply?.($('modal-text').value); closeModal(); };
}
function closeModal() { $('modal').classList.add('hidden'); }
$('modal-cancel').onclick = closeModal;

function buildReport() {
  const r3 = (a) => Array.from(a, (x) => +x.toFixed(3));
  return {
    app: 'vto-micas', version: VERSION, at: new Date().toISOString(),
    ua: navigator.userAgent, source: app.kind, size: [app.W, app.H], delegate: tracker.delegate,
    metrics: {
      fps: +app.fps.toFixed(1), ms: app.ms,
      face: !!app.B,
      glassesScore: +detector.glassesScore.toFixed(3), glassesDetected: detector.detected,
      raysAccepted: detector.stats,
      light: {
        ambientLum: +light.s.ambientLum.toFixed(3), faceLum: +light.s.faceLum.toFixed(3),
        dir: light.s.dir.map((x) => +x.toFixed(3)), contrast: +light.s.contrast.toFixed(3), photo: +light.s.photo.toFixed(3),
      },
      pose: app.B ? { yaw: +app.B.yaw.toFixed(3), pitch: +app.B.pitch.toFixed(3), roll: +app.B.roll.toFixed(3), scalePx: +app.B.s.toFixed(1) } : null,
      render: renderer.info,
      learnedRadii: detector.sides.map((s) => ({ side: s.side < 0 ? 'R' : 'L', radii: r3(s.acc) })),
    },
    note: document.getElementById('note')?.value || '',
    catalog: detector.catalogModel ? { model: detector.catalogModel.id, locked: detector.tpl.locked, best: detector.tpl.best, conf: detector.tpl.conf, mmPerS: detector.tpl.mmPerS, frames: detector.tpl.frames } : null,
    fit: detector.fitter.ps ? { params: detector.fitter.ps, edge: detector.fitter.edge, bg: detector.fitter.bg, conf: detector.fitter.conf, eyeOk: detector.fitter.eyeOk } : null,
    config: cfg,
  };
}

function snapshot() {
  const c = document.createElement('canvas');
  c.width = canvas.width; c.height = canvas.height;
  const x = c.getContext('2d');
  if (isMirrored()) { x.translate(c.width, 0); x.scale(-1, 1); }
  x.drawImage(canvas, 0, 0);
  c.toBlob((b) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(b);
    a.download = `vto-micas-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }, 'image/png');
  toast('Captura descargada');
}

function onConfigChange() {
  saveConfig(cfg);
  basis.configure({ ...cfg.tracking, beta: app.moving ? cfg.tracking.beta : cfg.tracking.betaRest ?? cfg.tracking.beta });
  applyView();
  renderSwatches();
}

const debug = new Debug(cfg, {
  onChange: onConfigChange,
  copyReport: () => copyText(JSON.stringify(buildReport(), null, 2), 'Reporte'),
  copyConfig: () => copyText(JSON.stringify(cfg, null, 2), 'Config'),
  importConfig: () =>
    openModal('Pegar config JSON', '', (txt) => {
      try {
        const o = JSON.parse(txt);
        merge(cfg, o.config && o.app === 'vto-micas' ? o.config : o);
        debug.refresh(); onConfigChange(); toast('Config aplicada');
      } catch (e) { toast('JSON inválido: ' + e.message); }
    }),
  snapshot,
  openUsage: () => openUsage(),
  openTune: () => tuner.open(),
  togglePause: () => { app.paused = !app.paused; toast(app.paused ? 'Frame congelado' : 'En vivo'); },
  resetShape: () => { detector.reset(); toast('Forma reiniciada'); },
  resetDefaults: () => { resetConfig(cfg); debug.refresh(); detector.reset(); onConfigChange(); toast('Valores por defecto'); },
});
basis.configure({ ...cfg.tracking, beta: app.moving ? cfg.tracking.beta : cfg.tracking.betaRest ?? cfg.tracking.beta });

// ───────────────────────── Micas (UI de producto — Figma: Polarizadas | Entintadas)
function renderSwatches() {
  if (!$('sw-pol').childElementCount && !$('sw-tint').childElementCount) {
    for (const p of PRESETS) {
      const host = isPolarized(p) ? $('sw-pol') : $('sw-tint');
      if (!host) continue;
      const b = document.createElement('button');
      b.className = 'swatch'; b.dataset.id = p.id; b.setAttribute('role', 'radio');
      const c2 = p.photo === 'cafe' ? '#A7716A' : p.photo === 'gris' ? '#64686C' : ''; // mitad "activada" del círculo
      if (p.photo) b.dataset.photo = p.photo;
      b.innerHTML = `<span class="dot" style="--c:${p.swatch || p.color};${c2 ? '--c2:' + c2 : ''}"></span><span class="lbl">${p.name}</span>`;
      b.onclick = () => { applyPreset(cfg, p); analytics.track('preset', { id: p.id }); debug.refresh(); onConfigChange(); };
      host.appendChild(b);
    }
  }
  const allowed = cfg.detect.model === 'catalog' && modelTints(detector.catalogModel);
  for (const b of document.querySelectorAll('.swatch')) {
    b.setAttribute('aria-checked', String(b.dataset.id === cfg.lens.preset));
    b.hidden = !!allowed && !allowed.includes(b.dataset.id);
  }
  renderUV();
}

// ───────────────────────── Fotoentintadas: Interior / Exterior
// Con UV la mica vira de su color a café o gris. Emulamos la cinética real (rápido al oscurecer,
// más lento al aclarar), comprimida a pocos segundos para la tienda.
function photoPreset() { return PRESETS.find((p) => p.id === cfg.lens.preset && p.photo); }
function renderUV() {
  const out = !!cfg.lens.outdoor;
  $('uv-in').setAttribute('aria-checked', String(!out));
  $('uv-out').setAttribute('aria-checked', String(out));
  $('uv').classList.toggle('idle', !photoPreset());
  document.querySelector('.lenses').classList.toggle('outdoor', out);
}
function setOutdoor(v) { if (v && !cfg.lens.outdoor) analytics.track('outdoor'); cfg.lens.outdoor = v; onConfigChange(); }
// Todo el switch es un solo botón: cada toque alterna Interior ↔ Exterior
$('uv').onclick = () => {
  if (!PAIS.fotoentintado) return;
  if (cfg.lens.outdoor) { setOutdoor(false); return; }
  // Si traen una polarizada, pasar a exterior no cambia nada: elegimos la primera fotoentintada
  if (!photoPreset()) { const p = PRESETS.find((x) => x.photo); if (p) applyPreset(cfg, p); }
  setOutdoor(true);
};
function stepPhoto(dt) {
  const target = cfg.lens.outdoor ? 1 : 0;
  const tau = (cfg.lens.outdoor ? cfg.lens.photoInSec : cfg.lens.photoOutSec) / 3; // ~95 % en photo*Sec
  app.photoT = (app.photoT ?? 0) + (target - (app.photoT ?? 0)) * (1 - Math.exp(-dt / Math.max(0.05, tau)));
}
function tintColor() {
  const p = photoPreset();
  if (!p || !(app.photoT > 0.002)) return null;
  const a = hexToRgb(p.color), b = hexToRgb(PHOTO_TARGETS[p.photo]);
  const t = app.photoT * app.photoT * (3 - 2 * app.photoT);
  const h = (x) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, '0');
  return '#' + [0, 1, 2].map((i) => h(a[i] + (b[i] - a[i]) * t)).join('');
}
renderSwatches();

// ───────────────────────── Detección: Auto / Modelo (+ talla)
// Talla: reescala el contorno a las medidas de esa talla (mismo diseño, distinto calibre)
function withSize(m, talla) {
  if (!m?.sizes?.length) return m;
  const s = m.sizes.find((x) => x.talla === talla) || m.sizes.find((x) => x.lensWidthMm === m.A) || m.sizes[0];
  const kx = s.lensWidthMm / m.A, ky = s.lensHeightMm / m.Bh;
  // Ajuste fino: el de esa talla si existe; si no, el del modelo
  return { ...m, talla: s.talla, tune: m.tunes?.[s.talla] ?? m.tune, A: s.lensWidthMm, Bh: s.lensHeightMm, dbl: s.bridgeMm, medidas: s.medidas,
    outline: m.outline.map(([x, y]) => [x * kx, y * ky]) };
}
function selectSize(talla) {
  cfg.catalog.size = talla;
  const m = catalog.models.find((x) => x.id === cfg.catalog.modelId);
  detector.catalogModel = withSize(m, talla);
  detector.reset(); onConfigChange(); renderDetect();
}
function selectModel(id) {
  const m = catalog.models.find((x) => x.id === id) || null;
  cfg.catalog.modelId = m ? m.id : '';
  cfg.catalog.size = '';
  detector.catalogModel = withSize(m, '');
  clearAuto();
  if (m) { cfg.detect.model = 'catalog'; analytics.track('model_pick', { id: m.id }); }
  else if (cfg.detect.model === 'catalog') cfg.detect.model = 'auto';
  const mt = modelTints(m);
  if (mt && !mt.includes(cfg.lens.preset)) {
    const p = PRESETS.find((x) => x.id === mt[0]);
    if (p) applyPreset(cfg, p);
  }
  detector.reset();
  debug.refresh(); onConfigChange(); renderDetect();
}
// ───────────────────────── Reconocimiento automático del modelo (sólo modo Auto)
// La detección por rayos aprende el contorno del aro; cada ~300 ms lo comparamos contra los planos de
// todo el catálogo. Cuando un modelo gana con claridad, pasamos a su contorno de fábrica (ajuste exacto)
// sin salir de "Auto". Si la persona se quita los lentes o se va, se olvida.
const matcher = new AutoMatcher();
const tuner = new Tuner({ catalog, cfg, detector, matcher, app, selectModel: (id) => selectModel(id), selectSize: (t) => selectSize(t), openPicker: () => openPicker(), toast: (m) => toast(m) });
window.__vto.matcher = matcher;
window.__vto.basis = basis;
function clearAuto() {
  if (detector.autoModel) { detector.autoModel = null; detector.reset(); }
  matcher.reset(); app.autoT = 0; app.noFrameSince = null;
  renderAutoChip();
}
function stepAuto(now) {
  if (cfg.detect.model !== 'auto' || !cfg.catalog.autoRecognize || !matcher.models.length || !app.B || !app.lm) return;
  if (detector.autoModel) {
    // Sin evidencia de armazón por un rato ⇒ ya no trae esos lentes
    if (!detector.bridgeOn) { app.noFrameSince ??= now; if (now - app.noFrameSince > 1500) clearAuto(); }
    else app.noFrameSince = null;
    return;
  }
  if (now - (app.autoT || 0) < 300) return;
  app.autoT = now;
  const B = app.B, frontal = Math.abs(B.yaw) < 0.32 && Math.abs(B.pitch) < 0.3;
  const sh = app.shapes?.find?.((x) => x.side === 1);
  if (!frontal || !detector.detected || !sh?.radii) return;
  const n = sh.radii.length, conf = new Float32Array(n);
  let mc = 0;
  for (let i = 0; i < n; i++) { conf[i] = Math.max(...detector.sides.map((sd) => sd.accConf[i])); mc += conf[i] / n; }
  if (mc < cfg.catalog.autoMinConf) return;
  detector.tpl.measureScale(B, app.lm, cfg);
  matcher.evaluate(sh.radii, conf, cfg.prior, detector.tpl.mmPerS);
  const win = matcher.decide(cfg);
  if (!win) return;
  const m = catalog.models.find((x) => x.id === win.id);
  detector.autoModel = withSize(m, win.talla);
  detector.tpl.reset();
  analytics.track('auto_model', { id: m.id, talla: detector.autoModel.talla || '', score: +win.score.toFixed(3) });
  renderAutoChip();
}
function renderAutoChip() {
  const a = detector.autoModel, el = $('auto-chip');
  if (!el) return;
  el.hidden = !a || cfg.detect.model !== 'auto';
  if (a) el.textContent = a.name + (a.sizes?.length > 1 && a.talla ? ' · ' + a.talla : '');
}
// Tocar el modelo reconocido lo "confirma": pasa a modo Modelo con ese armazón (y deja elegir talla)
$('auto-chip').onclick = () => { const a = detector.autoModel; if (a) { selectModel(a.id); if (a.talla) selectSize(a.talla); } };

function renderDetect() {
  const cur = catalog.models.find((m) => m.id === cfg.catalog.modelId);
  $('mode-auto').setAttribute('aria-checked', String(!cur));
  $('mode-model').setAttribute('aria-checked', String(!!cur));
  $('mode-auto-label').hidden = !!cur;
  $('mode-model-info').hidden = !cur;
  renderAutoChip();
  const sizes = $('sizes');
  sizes.innerHTML = '';
  if (!cur) return;
  $('model-chip').textContent = cur.name;
  if (cur.sizes?.length > 1) {
    const t = detector.catalogModel?.talla;
    for (const z of cur.sizes) {
      const b = document.createElement('button');
      b.className = 'chip' + (z.talla === t ? ' solid' : '');
      b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(z.talla === t));
      b.setAttribute('aria-label', `Talla ${z.talla} (${z.medidas})`);
      b.textContent = z.talla;
      b.onclick = () => selectSize(z.talla);
      sizes.appendChild(b);
    }
  }
}
// Todo el switch alterna: en Modelo → regresa a Auto; en Auto → abre el catálogo para elegir modelo
$('mode-seg').onclick = () => { if (cfg.catalog.modelId) selectModel(''); else openPicker(); };
$('model-chip').onclick = openPicker;

// Debug oculto: 3 toques rápidos sobre "Detección"
{
  let taps = [];
  $('detect-title').addEventListener('pointerdown', () => {
    const t = performance.now();
    taps = taps.filter((x) => t - x < 900); taps.push(t);
    if (taps.length >= 3) { taps = []; debug.togglePanel(); }
  });
}

// ───────────────────────── Catálogo: ¿Qué armazón traes puesto? (A–Z)
const fold = (s) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '');
function letterOf(name) { const c = fold(name).charAt(0).toUpperCase(); return /[A-Z]/.test(c) ? c : '#'; }
function lensSvg(m) {
  const P = m.outline; let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const [x, y] of P) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const w = x1 - x0, h = y1 - y0, gap = Math.max(2, m.dbl * 0.25), W = 2 * w + gap;
  const path = (dx, flip) => 'M' + P.map(([x, y]) => `${(dx + (flip ? x1 - x : x - x0)).toFixed(2)},${(y1 - y).toFixed(2)}`).join('L') + 'Z';
  return `<svg viewBox="0 0 ${W.toFixed(2)} ${h.toFixed(2)}" preserveAspectRatio="xMidYMid meet" aria-hidden="true"><path d="${path(0, true)}"/><path d="${path(w + gap, false)}"/></svg>`;
}
function renderPicker() {
  const list = $('picker-list'), idx = $('picker-index');
  list.innerHTML = ''; idx.innerHTML = '';
  const sorted = [...catalog.models].sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  const groups = new Map();
  for (const m of sorted) { const L = letterOf(m.name); if (!groups.has(L)) groups.set(L, []); groups.get(L).push(m); }
  for (const [L, ms] of groups) {
    const g = document.createElement('section');
    g.className = 'letter-group'; g.id = 'pick-' + L;
    g.innerHTML = `<h4>${L}</h4><div class="letter-items"></div>`;
    const items = g.lastElementChild;
    for (const m of ms) {
      const b = document.createElement('button');
      b.className = 'pick' + (m.id === cfg.catalog.modelId ? ' active' : '');
      b.innerHTML = `${lensSvg(m)}<span>${m.name}</span>`;
      b.onclick = () => { selectModel(m.id); closePicker(); };
      items.appendChild(b);
    }
    list.appendChild(g);
  }
  for (const L of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const b = document.createElement('button');
    b.textContent = L; b.disabled = !groups.has(L);
    b.onclick = () => $('pick-' + L)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    idx.appendChild(b);
  }
}
function openPicker() {
  if (!catalog.models.length) return;
  renderPicker();
  $('picker').classList.remove('hidden');
  const cur = cfg.catalog.modelId && document.querySelector('.pick.active');
  if (cur) cur.scrollIntoView({ block: 'center' }); else $('picker-list').scrollTop = 0;
}
function closePicker() { $('picker').classList.add('hidden'); }
$('picker-close').onclick = closePicker;
$('hint').onclick = () => { if (!app.guide) openPicker(); };

// ───────────────────────── Guía de distancia y encuadre
// Medimos la cara en coordenadas de PANTALLA (el canvas se recorta con object-fit: cover). La distancia
// entre comisuras externas ≈ 9 cm: si ocupa muy poco del ancho, la persona está lejos (el aro se ve chico
// y el ajuste empeora); si ocupa mucho, está demasiado cerca. Un mensaje sólo aparece si la condición dura
// 0.8 s, y se va en cuanto se corrige (sin parpadeos).
function framingGuide() {
  const now = performance.now();
  let want = null;
  if (app.B && app.lm && app.kind === 'camera' && cfg.guide.enabled) {
    const vw = innerWidth, vh = innerHeight, k = Math.max(vw / app.W, vh / app.H), z = app.cssZoom || 1;
    const ox = (vw - app.W * k) / 2, oy = (vh - app.H * k) / 2;
    const r = (app.B.s * k * z) / vw;
    const lm = app.lm;
    const cx = vw / 2 + (((lm[33][0] + lm[263][0]) / 2) * k + ox - vw / 2) * z;
    const cy = vh / 2 + (((lm[33][1] + lm[263][1]) / 2) * k + oy - vh / 2) * z;
    if (r < cfg.guide.minRel) want = ['Acércate un poco', 'a la pantalla'];
    else if (r > cfg.guide.maxRel) want = ['Aléjate un poco', 'de la pantalla'];
    else if (Math.abs(cx - vw / 2) > vw * cfg.guide.centerTol || cy < vh * 0.18 || cy > vh * 0.62) want = ['Colócate al centro', 'de la pantalla'];
  }
  const key = want ? want[0] : '';
  if (key !== app.guideKey) { app.guideKey = key; app.guideSince = now; }
  if (!want) return null;
  return now - app.guideSince > cfg.guide.delaySec * 1000 ? want : (app.guide ? want : null);
}

// ───────────────────────── Pantalla de espera (Figma 1561:1700)
// Sin nadie enfrente: cámara oscurecida + "Pruébate solar o entintado al instante". En cuanto aparece una
// cara (0.4 s seguidos) pasa directo a la vista de espejo; si se va por idleSec, regresa.
function stepIdle(now) {
  const el = $('idle');
  if (app.kind !== 'camera' || tuner.on) { if (app.idle) { app.idle = false; el.classList.add('hidden'); $('ui').classList.remove('waiting'); } return; }
  if (app.lm) { app.faceSince ??= now; app.noFaceSince = null; app.everFace = true; } else { app.faceSince = null; app.noFaceSince ??= now; }
  const wait = app.everFace ? cfg.guide.idleSec * 1000 : 0; // al arrancar se ve directo la pantalla de espera
  const show = app.idle ? !(app.faceSince && now - app.faceSince > 400) : !!(app.noFaceSince && now - app.noFaceSince >= wait);
  if (show !== app.idle) {
    app.idle = show;
    el.classList.toggle('hidden', !show);
    $('ui').classList.toggle('waiting', show);
  }
}

// ───────────────────────── Mensaje central: sugerir modelo / calibrar
function setHint(lines, { calibrating = false, prog = 0, pulse = false } = {}) {
  const el = $('hint');
  if (!lines) { el.classList.add('hidden'); return; }
  const html = lines.map((l) => `<span>${l}</span>`).join('');
  if ($('hint-text').innerHTML !== html) $('hint-text').innerHTML = html;
  el.classList.remove('hidden');
  el.classList.toggle('calibrating', calibrating);
  el.classList.toggle('pulse', pulse);
  $('hint-ring').style.strokeDashoffset = String(125.66 * (1 - prog));
}
function updateHint() {
  const tpl = detector.tpl;
  const catalogMode = cfg.detect.model === 'catalog' && detector.catalogModel;
  const autoLow = !catalogMode && app.B && detector.glassesScore < cfg.catalog.suggestConf && catalog.models.length;
  if (autoLow) app.lowSince ??= performance.now(); else app.lowSince = null;
  const suggest = autoLow && performance.now() - app.lowSince > cfg.catalog.suggestAfterSec * 1000;
  const pickerOpen = !$('picker').classList.contains('hidden');
  const guide = framingGuide();
  app.guide = !!guide;
  if (!app.B || app.before || pickerOpen || app.idle) setHint(null);
  else if (guide) setHint(guide, { pulse: false });
  else if (catalogMode && !tpl.locked && !detector.bridgeOn)
    setHint(['Ponte el armazón', 'para ajustar la mica'], { calibrating: true, prog: 0 });
  else if (catalogMode && !tpl.locked)
    setHint(tpl.frontal ? ['Mantén la vista', 'al frente…'] : ['Voltea a ver de frente', 'a la cámara'], { calibrating: true, prog: tpl.progress });
  else if (suggest) setHint(['Para un ajuste perfecto', 'elige tu modelo'], { pulse: true });
  else setHint(null);
}

// ───────────────────────── Fuentes
function setSource(el, kind) {
  app.src = el; app.kind = kind;
  app.lm = null; app.B = null; app.tries = 0; app.lastVideoTime = -1; app.paused = false;
  basis.reset(); detector.reset();
  $('start').classList.add('hidden');
  $('ui').classList.remove('hidden');
  applyView();
}

// Modo ahorro (batería): tras ecoSec sin nadie, la cámara baja a 640 px y 15 cuadros/s y el rostro se busca 2 veces
// por segundo. Al aparecer alguien vuelve a la calidad normal (tarda ~½ s). La pantalla de espera se sigue viendo igual.
function stepEco(now) {
  const g = cfg.guide, track = app.stream?.getVideoTracks()[0];
  if (app.kind !== 'camera' || !track || !g.ecoSec) { app.eco = false; return; }
  const want = !app.lm && app.idle && app.noFaceSince != null && now - app.noFaceSince > g.ecoSec * 1000 && !tuner.on;
  if (want === !!app.eco) return;
  app.eco = want;
  const px = want ? g.ecoPx : CAM_TIERS[app.camTier ?? 0];
  track.applyConstraints({ width: { ideal: px }, height: { ideal: px }, frameRate: { ideal: want ? g.ecoFps : 30 } })
    .then(() => { if (!want) applyZoom(track); }).catch(() => {});
}

function stopCamera() {
  app.eco = false;
  app.stream?.getTracks().forEach((t) => t.stop());
  app.stream = null;
}

// Cámara no disponible: pantalla con el estilo de la de espera, mensaje según la causa y reintento solo
const CAM_ERRORS = {
  NotAllowedError: ['Activa la <em>cámara</em>', 'Permite el acceso a la cámara para este sitio en los ajustes del navegador y toca Reintentar.'],
  SecurityError: ['Activa la <em>cámara</em>', 'Permite el acceso a la cámara para este sitio en los ajustes del navegador y toca Reintentar.'],
  NotFoundError: ['No encontramos la <em>cámara</em>', 'Revisa que la tablet tenga cámara frontal disponible.'],
  OverconstrainedError: ['No encontramos la <em>cámara</em>', 'Revisa que la tablet tenga cámara frontal disponible.'],
  NotReadableError: ['La cámara está <em>ocupada</em>', 'Cierra otras apps que la estén usando. Lo intentamos de nuevo en unos segundos.'],
  ended: ['Se desconectó la <em>cámara</em>', 'La estamos reconectando…'],
};
function camFail(name) {
  const [t, msg] = CAM_ERRORS[name] || ['No pudimos abrir la <em>cámara</em>', 'Lo intentamos de nuevo en unos segundos.'];
  $('start-title').innerHTML = t; $('start-title').hidden = false;
  setStatus(msg);
  $('btn-cam').hidden = false; $('btn-cam').disabled = false;
  $('start').classList.remove('hidden');
  $('ui').classList.add('hidden');
  clearTimeout(app.camRetry);
  // Reintento automático (con permiso negado no hay diálogo nuevo: sólo revisa por si ya lo activaron)
  app.camRetry = setTimeout(() => { if (app.kind !== 'camera' || !app.stream) startCamera(); }, name === 'NotAllowedError' ? 15000 : 5000);
}

const CAM_TIERS = [1920, 1280, 720]; // si el equipo no da, se baja de escalón (ver frame())
// Avisa cada cuadro nuevo de cámara (Safari/Chrome): trabajamos justo al llegar, sin preguntar en cada refresco
function armVideoFrames(stream) {
  if (!video.requestVideoFrameCallback) return;
  app.vfc = true;
  const tick = () => { if (app.stream !== stream) return; app.newVideoFrame = true; video.requestVideoFrameCallback(tick); };
  video.requestVideoFrameCallback(tick);
}

async function startCamera() {
  clearTimeout(app.camRetry);
  app.camTier = 0; app.liteSince = null;
  try {
    stopCamera();
    const stream = await navigator.mediaDevices.getUserMedia({
      // 1080p: la pantalla del iPad mini (2266 × 1488) se ve nítida; el análisis trabaja sobre recortes chicos
      video: { facingMode: app.facing, width: { ideal: CAM_TIERS[0] }, height: { ideal: CAM_TIERS[0] }, aspectRatio: { ideal: innerWidth / innerHeight }, frameRate: { ideal: 30 } },
      audio: false,
    });
    app.stream = stream;
    video.removeAttribute('src');
    video.srcObject = stream;
    await video.play();
    setStatus(''); $('start-title').hidden = true; $('btn-cam').hidden = true;
    setSource(video, 'camera');
    armVideoFrames(stream);
    applyZoom(stream.getVideoTracks()[0]);
    stream.getVideoTracks()[0]?.addEventListener('ended', () => { if (app.stream === stream) { app.stream = null; camFail('ended'); } });
  } catch (e) {
    console.error(e);
    camFail(e.name);
  }
}

async function loadFile(file) {
  const url = URL.createObjectURL(file);
  if (file.type.startsWith('image/')) {
    stopCamera();
    const img = new Image();
    img.src = url;
    await img.decode();
    setSource(img, 'image');
  } else if (file.type.startsWith('video/')) {
    stopCamera();
    video.srcObject = null;
    video.src = url; video.loop = true;
    await video.play();
    setSource(video, 'file');
  }
}

// Carga por URL (?src=media/archivo.mp4|jpg) — útil donde la cámara está bloqueada (p. ej. navegador embebido)
async function loadUrl(url) {
  const isImg = /\.(jpe?g|png|webp|gif|avif)$/i.test(url.split('?')[0]);
  stopCamera();
  if (isImg) {
    const img = new Image();
    img.src = url;
    await img.decode();
    setSource(img, 'image');
  } else {
    video.srcObject = null;
    video.src = url; video.loop = true;
    await video.play();
    setSource(video, 'file');
  }
}
window.__vto.loadUrl = loadUrl;
window.__vto.applyZoom = () => applyZoom(app.stream?.getVideoTracks()[0]);
window.__vto.selectModel = (id) => selectModel(id);
window.__vto.selectSize = (t) => selectSize(t);
window.__vto.report = buildReport;
// Nota para Claude (persistente por navegador)
const noteEl = document.getElementById('note');
try { noteEl.value = localStorage.getItem('vto-micas:note') || ''; } catch {}
noteEl.addEventListener('input', () => { try { localStorage.setItem('vto-micas:note', noteEl.value); } catch {} });

addEventListener('pointerdown', () => { app.touchAt = performance.now(); }, { passive: true, capture: true });
$('btn-cam').onclick = startCamera;
$('file').onchange = (e) => e.target.files[0] && loadFile(e.target.files[0]);
// ───────────────────────── Antes / después: mientras se mantiene oprimido no hay tinte; al soltar regresa
function setBefore(v) {
  if (v && !app.before) analytics.track('before');
  app.before = v;
  $('compare').setAttribute('aria-pressed', String(v));
}
{
  const b = $('compare');
  const down = (e) => { e.preventDefault(); b.setPointerCapture?.(e.pointerId); setBefore(true); };
  const up = () => setBefore(false);
  b.addEventListener('pointerdown', down);
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(ev, up);
  b.addEventListener('contextmenu', (e) => e.preventDefault()); // iPad: mantener presionado no abre menú
  b.addEventListener('keydown', (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); setBefore(true); } });
  b.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') setBefore(false); });
}
function openUsage() {
  const names = Object.fromEntries([...PRESETS.map((p) => [p.id, (p.name || p.id) + (isPolarized(p) ? ' polarizada' : '')]), ...catalog.models.map((m) => [m.id, m.name])]);
  openReport(analytics, names);
}

window.addEventListener('keydown', (e) => {
  if (e.target.closest('textarea, input, .lil-gui')) return;
  const k = e.key.toLowerCase();
  if (k === 'b') setBefore(true);
  else if (k === 'd') debug.togglePanel();
  else if (k === 'p') { app.paused = !app.paused; toast(app.paused ? 'Frame congelado' : 'En vivo'); }
  else if (k === 'r') { detector.reset(); toast('Forma reiniciada / recalibrando'); }
  else if (k === 'l') { cfg.detect.lock = !cfg.detect.lock; onConfigChange(); toast(cfg.detect.lock ? 'Forma bloqueada' : 'Forma desbloqueada'); }
  else if (k === 's') snapshot();
  else if (k === 'c') copyText(JSON.stringify(buildReport(), null, 2), 'Reporte');
  else if (k === 'u') $('file').click(); // subir foto/video de prueba
  else if (k === 'f') { app.facing = app.facing === 'user' ? 'environment' : 'user'; startCamera(); }
  else if (k === 'escape') closePicker();
});
window.addEventListener('keyup', (e) => { if (e.key.toLowerCase() === 'b') setBefore(false); });

// Medidor de rendimiento mínimo (?perf) para probar en la tablet sin abrir el debug
const PERF = new URLSearchParams(location.search).has('perf') ? Object.assign(document.body.appendChild(document.createElement('div')), { className: 'perf mono' }) : null;

// ───────────────────────── Loop principal
function sourceSize() {
  if (!app.src) return [0, 0];
  return app.kind === 'image' ? [app.src.naturalWidth, app.src.naturalHeight] : [video.videoWidth, video.videoHeight];
}

// Movimiento de la cara en la imagen (tablet en mano): velocidad del centro de los ojos y cambio de escala,
// en "anchos de ojos" por segundo. Alto ⇒ cuadros barridos: el detector de armazón conserva su estado.
// Telemetría para el monitor de tablets (se resume y se reinicia en cada aviso): rendimiento real del equipo,
// luz sobre la cara y movimiento (tablet en mano). Sin imágenes ni datos de personas.
const tele = {
  t0: performance.now(), frames: 0, lite: 0, work: 0, face: 0, lum: 0, mov: 0,
  tick(work) {
    if (app.kind !== 'camera' || document.visibilityState !== 'visible') return;
    this.frames++; if (app.lite) this.lite++; this.work += work;
    if (app.lm) { this.face++; this.lum += light.s.faceLum || 0; if (app.moving) this.mov++; }
  },
  take() {
    const secs = (performance.now() - this.t0) / 1000, f = this.frames, pct = (a, b) => (b ? Math.round((100 * a) / b) : '');
    const ua = navigator.userAgent, os = (ua.match(/OS (\d+)[_.](\d+)/) || []).slice(1, 3).join('.');
    const sw = Math.min(screen.width, screen.height), sh = Math.max(screen.width, screen.height);
    const ipad = /iPad|Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
    const equipo = !ipad ? (/(Android)/.test(ua) ? 'Android' : 'otro') : sw === 768 && sh === 1024 ? (parseFloat(os) >= 16 ? 'iPad mini 5' : 'iPad mini 4/5')
      : sw === 744 ? 'iPad mini 6/7' : `iPad ${sw}×${sh}`;
    let cargas = 0;
    try { cargas = JSON.parse(localStorage.getItem('vto-micas:cargas') || '[]').length; } catch {}
    const o = { equipo, sistema: os ? (ipad ? 'iPadOS ' : '') + os : '', fps: f && secs > 5 ? Math.round((10 * f) / secs) / 10 : '',
      ms: f ? Math.round(this.work / f) : '', ligero: pct(this.lite, f), luz: this.face ? Math.round((100 * this.lum) / this.face) : '',
      movimiento: pct(this.mov, this.face), rostro: pct(this.face, f), delegado: tracker.delegate || '',
      wakelock: !kiosk.on ? 'sin kiosko' : !('wakeLock' in navigator) ? 'no soportado' : kiosk.lock ? 'activo' : 'inactivo' + (kiosk.lockErr ? ' (' + kiosk.lockErr + ')' : ''), cargas_24h: cargas };
    Object.assign(this, { t0: performance.now(), frames: 0, lite: 0, work: 0, face: 0, lum: 0, mov: 0 });
    return o;
  },
};
// Cargas de la página en 24 h (recargas de Safari por memoria, actualizaciones, reinicios)
try {
  const k = 'vto-micas:cargas', now = Date.now();
  const l = JSON.parse(localStorage.getItem(k) || '[]').filter((t) => now - t < 864e5); l.push(now);
  localStorage.setItem(k, JSON.stringify(l.slice(-200)));
} catch {}

// Distancia focal en px del video (perspectiva de la mica, ver lensPt). Sólo con cámara: en foto no se sabe.
function focalPx(W, H) {
  let f = cfg.detect.focalNorm;
  if (f === 'auto') {
    if (app.kind !== 'camera') return 0;
    const ua = navigator.userAgent, ipad = /iPad|Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
    const sw = Math.min(screen.width, screen.height);
    f = ipad && sw === 744 ? 0.35 : 0.85; // iPad mini 6/7: gran angular de 122°; mini 4/5, Mac y otros: ~70°
  }
  return Number(f) > 0 ? Number(f) * Math.max(W, H) * (app.kind === 'camera' ? app.hwZoom || 1 : 1) : 0; // el zoom de cámara alarga la focal
}

function trackMotion(lm, s, now) {
  const O = [(lm[33][0] + lm[263][0]) / 2, (lm[33][1] + lm[263][1]) / 2];
  app.Bt = app.B; app.trackT = now;
  // Historial corto: la velocidad se mide contra la posición de hace ~80 ms, no contra el cuadro anterior (moveWin).
  // Cuadro a cuadro, el temblor normal de los landmarks (±1 px con una cara real) parecía movimiento rápido y el
  // probador creía que la cara se movía TODO el tiempo (v0.9.23–0.9.24: 65–96 % en tienda) → la mica temblaba.
  const h = (app.mHist ||= []);
  if (h.length && now - h[h.length - 1].t > 250) h.length = 0; // se perdió la cara
  h.push({ O, s, t: now });
  const win = (cfg.detect.moveWin ?? 0.08) * 1000;
  while (h.length > 2 && now - h[1].t >= win) h.shift();
  const p = h[0];
  if (h.length < 2 || now - p.t < win / 2) { app.motion = 0; app.vO = null; app.moving = false; return; }
  const dt = (now - p.t) / 1000;
  const vx = (O[0] - p.O[0]) / dt, vy = (O[1] - p.O[1]) / dt;
  const v = (Math.hypot(vx, vy) + Math.abs(s - p.s) / dt) / Math.max(20, s);
  const fdt = app.mLastT ? Math.min(0.2, (now - app.mLastT) / 1000) : 0.033; app.mLastT = now;
  app.motion = (app.motion || 0) + (v - (app.motion || 0)) * Math.min(1, fdt / (v > (app.motion || 0) ? 0.06 : 0.25));
  // Velocidad para adelantar la mica: cuadro a cuadro, suavizada ~80 ms (la de la ventana llega atrasada)
  const q = h[h.length - 2], qd = (now - q.t) / 1000;
  if (qd > 0) { const ix = (O[0] - q.O[0]) / qd, iy = (O[1] - q.O[1]) / qd, k = Math.min(1, qd / 0.08);
    app.vO = app.vO ? [app.vO[0] + (ix - app.vO[0]) * k, app.vO[1] + (iy - app.vO[1]) * k] : [vx, vy]; }
  const d = cfg.detect, was = app.moving;
  if (!app.moving && app.motion > d.moveOn) app.moving = true;
  else if (app.moving && app.motion < d.moveOff) app.moving = false;
  // Filtro de la cabeza: suave en reposo (beta 0.8), ágil sólo cuando la cara se mueve de verdad
  if (was !== app.moving) basis.configure({ ...cfg.tracking, beta: app.moving ? cfg.tracking.beta : cfg.tracking.betaRest ?? cfg.tracking.beta });
}

function frame() {
  requestAnimationFrame(frame);
  if (!app.src) return;
  const now = performance.now();
  const dt = app.lastT ? Math.min(0.1, (now - app.lastT) / 1000) : 1 / 60;
  app.lastT = now;
  app.fps += (1 / Math.max(dt, 1e-3) - app.fps) * 0.1;

  const [W, H] = sourceSize();
  if (!W || !H) return;
  if (W !== app.W || H !== app.H) { app.W = canvas.width = W; app.H = canvas.height = H; }

  let src = app.src;
  if (app.paused) {
    if (!app.freeze) {
      app.freeze = document.createElement('canvas');
      app.freeze.width = W; app.freeze.height = H;
      app.freeze.getContext('2d').drawImage(src, 0, 0, W, H);
    }
    src = app.freeze;
  } else app.freeze = null;

  // Capa 1 · tracking (solo cuando hay frame nuevo)
  // En foto reintentamos hasta encontrar rostro (el tracker en modo VIDEO puede fallar el primer intento)
  // Video: sólo trabajamos cuando la cámara entrega un cuadro nuevo (la pantalla refresca a 60-120 Hz, la cámara a ~30)
  if (app.kind !== 'image' && !app.paused) {
    const fresh = app.vfc && app.kind === 'camera' ? app.newVideoFrame : video.currentTime !== app.lastFrameT;
    if (!fresh && !app.dirty) return;
    app.newVideoFrame = false;
    app.lastFrameT = video.currentTime;
  }
  app.dirty = false;
  const isNew = app.kind === 'image' ? !app.lm && app.tries < 40 : true;
  // Modo ligero (tablets): si cada cuadro tarda > 40 ms, alternamos rostro (cuadros pares) y aro (impares)
  // en vez de hacer las dos cosas en el mismo cuadro; el tinte se redibuja en todos.
  app.frameN = (app.frameN || 0) + 1;
  const fdt = app.lastWorkT ? now - app.lastWorkT : 33; app.lastWorkT = now;
  const wdt = app.kind === 'image' ? dt : Math.min(0.1, fdt / 1000); // dt entre cuadros procesados
  app.frameMs = (app.frameMs ?? 33) * 0.9 + Math.min(200, fdt) * 0.1;
  // Cámara a ~30 fps ⇒ 33 ms por cuadro. Si rostro + aro + dibujo no caben, modo ligero (con histéresis).
  const work = app.ms.track + (app.ms.detectFull || 0) + app.ms.render;
  if (work > 30) app.lite = true; else if (work < 20) app.lite = false;
  // Calidad de cámara: empezamos en 1080p. Si tras 4 s el equipo sigue en modo ligero, bajamos un escalón (1280 → 720).
  if (app.kind === 'camera' && app.lite && (app.camTier ?? 0) < CAM_TIERS.length - 1) {
    app.liteSince ??= now;
    if (now - app.liteSince > 4000) {
      app.camTier = (app.camTier ?? 0) + 1; app.liteSince = null;
      const px = CAM_TIERS[app.camTier];
      app.stream?.getVideoTracks()[0]?.applyConstraints({ width: { ideal: px }, height: { ideal: px } }).catch(() => {});
    }
  } else app.liteSince = null;
  // Equipo sobrado (iPad A17 Pro): más rayos y muestras → contorno más fino. Se decide una vez, tras 3 s de cámara.
  if (app.kind === 'camera' && app.hq === undefined && app.frameN > 90) {
    app.hq = !app.lite && work < 24 && cfg.detect.hqAuto; // la lectura de cámara (~8 ms) ya va incluida
    if (app.hq) { cfg.detect.rays = cfg.detect.hqRays; cfg.detect.samples = cfg.detect.hqSamples; }
  }
  if (app.hq && app.lite) { app.hq = false; cfg.detect.rays = DEFAULTS_DETECT.rays; cfg.detect.samples = DEFAULTS_DETECT.samples; }
  let trackTurn = !app.lite || app.frameN % 3 !== 0 || !app.lm; // ligero: 2 de cada 3 cuadros rostro, 1 de 3 aro
  // Pantalla de espera: buscar caras sólo ~5 veces por segundo (la tablet no se calienta en jornadas largas)
  if (app.idle && !app.lm) { trackTurn = now - (app.idleTrackT || 0) >= 1000 / (app.eco ? cfg.guide.ecoTrackHz : cfg.guide.idleTrackHz); if (trackTurn) app.idleTrackT = now; }
  stepEco(now);
  if (!app.paused && isNew && trackTurn && tracker.landmarker) {
    app.tries++;
    const t0 = performance.now();
    const lm = tracker.detect(src, W, H, now);
    app.cnt = app.cnt || { t: 0, d: 0, r: 0 }; app.cnt.t++;
    app.ms.track = performance.now() - t0;
    if (lm) {
      // Salto brusco de escala (zoom de Center Stage o cambio de cámara): reiniciar el filtro para no arrastrar la mica
      const sRaw = Math.hypot(lm[33][0] - lm[263][0], lm[33][1] - lm[263][1]);
      if (app.sRaw && Math.abs(sRaw / app.sRaw - 1) > 0.18) basis.reset();
      app.sRaw = sRaw;
      app.lm = lm; app.noFace = 0; app.B = basis.update(lm, now / 1000);
      trackMotion(lm, sRaw, now);
    }
    else if (app.kind !== 'image' && ++app.noFace > 6) { app.lm = null; app.B = null; basis.reset(); }
    if (!lm && app.kind === 'camera') {
      app.lostSince ??= now;
      if (now - app.lostSince > cfg.catalog.lostResetSec * 1000) { // nuevo cliente
        if (cfg.lens.outdoor) setOutdoor(false);
        if (detector.autoModel || matcher.evals) clearAuto();
        // El modelo elegido sólo se olvida si de verdad se fue el cliente: mientras alguien toca la pantalla (elige
        // color, sostiene la tablet) o la cara falta pocos segundos, se conserva. Antes bastaban 3 s sin rostro:
        // en Chile, al cambiar de polarizado, la cara salía de cuadro y el probador regresaba a Auto.
        const gone = now - app.lostSince > cfg.catalog.modelResetSec * 1000 && performance.now() - (app.touchAt || -1e9) > cfg.catalog.modelResetSec * 1000;
        if (cfg.catalog.resetModelOnLost && cfg.catalog.modelId && !tuner.on) { if (gone) selectModel(''); }
        else if (detector.tpl.frames || detector.fitter.iters) detector.reset();
      }
    } else app.lostSince = null;
  }

  // Modo ligero: en los cuadros sin rostro nuevo, adelantamos la base con la velocidad medida (si no, con la
  // tablet en mano la mica y los rayos del aro quedan donde estaba la cara hace 1–2 cuadros)
  // Además, con la cara en movimiento compensamos el retraso del filtro (lead): la mica va donde está la
  // mica en ESTE cuadro y no donde estaba hace ~2 cuadros.
  if (app.B && app.kind === 'camera' && app.trackT && app.vO && app.Bt) {
    const lead = app.moving ? cfg.tracking.lead || 0 : 0; // sólo con movimiento real (en reposo el adelanto amplificaba el temblor)
    const k = app.moving ? Math.min(0.15, Math.max(0, (now - app.trackT) / 1000) + lead) : 0; // en reposo no se predice (sólo sumaría ruido)
    if (k > 0) app.B = { ...app.Bt, O: [app.Bt.O[0] + app.vO[0] * k, app.Bt.O[1] + app.vO[1] * k, app.Bt.O[2]] };
    // los landmarks se mueven igual (el detector mide el puente/varillas y la luz con ellos)
    const dx = app.B.O[0] - app.Bt.O[0], dy = app.B.O[1] - app.Bt.O[1];
    app.lmP = app.lm && (dx || dy) ? app.lm.map((q) => [q[0] + dx, q[1] + dy, q[2]]) : app.lm;
  } else app.lmP = app.lm;
  detector.moving = app.moving && cfg.detect.motionHold;

  // Luz + detección de aro (leen la zona de la cara copiada UNA vez a CPU)
  frameCache.begin(src, W, H, app.lmP || app.lm);
  const t1 = performance.now();
  if (app.B && app.lm) {
    detector.updateGeo(app.B, app.lmP || app.lm, cfg, wdt);
    const F = focalPx(W, H);
    if (F && app.B.geo) Object.assign(app.B.geo, { F, cx: W / 2, cy: H / 2 });
    // La luz ambiente cambia lento: basta medirla cada 4 cuadros
    if (app.frameN % 4 === 0 || !light.init) light.update(src, W, H, app.lmP || app.lm, wdt * 4, cfg);
    const detectTurn = !app.lite || app.frameN % 3 === 0;
    if (cfg.detect.enabled && detectTurn) {
      const S = cfg.detect.samples;
      if (app.lite) cfg.detect.samples = Math.min(S, 22);
      const td = performance.now();
      detector.update(src, W, H, app.B, cfg, app.lite ? wdt * 3 : wdt, app.lmP || app.lm);
      app.ms.detectFull = performance.now() - td;
      if (app.cnt) app.cnt.d++;
      cfg.detect.samples = S;
    }
    app.shapes = detector.shapes(app.B, cfg);
    stepAuto(now);
    tuner.tick();
  } else app.shapes = null;
  app.ms.detect = performance.now() - t1;

  // Capa 2 · render (en cámara, sólo si llegó un cuadro nuevo: no tiene caso repintar el mismo)
  if (app.cnt) app.cnt.r++;
  const t2 = performance.now();
  // Sólo pintamos mica si hay lentes: en automático, cuando la detección de aro los confirma; con modelo
  // elegido, siempre (el cliente nos dijo cuál trae). Aparece/desaparece con un fundido corto.
  const hasGlasses = cfg.detect.model === 'catalog' ? !!detector.catalogModel && detector.bridgeOn
    : detector.autoModel ? detector.bridgeOn
    : (detector.detected || detector.bridgeOn || cfg.detect.renderWithoutGlasses || !cfg.detect.enabled);
  const want = app.B && hasGlasses ? 1 : 0;
  app.tintA = (app.tintA ?? 0) + (want - (app.tintA ?? 0)) * (1 - Math.exp(-wdt / 0.12));
  const tint = cfg.view.showTint && !app.before && app.tintA > 0.02;
  stepPhoto(wdt);
  if (app.kind === 'camera') {
    analytics.tick(now, wdt, { face: !!app.lm, lostMs: app.lostSince ? now - app.lostSince : 0, lostLimitMs: cfg.catalog.lostResetSec * 1000,
      lens: cfg.lens.preset, tinted: tint && app.tintA > 0.5, preset: cfg.lens.preset });
    app.frameAt = Date.now();
  }
  const canCompare = app.before || (app.B && app.tintA > 0.5);
  if (canCompare !== app.canCompare) { app.canCompare = canCompare; $('compare').classList.toggle('off', !canCompare); }
  renderer.draw(ctx, src, W, H, { cfg, B: app.B, light: light.s, shapes: app.shapes, tint, lite: app.lite, frameN: app.frameN, tintColor: tintColor(), alpha: app.tintA, polarized: isPolarized(PRESETS.find((p) => p.id === cfg.lens.preset)) });
  app.ms.render = performance.now() - t2;
  tele.tick(app.ms.track + (app.ms.detectFull || 0) + app.ms.render);

  // Capa 3 · debug
  if (!app.before)
    debug.drawOverlays(ctx, { cfg, B: app.B, lm: app.lm, detector, light: light.s, shapes: app.shapes, W, H });
  debug.hud({ app, B: app.B, detector, light: light.s, render: renderer.info, tracker }, now);
  stepIdle(now);
  updateHint();
  if (PERF && now - (app.perfT || 0) > 1000) {
    const c = app.cnt || { t: 0, d: 0, r: 0 }, sec = (now - (app.perfT || now)) / 1000 || 1;
    const rd = frameCache.reads - (app.readsT || 0); app.readsT = frameCache.reads;
    app.rates = `cámara ${(c.r / sec).toFixed(0)} · rostro ${(c.t / sec).toFixed(0)} · aro ${(c.d / sec).toFixed(0)} · lecturas ${(rd / sec).toFixed(0)} /s`;
    app.cnt = { t: 0, d: 0, r: 0 };
    app.perfT = now;
    PERF.textContent = `v${VERSION} · ${app.rates || ''}${app.lite ? ' (ligero)' : ''}${app.hq ? ' (HQ)' : ''}${app.idle ? ' (espera)' : ''} · ${app.W}×${app.H} · track ${app.ms.track.toFixed(1)} · detect ${app.ms.detect.toFixed(1)} · render ${app.ms.render.toFixed(1)} ms · ${tracker.delegate || ''}`
      + (detector.bridgeRaw ? `\narmazón ${(detector.bridge || 0).toFixed(2)}${detector.bridgeOn ? ' ✓' : ''} (puente ${detector.bridgeRaw.bScore.toFixed(2)} · sienes ${detector.bridgeRaw.temple.toFixed(2)}; prende ${cfg.detect.model === 'catalog' && detector.catalogModel ? cfg.detect.frameOnModel : cfg.detect.frameOn}) · aro ${detector.glassesScore.toFixed(2)}${detector.detected ? ' ✓' : ''} · tinte ${(app.tintA || 0).toFixed(2)} · mov ${(app.motion || 0).toFixed(2)}${app.moving ? ' ⏸' : ''} · contraste ×${(detector.cGain || 1).toFixed(2)} · luz cara ${Math.round((light.s.faceLum || 0) * 100)} %` : '');
  }
}

// ───────────────────────── Arranque (kiosko: la cámara abre sola)
// Service worker en todas las tablets: revalida cada archivo de la app contra el servidor en cada carga
// (evita mezclar módulos viejos del caché del navegador con los nuevos tras publicar) y permite
// funcionar sin Wi-Fi.
// Tablet en horizontal (sólo pantallas táctiles; en computadora no aplica)
{
  const mq = matchMedia('(pointer: coarse) and (orientation: landscape)');
  const upd = () => { app.landscape = mq.matches; $('rotate').classList.toggle('hidden', !mq.matches); };
  mq.addEventListener?.('change', upd); upd();
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch((e) => console.warn('[VTO] sw', e));
/** Deja sólo los modelos (y tallas) que se venden en el país. Si sólo queda una talla se muestra esa (la elige sola). */
async function filterCountry(models, url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error('No se pudo leer ' + url);
  const sel = (await res.json()).modelos || {};
  const out = [];
  for (const m of models) {
    const t = sel[m.id];
    if (!t) continue;
    if (m.sizes?.length && t.length) {
      const sizes = m.sizes.filter((s) => t.includes(s.talla));
      if (sizes.length) m.sizes = sizes;
    }
    out.push(m);
  }
  return out;
}

(async () => {
  cfg.lens.outdoor = false; // cada arranque empieza en interior
  if (new URLSearchParams(location.search).has('debug')) cfg.debug.panel = true;
  else cfg.debug.panel = false;
  debug.refresh(); onConfigChange();
  if (!cfg.debug.panel) debug.gui?.show(false);
  $('start').classList.remove('hidden');
  $('btn-cam').disabled = true;
  try {
    await tracker.init(setStatus);
    try {
      catalog.models = await loadCatalog();
      if (PAIS.catalogo) catalog.models = await filterCountry(catalog.models, PAIS.catalogo);
      applyTunes(catalog.models);
      matcher.setCatalog(catalog.models);
      const m = catalog.models.find((x) => x.id === cfg.catalog.modelId);
      detector.catalogModel = m ? withSize(m, cfg.catalog.size) : null;
      if (!m && cfg.detect.model === 'catalog') cfg.detect.model = 'auto';
    } catch (e) { console.warn('[VTO] sin catálogo', e); }
    renderDetect(); renderSwatches();
    setStatus('');
    const qs = new URLSearchParams(location.search).get('src');
    if (qs) await loadUrl(qs).catch((e) => setStatus('No se pudo cargar ' + qs + ': ' + e.message));
    else await startCamera();
  } catch (e) {
    console.error(e);
    setStatus('No se pudo cargar el modelo de rostro: ' + e.message);
  }
  requestAnimationFrame(frame);
  kiosk.start({
    lastFrameAt: () => app.frameAt || Date.now(),
    isCamera: () => app.kind === 'camera' && !app.paused,
    restartCamera: () => startCamera(),
    idleMs: () => (app.lm ? 0 : performance.now() - (app.lostSince ?? 0)),
  });
  if (new URLSearchParams(location.search).has('reporte')) openUsage();
  if (new URLSearchParams(location.search).has('ajuste')) tuner.open();
  // Actualización silenciosa: si subiste una versión nueva, se recarga sola cuando no hay nadie enfrente
  // Monitor de tablets (hoja "VTO Micas · Tablets")
  startHeartbeat(() => ({ device: analytics.device, version: VERSION, camara: app.kind === 'camera' && !app.paused ? 'sí' : 'no', por_enviar: Math.max(0, analytics.visits.length - analytics.sent), ...tele.take() }));
  startUpdater(VERSION, () => !!app.idle || (app.kind === 'camera' && !app.lm && performance.now() - (app.lostSince ?? 0) > 30000));
})();
for (const id of ['mode-seg', 'uv']) $(id).addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); $(id).click(); } });
