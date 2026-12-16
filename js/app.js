import { A49Printer, buildJob, PRINTER } from './printer.js';
import {
  newDesign, designDots, designAspect, orientedSize, renderRegion, renderPreview, autoTrim,
  computeTiles, composeSheet, packDesigns, composePackedSheet, calibrationSheet, makeCanvas,
  DEFAULT_ADJUST, cryptoId, overlapMarks, clampToBand, tilePairs, processCanvas, wrapWarp,
  designToSource, removeBackground, enhancePhoto,
} from './imaging.js';
import { sheetsToPdf } from './pdfexport.js';
import { db, exportBackup, importBackup } from './db.js';

const VERSION = '1.7.3';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cm = (mm) => (Math.round(mm) / 10).toString().replace('.', ',');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------------------------------------------------------------- ajustes
const DEFAULT_SETTINGS = {
  density: 3, paper: 'tattoo', waitBetween: true, skipEmpty: true, compress: true,
  chunk: 180, delay: 6, calib: { x: 1, y: 1 },
};
let settings = loadSettings();
function loadSettings() {
  try { return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem('tp.settings') || '{}') }; }
  catch (e) { return { ...DEFAULT_SETTINGS }; }
}
function saveSettings() { try { localStorage.setItem('tp.settings', JSON.stringify(settings)); } catch (e) {} }

// ---------------------------------------------------------------- estado
const state = {
  view: 'home',
  mode: 'single',          // 'single' | 'multi'
  design: null,            // diseño en edición
  recordId: null,          // registro guardado del diseño/hoja actual
  meta: { client: '', zone: '', name: '' },
  selected: new Set(),
  multi: { items: [], page: 0 },
  editingMultiItem: null,
  showOrig: false,
  density: settings.density,
};
const printer = new A49Printer();

// ---------------------------------------------------------------- utilidades de interfaz
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}

function modal({ title, body = '', actions = [], dismissable = false }) {
  const m = $('#modal');
  $('#modalTitle').textContent = title || '';
  const b = $('#modalBody');
  if (typeof body === 'string') b.innerHTML = body; else { b.innerHTML = ''; b.append(body); }
  const a = $('#modalActions'); a.innerHTML = '';
  return new Promise((resolve) => {
    for (const act of actions) {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.textContent = act.label; btn.className = act.kind || 'secondary';
      btn.onclick = async () => {
        if (act.onClick) { const r = await act.onClick(); if (r === false) return; }
        close(act.value);
      };
      a.append(btn);
    }
    function close(v) { m.hidden = true; m.onclick = null; resolve(v); }
    m.onclick = dismissable ? (e) => { if (e.target === m) close(undefined); } : null;
    m.hidden = false;
    modal.close = close;
  });
}
function closeModal() { if (modal.close) modal.close(undefined); }

function busy(title, text = '') {
  modal({ title, body: `<div class="spinner"></div><p class="hint" style="text-align:center">${esc(text)}</p>` });
}

function canvasToBlob(c, type = 'image/png', q) {
  if (c.convertToBlob) return c.convertToBlob({ type, quality: q });
  return new Promise((r) => c.toBlob(r, type, q));
}

async function thumbOf(canvas, size = 160) {
  const s = Math.min(1, size / Math.max(canvas.width, canvas.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(canvas.width * s)); c.height = Math.max(1, Math.round(canvas.height * s));
  const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(canvas, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.8);
}

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 20000);
}

function safeName(s) {
  return (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9 _.-]/g, '').trim().replace(/\s+/g, '-') || 'diseno';
}

// ---------------------------------------------------------------- visor con zoom
class Viewer {
  constructor(el, { onTap, onDragStart, onDragMove, onDragEnd } = {}) {
    this.el = el; this.canvas = $('canvas', el); this.onTap = onTap;
    this.onDragStart = onDragStart; this.onDragMove = onDragMove; this.onDragEnd = onDragEnd; this.dragging = false;
    this.s = 1; this.tx = 0; this.ty = 0; this.pointers = new Map();
    // reglas en cm a lo largo de los bordes (solo en pantalla)
    this.unit = null; // {mmPerPx, x0, y0}: milímetros por píxel del contenido y origen del diseño
    this.rulers = ['top', 'left'].map((side) => {
      const r = document.createElement('canvas'); r.className = `ruler ruler-${side}`; el.append(r); return r;
    });
    el.addEventListener('pointerdown', (e) => this.down(e));
    el.addEventListener('pointermove', (e) => this.move(e));
    el.addEventListener('pointerup', (e) => this.up(e));
    el.addEventListener('pointercancel', (e) => this.up(e, true));
    el.addEventListener('wheel', (e) => { e.preventDefault(); const r = el.getBoundingClientRect(); this.zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0015)); }, { passive: false });
    $$('[data-zoom]', el).forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      const z = b.dataset.zoom;
      if (z === 'fit') this.fit();
      else this.zoomAt(el.clientWidth / 2, el.clientHeight / 2, z === 'in' ? 1.4 : 1 / 1.4);
    }));
    $$('[data-zoom]', el).forEach((b) => b.addEventListener('pointerdown', (e) => e.stopPropagation()));
  }
  set(src, keepView = false) {
    const same = this.canvas.width === src.width && this.canvas.height === src.height;
    this.canvas.width = src.width; this.canvas.height = src.height;
    this.canvas.getContext('2d').drawImage(src, 0, 0);
    if (!keepView || !same || !this._fitted) this.fit(); else this.apply();
  }
  fit() {
    const R = this.unit && settings.rulers !== false ? 22 : 0; // espacio de las reglas
    const vw = (this.el.clientWidth || 300) - R, vh = (this.el.clientHeight || 300) - R;
    const cw = this.canvas.width || 1, ch = this.canvas.height || 1;
    this.s = Math.min(vw / cw, vh / ch) * 0.92;
    this.tx = R + (vw - cw * this.s) / 2; this.ty = R + (vh - ch * this.s) / 2;
    this._fitted = true; this.apply();
  }
  apply() { this.canvas.style.transform = `translate(${this.tx}px, ${this.ty}px) scale(${this.s})`; this.drawRulers(); }
  drawRulers() {
    const [top, left] = this.rulers, T = 22;
    const on = !!this.unit && settings.rulers !== false;
    top.hidden = left.hidden = !on;
    if (!on) return;
    const dpr = window.devicePixelRatio || 1, W = this.el.clientWidth, H = this.el.clientHeight;
    const pxPerMm = this.s / this.unit.mmPerPx; // píxeles de pantalla por mm
    // paso de las marcas: la menor que deje al menos 5 px entre ellas
    const steps = [1, 5, 10, 50, 100, 500];
    const minor = steps.find((st) => st * pxPerMm >= 5) || 500;
    const major = { 1: 10, 5: 10, 10: 50, 50: 100, 100: 500, 500: 1000 }[minor];
    const labelEvery = [10, 50, 100, 500, 1000].find((st) => st >= Math.min(major, 10) && st * pxPerMm >= 30) || 1000;
    const draw = (cv, horiz) => {
      const len = horiz ? W : H;
      cv.width = Math.round(len * dpr); cv.height = Math.round(T * dpr);
      cv.style.width = `${horiz ? len : T}px`; cv.style.height = `${horiz ? T : len}px`;
      if (!horiz) { cv.width = Math.round(T * dpr); cv.height = Math.round(len * dpr); }
      const ctx = cv.getContext('2d'); ctx.scale(dpr, dpr);
      ctx.fillStyle = 'rgba(22,19,15,0.88)'; ctx.fillRect(0, 0, horiz ? len : T, horiz ? T : len);
      ctx.strokeStyle = '#a99d8c'; ctx.fillStyle = '#e8e0d4'; ctx.lineWidth = 1; ctx.font = '10px system-ui, sans-serif';
      const origin = (horiz ? this.tx + this.unit.x0 * this.s : this.ty + this.unit.y0 * this.s);
      const mmStart = Math.floor((T - origin) / pxPerMm / minor) * minor, mmEnd = (len - origin) / pxPerMm;
      for (let mm = mmStart; mm <= mmEnd; mm += minor) {
        const p = origin + mm * pxPerMm;
        if (p < T - 1) continue;
        const big = mm % major === 0, lab = mm % labelEvery === 0;
        const k = lab ? 10 : big ? 7 : 4;
        ctx.beginPath();
        if (horiz) { ctx.moveTo(p + 0.5, T); ctx.lineTo(p + 0.5, T - k); } else { ctx.moveTo(T, p + 0.5); ctx.lineTo(T - k, p + 0.5); }
        ctx.stroke();
        if (lab) {
          const txt = String(Math.round(mm / 10));
          if (horiz) ctx.fillText(txt, p + 2, 10);
          else { ctx.save(); ctx.translate(10, p + 2); ctx.rotate(Math.PI / 2); ctx.fillText(txt, 0, 0); ctx.restore(); }
        }
      }
      if (horiz) { ctx.fillStyle = '#a99d8c'; ctx.fillText('cm', 3, 10); }
    };
    draw(top, true); draw(left, false);
  }
  zoomAt(x, y, f) {
    const ns = Math.min(40, Math.max(0.02, this.s * f));
    f = ns / this.s;
    this.tx = x - (x - this.tx) * f; this.ty = y - (y - this.ty) * f; this.s = ns; this.apply();
  }
  local(e) { const r = this.el.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
  down(e) {
    this.el.setPointerCapture(e.pointerId);
    const p = this.local(e);
    this.pointers.set(e.pointerId, p);
    if (this.pointers.size === 1) {
      this.start = { ...p, t: Date.now() }; this.moved = 0;
      this.dragging = !!(this.onDragStart && this.onDragStart((p.x - this.tx) / this.s, (p.y - this.ty) / this.s, this.s));
    } else { this.start = null; if (this.dragging) { this.dragging = false; this.onDragEnd && this.onDragEnd(); } }
  }
  move(e) {
    if (!this.pointers.has(e.pointerId)) return;
    const p = this.local(e), prev = this.pointers.get(e.pointerId);
    if (this.dragging && this.pointers.size === 1) {
      this.pointers.set(e.pointerId, p);
      this.onDragMove && this.onDragMove((p.x - this.tx) / this.s, (p.y - this.ty) / this.s);
      return;
    }
    if (this.pointers.size === 1) {
      this.tx += p.x - prev.x; this.ty += p.y - prev.y; this.moved += Math.abs(p.x - prev.x) + Math.abs(p.y - prev.y);
      this.pointers.set(e.pointerId, p); this.apply();
    } else if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.entries()];
      const other = a[0] === e.pointerId ? b[1] : a[1];
      const d0 = Math.hypot(prev.x - other.x, prev.y - other.y), d1 = Math.hypot(p.x - other.x, p.y - other.y);
      const mx = (p.x + other.x) / 2, my = (p.y + other.y) / 2, pmx = (prev.x + other.x) / 2, pmy = (prev.y + other.y) / 2;
      this.tx += mx - pmx; this.ty += my - pmy;
      if (d0 > 0) this.zoomAt(mx, my, d1 / d0);
      this.pointers.set(e.pointerId, p);
    }
  }
  up(e, cancel) {
    if (this.dragging) {
      this.dragging = false; this.pointers.delete(e.pointerId);
      this.onDragEnd && this.onDragEnd();
      return;
    }
    const wasSingle = this.pointers.size === 1 && this.start;
    this.pointers.delete(e.pointerId);
    if (!cancel && wasSingle && this.moved < 10 && Date.now() - this.start.t < 500 && this.onTap) {
      const p = this.local(e);
      this.onTap((p.x - this.tx) / this.s, (p.y - this.ty) / this.s);
    }
    if (this.pointers.size === 1) { const [p] = this.pointers.values(); this.start = null; this.moved = 99; void p; }
  }
}

// ---------------------------------------------------------------- navegación
function show(view) {
  if ((view === 'editor' || view === 'sheets') && state.mode === 'single' && !state.design) {
    toast('Primero abre un diseño desde Inicio.'); view = 'home';
  }
  if (view === 'sheets' && state.mode === 'multi') view = 'multi';
  if (view === 'editor' && state.mode === 'multi' && !state.editingMultiItem) {
    if (!state.multi.items.length) { toast('Añade un diseño a la hoja.'); view = 'multi'; }
    else { openMultiItemEditor(state.multi.items[0]); return; }
  }
  state.view = view;
  $$('.view').forEach((v) => (v.hidden = v.id !== `view-${view}`));
  if (view === 'skin' && !editingDesign()) { toast('Primero abre un diseño.'); return; }
  const tab = view === 'multi' ? 'sheets' : view === 'skin' ? 'editor' : view;
  $$('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.view === tab));
  window.scrollTo(0, 0);
  if (view === 'home') renderHome();
  if (view === 'editor') { syncEditorControls(); requestAnimationFrame(() => updateEditorPreview(true)); }
  if (view === 'sheets') { syncSheetControls(); requestAnimationFrame(() => updateSheets(true)); }
  if (view === 'multi') { requestAnimationFrame(() => renderMulti(true)); }
  if (view === 'settings') syncSettings();
  if (view === 'skin') requestAnimationFrame(() => skinOpen());
}
$$('.tabbar button').forEach((b) => b.addEventListener('click', () => show(b.dataset.view)));

// ---------------------------------------------------------------- abrir archivos
let pdfjs = null;
async function loadPdfJs() {
  if (pdfjs) return pdfjs;
  pdfjs = await import('../vendor/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdf.worker.min.mjs', import.meta.url).href;
  return pdfjs;
}

const MAX_SRC = 5000;

async function loadSource(file) {
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  if (isPdf) {
    const lib = await loadPdfJs();
    const doc = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    let pageNo = 1;
    if (doc.numPages > 1) {
      const sel = document.createElement('select');
      sel.style.width = '100%';
      for (let i = 1; i <= doc.numPages; i++) sel.add(new Option(`Página ${i}`, i));
      const wrap = document.createElement('div');
      wrap.innerHTML = `<p class="hint">El PDF tiene ${doc.numPages} páginas. ¿Cuál quieres usar?</p>`;
      const f = document.createElement('label'); f.className = 'field'; f.append(sel); wrap.append(f);
      const ok = await modal({ title: 'Elegir página', body: wrap, actions: [{ label: 'Cancelar', value: false }, { label: 'Usar esta página', kind: 'primary', value: true }] });
      if (!ok) return null;
      pageNo = +sel.value;
      busy('Abriendo diseño…');
    }
    const page = await doc.getPage(pageNo);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(300 / 72, MAX_SRC / Math.max(base.width, base.height));
    const vp = page.getViewport({ scale });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp, background: 'white' }).promise;
    const { canvas, box } = autoTrim(c);
    const pxPerMm = scale * 72 / 25.4;
    return { canvas, naturalMm: { w: box.w / pxPerMm, h: box.h / pxPerMm }, name: file.name.replace(/\.pdf$/i, '') };
  }
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch (e) {
    bmp = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('No se pudo leer la imagen.')); i.src = URL.createObjectURL(file); });
  }
  const s = Math.min(1, MAX_SRC / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
  const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  const { canvas } = autoTrim(c);
  return { canvas, naturalMm: null, name: file.name.replace(/\.[a-z0-9]+$/i, '') };
}

async function sourceFromBlob(blob) {
  const bmp = await createImageBitmap(blob);
  const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
  c.getContext('2d').drawImage(bmp, 0, 0);
  return c;
}

$('#fileNew').addEventListener('change', async (e) => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  busy('Abriendo diseño…', file.name);
  try {
    const src = await loadSource(file);
    if (!src) { closeModal(); return; }
    const d = newDesign(src.canvas, src.naturalMm ? { widthMm: Math.round(src.naturalMm.w), heightMm: Math.round(src.naturalMm.h) } : { widthMm: 150 });
    d.name = src.name;
    state.mode = 'single'; state.design = d; state.recordId = null;
    state.meta = { client: '', zone: '', name: src.name };
    state.selected.clear(); state.density = settings.density; state.editingMultiItem = null;
    closeModal();
    show('editor');
  } catch (err) {
    console.error(err);
    await modal({ title: 'No se pudo abrir', body: `<p>${esc(err.message || err)}</p>`, actions: [{ label: 'Vale', kind: 'primary' }] });
  }
});

// ---------------------------------------------------------------- editor
let zoneDraft = null, eraseDraft = null, eraseRaf = 0;
const editorViewer = new Viewer($('#editorViewer'), {
  onTap: (x, y) => editorTap(x, y),
  onDragStart: (x, y) => {
    if (state.editMode === 'erase' || state.editMode === 'pencil') { eraseDraft = [[x, y]]; redrawEditorOverlay(); return true; }
    if (state.editMode !== 'drawZone') return false;
    zoneDraft = { x0: x, y0: y, x1: x, y1: y }; return true;
  },
  onDragMove: (x, y) => {
    if (eraseDraft) {
      // estabilizador: el trazo sigue al dedo con un poco de retraso, así sale más fluido
      const k = [1, 0.5, 0.3, 0.18][flowLevel()];
      const [lx, ly] = eraseDraft[eraseDraft.length - 1];
      eraseDraft.push([lx + (x - lx) * k, ly + (y - ly) * k]); eraseDraft._end = [x, y];
      if (!eraseRaf) eraseRaf = requestAnimationFrame(() => { eraseRaf = 0; redrawEditorOverlay(); }); return; }
    if (!zoneDraft) return; zoneDraft.x1 = x; zoneDraft.y1 = y; redrawEditorOverlay();
  },
  onDragEnd: () => { if (eraseDraft) finishErase(); else finishZone(); },
});
let previewTimer = null;

function previewKey(d, maxPx) {
  return JSON.stringify([d.id, d.srcVersion || 0, d.rotation, d.mirrorH, d.mirrorV, d.widthMm, d.heightMm, d.adjust, d.zones || [], settings.calib, maxPx]);
}
function getPreview(d, maxPx = 1400) {
  const k = previewKey(d, maxPx);
  d._pv = d._pv || {};
  if (!d._pv[k]) {
    d._pv = {}; // una sola en caché por tamaño
    d._pv[k] = renderPreview(d, settings.calib, maxPx);
  }
  return d._pv[k];
}

function editingDesign() { return state.editingMultiItem || state.design; }

function syncEditorControls() {
  const d = editingDesign(); if (!d) return;
  $('#wCm').value = (d.widthMm / 10).toFixed(1);
  $('#hCm').value = (d.heightMm / 10).toFixed(1);
  $('#lock').classList.toggle('on', d.lockRatio);
  $('#mirH').classList.toggle('on', d.mirrorH);
  $('#mirV').classList.toggle('on', d.mirrorV);
  $('#showOrig').classList.toggle('on', state.showOrig);
  $$('#modeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.v === d.adjust.mode));
  const layer = d.adjust.layer || 'completa';
  $$('.layer-seg button').forEach((b) => b.classList.toggle('on', b.dataset.v === layer));
  $('#modeSeg').hidden = layer !== 'completa'; $('#modeTitle').hidden = layer !== 'completa';
  $('#layerHint').textContent = layer === 'lineas' ? 'Solo lo más oscuro: el trazo de línea.' : layer === 'sombras' ? 'El borde de las zonas grises, para marcar dónde va la sombra.' : '';
  setSlider('#aShade', d.adjust.shade);
  setSlider('#aLineThr', d.adjust.lineThr);
  setSlider('#aSpeck', d.adjust.despeckle, (v) => v ? `hasta ${cm(v * 5)} mm` : 'No');
  setSlider('#aThick', d.adjust.thicken, (v) => v ? `+${cm(v * 1.25)} mm` : 'No');
  setSlider('#aThr', d.adjust.threshold);
  setSlider('#aSens', d.adjust.edgeSens);
  setSlider('#aLine', d.adjust.lineWidth, (v) => `${(v / 8).toFixed(2).replace('.', ',')} mm`);
  setSlider('#aBri', d.adjust.brightness);
  setSlider('#aCon', d.adjust.contrast);
  $('#aInv').checked = d.adjust.invert;
  const key = layer === 'completa' ? d.adjust.mode : `${layer}-capa`;
  $$('.sliders .sl[data-modes]').forEach((l) => (l.hidden = !l.dataset.modes.split(' ').includes(key)));
  const multi = !!state.editingMultiItem;
  $('#wrapBtn').textContent = d._undoWrap ? 'Deshacer envolvente' : 'Envolvente';
  $('#editorBack').hidden = !multi;
  $('#toSheets').hidden = multi;
  updateSizeHint();
  updateTrimButton();
  renderAdjBar();
  renderZones();
  const iso = d.adjust.isolate;
  $('#isoBox').hidden = !iso;
  if (iso) { setSlider('#isoTol', iso.tol); $('#isoInfo').innerHTML = `Color aislado <span style="display:inline-block;width:14px;height:14px;border-radius:4px;vertical-align:-2px;border:1px solid #888;background:rgb(${iso.r},${iso.g},${iso.b})"></span>`; }
  $('#photoUndo').hidden = !(d._photoUndo && d._photoUndo.length);
}

function setSlider(sel, v, fmt) {
  const i = $(sel); i.value = v;
  const o = i.parentElement.querySelector('output');
  i._fmt = fmt || ((x) => String(x));
  o.textContent = i._fmt(+i.value);
}

/** Distribución de hojas de un diseño; usa la tinta de la vista previa para gastar menos papel. */
function layoutFor(d) {
  const pv = getPreview(d, 1600);
  return computeTiles(designDots(d, settings.calib), d.tiling, { bits: pv.bits, w: pv.canvas.width, h: pv.canvas.height, s: pv.scale });
}

let hintTimer = null;
function updateSizeHint() {
  const d = editingDesign(); if (!d) return;
  if (state.editingMultiItem) { $('#sizeHint').textContent = 'Este diseño va en la hoja con varios diseños.'; return; }
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => {
    const n = layoutFor(d).used;
    $('#sizeHint').textContent = n <= 1 ? 'Cabe en una sola hoja.' : `Se imprimirá en ${n} hojas.`;
  }, 350);
}

function updateEditorPreview(refit = false) {
  const d = editingDesign(); if (!d) return;
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    let c, sc;
    if (state.showOrig) {
      const dots = designDots(d, settings.calib);
      sc = Math.min(1, 1400 / Math.max(dots.w, dots.h));
      c = renderRegion(d, dots, 0, 0, dots.w, dots.h, sc);
    } else { const pv = getPreview(d); c = pv.canvas; sc = pv.scale; }
    // píxeles de la vista previa por punto → mm por píxel (con la calibración, 1 punto = 1/8 mm)
    editorViewer.unit = { mmPerPx: 1 / (sc * PRINTER.dotsPerMm * settings.calib.x), x0: 0, y0: 0 };
    state._edBase = c;
    editorViewer.set(withZones(c, d), !refit);
    $('#editorBadge').textContent = `${cm(d.widthMm)} × ${cm(d.heightMm)} cm`;
  }, refit ? 0 : 120);
}

function onSizeInput(which) {
  const d = editingDesign(); if (!d) return;
  const v = parseFloat(String($(which === 'w' ? '#wCm' : '#hCm').value).replace(',', '.'));
  if (!(v > 0)) return;
  const asp = designAspect(d);
  if (which === 'w') { d.widthMm = v * 10; if (d.lockRatio) { d.heightMm = Math.round(d.widthMm * asp * 10) / 10; $('#hCm').value = (d.heightMm / 10).toFixed(1); } }
  else { d.heightMm = v * 10; if (d.lockRatio) { d.widthMm = Math.round(d.heightMm / asp * 10) / 10; $('#wCm').value = (d.widthMm / 10).toFixed(1); } }
  updateSizeHint(); updateEditorPreview();
}
$('#wCm').addEventListener('input', () => onSizeInput('w'));
$('#hCm').addEventListener('input', () => onSizeInput('h'));
$('#lock').addEventListener('click', () => {
  const d = editingDesign(); d.lockRatio = !d.lockRatio;
  if (d.lockRatio) { d.heightMm = Math.round(d.widthMm * designAspect(d) * 10) / 10; }
  syncEditorControls(); updateEditorPreview();
});
function rotate(delta) {
  const d = editingDesign(); if (!d) return;
  d.rotation = (d.rotation + delta + 360) % 360;
  [d.widthMm, d.heightMm] = [d.heightMm, d.widthMm];
  for (const z of d.zones || []) {
    const { u, v, w, h } = z;
    Object.assign(z, delta > 0 ? { u: 1 - v - h, v: u, w: h, h: w } : { u: v, v: 1 - u - w, w: h, h: w });
  }
  syncEditorControls(); updateEditorPreview(true);
}
$('#rotL').addEventListener('click', () => rotate(-90));
$('#rotR').addEventListener('click', () => rotate(90));
$('#mirH').addEventListener('click', () => { const d = editingDesign(); d.mirrorH = !d.mirrorH; for (const z of d.zones || []) z.u = 1 - z.u - z.w; syncEditorControls(); updateEditorPreview(); });
$('#mirV').addEventListener('click', () => { const d = editingDesign(); d.mirrorV = !d.mirrorV; for (const z of d.zones || []) z.v = 1 - z.v - z.h; syncEditorControls(); updateEditorPreview(); });
$('#showOrig').addEventListener('click', () => { state.showOrig = !state.showOrig; syncEditorControls(); updateEditorPreview(); });
$$('#modeSeg button').forEach((b) => b.addEventListener('click', () => {
  const d = editingDesign(); d.adjust.mode = b.dataset.v; syncEditorControls(); updateEditorPreview();
}));
const sliderMap = { '#aLineThr': 'lineThr', '#aShade': 'shade', '#aSpeck': 'despeckle', '#aThick': 'thicken', '#aThr': 'threshold', '#aSens': 'edgeSens', '#aLine': 'lineWidth', '#aBri': 'brightness', '#aCon': 'contrast' };
for (const [sel, key] of Object.entries(sliderMap)) {
  $(sel).addEventListener('input', (e) => {
    const d = editingDesign(); d.adjust[key] = +e.target.value;
    e.target.parentElement.querySelector('output').textContent = e.target._fmt(+e.target.value);
    updateEditorPreview();
  });
}
$$('.layer-seg button').forEach((b) => b.addEventListener('click', () => {
  const d = state.view === 'sheets' ? state.design : editingDesign(); if (!d) return;
  d.adjust.layer = b.dataset.v;
  if (state.view === 'sheets') { syncSheetControls(); updateSheets(); } else { syncEditorControls(); updateEditorPreview(); }
}));
$('#aInv').addEventListener('change', (e) => { editingDesign().adjust.invert = e.target.checked; updateEditorPreview(); });
$('#aReset').addEventListener('click', () => { const d = editingDesign(); d.adjust = { ...DEFAULT_ADJUST }; syncEditorControls(); updateEditorPreview(); });
// Recortar al dibujo: busca la tinta real (tras umbral y limpieza) y corta la imagen original
async function trimToInk() {
  const d = editingDesign(); if (!d) return;
  if (d._undoTrim) { // segundo toque: deshacer
    const u = d._undoTrim;
    if ((u.rotation % 180) !== (d.rotation % 180)) [u.widthMm, u.heightMm] = [u.heightMm, u.widthMm];
    delete u.rotation;
    Object.assign(d, u); d._undoTrim = null; d.srcVersion = (d.srcVersion || 0) + 1;
    syncEditorControls(); updateEditorPreview(true); updateTrimButton(); toast('Recorte deshecho.'); return;
  }
  busy('Buscando el dibujo…'); await sleep(30);
  const src = d.source, sw = src.width, sh = src.height;
  const k = Math.min(1, 1600 / Math.max(sw, sh));
  const c = makeCanvas(Math.max(1, Math.round(sw * k)), Math.max(1, Math.round(sh * k)));
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(src, 0, 0, c.width, c.height);
  // puntos de impresión por píxel de la imagen original (ejes de la imagen sin girar)
  const rot = d.rotation % 180 !== 0;
  const mmX = (rot ? d.heightMm : d.widthMm) / sw, mmY = (rot ? d.widthMm : d.heightMm) / sh;
  const dotsPerPx = mmX * 8;
  // para buscar el borde: sin tramado (el gris del papel se convertiría en puntos) y quitando motas
  const a = d.adjust;
  const adj = { ...a, layer: 'completa', mode: a.mode === 'contorno' ? 'contorno' : 'umbral', despeckle: Math.max(1, a.despeckle || 0), thicken: 0 };
  const bits = processCanvas(c, adj, k / Math.max(1e-6, dotsPerPx)); // píxeles de la muestra por punto
  const W = c.width, H = c.height;
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (bits[y * W + x]) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  closeModal();
  if (x1 < 0) { toast('No se ve nada que imprimir con estos ajustes.'); return; }
  const pad = Math.round(1 / mmX); // 1 mm de margen
  const sx = Math.max(0, Math.floor(x0 / k) - pad), sy = Math.max(0, Math.floor(y0 / k) - pad);
  const ex = Math.min(sw, Math.ceil((x1 + 1) / k) + pad), ey = Math.min(sh, Math.ceil((y1 + 1) / k) + pad);
  const cw = ex - sx, ch = ey - sy;
  if (cw >= sw - 2 && ch >= sh - 2) { toast('El diseño ya está ajustado al dibujo.'); return; }
  const out = document.createElement('canvas'); out.width = cw; out.height = ch;
  out.getContext('2d').drawImage(src, sx, sy, cw, ch, 0, 0, cw, ch);
  d._undoTrim = { source: src, widthMm: d.widthMm, heightMm: d.heightMm, _blob: d._blob, rotation: d.rotation };
  const newW = cw * mmX, newH = ch * mmY;
  d.source = out; d._blob = null; d.srcVersion = (d.srcVersion || 0) + 1;
  if (d.zones && d.zones.length) { d.zones = []; state.adjZone = null; setTimeout(() => toast('Las zonas se han quitado al recortar.'), 3600); }
  if (rot) { d.widthMm = Math.round(newH * 10) / 10; d.heightMm = Math.round(newW * 10) / 10; }
  else { d.widthMm = Math.round(newW * 10) / 10; d.heightMm = Math.round(newH * 10) / 10; }
  syncEditorControls(); updateEditorPreview(true); updateTrimButton();
  toast(`Recortado a ${cm(d.widthMm)} × ${cm(d.heightMm)} cm, a la misma escala.`, 3500);
}
function updateTrimButton() {
  const d = editingDesign();
  $('#trimInk').textContent = d && d._undoTrim ? 'Deshacer recorte' : 'Recortar al dibujo';
}
$('#trimInk').addEventListener('click', trimToInk);
$('#toSheets').addEventListener('click', () => show('sheets'));
$('#editorBack').addEventListener('click', () => { state.editingMultiItem = null; show('multi'); });


// ---------------------------------------------------------------- barra de ajustes bajo la imagen
const ADJ = {
  threshold: { label: 'Umbral', min: 20, max: 240, step: 1 },
  edgeSens: { label: 'Sensibilidad', min: 1, max: 100, step: 1 },
  lineWidth: { label: 'Grosor de línea', min: 1, max: 8, step: 1, fmt: (v) => `${(v / 8).toFixed(2).replace('.', ',')} mm` },
  lineThr: { label: 'Umbral de línea', min: 20, max: 200, step: 1 },
  shade: { label: 'Límite de sombra', min: 120, max: 250, step: 1 },
  brightness: { label: 'Brillo', min: -100, max: 100, step: 1 },
  contrast: { label: 'Contraste', min: -100, max: 100, step: 1 },
  despeckle: { label: 'Puntos sueltos', min: 0, max: 6, step: 1, fmt: (v) => (v ? `${cm(v * 5)} mm` : 'No') },
  thicken: { label: 'Engordar', min: 0, max: 4, step: 1, fmt: (v) => (v ? `+${cm(v * 1.25)} mm` : 'No') },
};
function adjKeys(d) {
  const a = d.adjust, layer = a.layer || 'completa', keys = [];
  if (layer === 'completa' && a.mode !== 'contorno') keys.push('threshold');
  if (layer === 'completa' && a.mode === 'contorno') keys.push('edgeSens', 'lineWidth');
  if (layer !== 'completa') keys.push('lineThr');
  if (layer === 'sombras') keys.push('shade', 'lineWidth');
  keys.push('brightness', 'contrast', 'despeckle', 'thicken');
  return keys;
}
function adjZone(d) { return (d.zones || []).find((z) => z.id === state.adjZone) || null; }
function adjValue(d, k) { const z = adjZone(d); return z && z.adjust[k] !== undefined ? z.adjust[k] : d.adjust[k]; }
function renderAdjBar() {
  const d = editingDesign(); if (!d) return;
  const tgt = $('#adjTarget');
  const zones = d.zones || [];
  tgt.hidden = !zones.length;
  if (!adjZone(d)) state.adjZone = null;
  tgt.innerHTML = '';
  [{ id: null, label: 'Toda la imagen' }, ...zones.map((z, i) => ({ id: z.id, label: `Zona ${i + 1}${z.erase ? ' (vacía)' : ''}` }))].forEach((o) => {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = o.label;
    b.classList.toggle('on', o.id === state.adjZone);
    b.onclick = () => { state.adjZone = o.id; renderAdjBar(); renderZones(); redrawEditorOverlay(); };
    tgt.append(b);
  });
  const keys = adjKeys(d);
  if (!keys.includes(state.adjSel)) state.adjSel = keys[0];
  const chips = $('#adjChips'); chips.innerHTML = '';
  for (const k of keys) {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = ADJ[k].label;
    b.classList.toggle('on', k === state.adjSel);
    b.onclick = () => { state.adjSel = k; renderAdjBar(); };
    chips.append(b);
  }
  const c = ADJ[state.adjSel], r = $('#adjRange');
  r.min = c.min; r.max = c.max; r.step = c.step; r.value = adjValue(d, state.adjSel);
  $('#adjOut').textContent = (c.fmt || String)(+r.value);
}
function setAdj(v) {
  const d = editingDesign(); if (!d) return;
  const c = ADJ[state.adjSel];
  v = Math.max(c.min, Math.min(c.max, v));
  const z = adjZone(d);
  if (z) z.adjust[state.adjSel] = v; else d.adjust[state.adjSel] = v;
  $('#adjRange').value = v; $('#adjOut').textContent = (c.fmt || String)(v);
  updateEditorPreview();
}
$('#adjRange').addEventListener('input', (e) => setAdj(+e.target.value));
$('#adjMinus').addEventListener('click', () => setAdj(+$('#adjRange').value - ADJ[state.adjSel].step));
$('#adjPlus').addEventListener('click', () => setAdj(+$('#adjRange').value + ADJ[state.adjSel].step));


// ---------------------------------------------------------------- foto, fondo, color aislado y zonas
function setEditMode(mode, text) {
  state.editMode = mode;
  if (mode === 'pickColor' || mode === 'tapBg') { if (state._prevShowOrig === undefined) state._prevShowOrig = state.showOrig; state.showOrig = true; }
  else if (state._prevShowOrig !== undefined) { state.showOrig = state._prevShowOrig; state._prevShowOrig = undefined; }
  $('#editorMode').hidden = !mode;
  $('#editorModeText').textContent = text || '';
  $('#brushBox').hidden = mode !== 'erase' && mode !== 'pencil';
  if (typeof updateFlowBtn === 'function') updateFlowBtn();
  $('#brushSize').textContent = `${String(brushMm()).replace('.', ',')} mm`;
  syncEditorControls(); updateEditorPreview();
}
$('#editorModeDone').addEventListener('click', () => { zoneDraft = null; setEditMode(null); });

function bakeSource(d, canvas, keep = 6) {
  d._photoUndo = d._photoUndo || [];
  d._photoUndo.push({ source: d.source, _blob: d._blob });
  while (d._photoUndo.length > keep) d._photoUndo.shift();
  d.source = canvas; d._blob = null; d.srcVersion = (d.srcVersion || 0) + 1;
}
$('#photoUndo').addEventListener('click', () => {
  const d = editingDesign(); if (!d || !d._photoUndo || !d._photoUndo.length) return;
  const u = d._photoUndo.pop(); d.source = u.source; d._blob = u._blob; d.srcVersion = (d.srcVersion || 0) + 1;
  syncEditorControls(); updateEditorPreview(); toast('Deshecho.');
});

$('#enhanceBtn').addEventListener('click', async () => {
  const d = editingDesign(); if (!d) return;
  busy('Mejorando la foto…'); await sleep(30);
  try { bakeSource(d, enhancePhoto(d.source)); closeModal(); syncEditorControls(); updateEditorPreview(); toast('Luz igualada y contraste mejorado.'); }
  catch (e) { console.error(e); closeModal(); toast('No se pudo mejorar la foto.'); }
});
$('#bgBtn').addEventListener('click', async () => {
  const d = editingDesign(); if (!d) return;
  busy('Quitando el fondo…'); await sleep(30);
  try {
    const r = removeBackground(d.source, { tol: 40 });
    closeModal();
    if (r.share < 0.01) { toast('No he encontrado un fondo claro alrededor. Prueba «Tocar para quitar fondo».', 4000); return; }
    bakeSource(d, r.canvas); syncEditorControls(); updateEditorPreview();
    toast(`Fondo quitado (${Math.round(r.share * 100)} % de la imagen). Si queda algo, usa «Tocar para quitar fondo».`, 4000);
  } catch (e) { console.error(e); closeModal(); toast('No se pudo quitar el fondo.'); }
});
$('#bgTapBtn').addEventListener('click', () => setEditMode('tapBg', 'Toca el fondo que quieras quitar'));
$('#isoBtn').addEventListener('click', () => setEditMode('pickColor', 'Toca el color que quieres sacar'));
$('#isoTol').addEventListener('input', (e) => {
  const d = editingDesign(); if (!d || !d.adjust.isolate) return;
  d.adjust.isolate.tol = +e.target.value; e.target.parentElement.querySelector('output').textContent = e.target.value; updateEditorPreview();
});
$('#isoOff').addEventListener('click', () => { const d = editingDesign(); if (!d) return; delete d.adjust.isolate; syncEditorControls(); updateEditorPreview(); });

async function editorTap(x, y) {
  const d = editingDesign(), base = state._edBase;
  if (!d || !base || !state.editMode) return;
  if (x < 0 || y < 0 || x >= base.width || y >= base.height) return;
  if (state.editMode === 'erase' || state.editMode === 'pencil') { eraseDraft = [[x, y]]; finishErase(); return; }
  if (state.editMode === 'pickColor') {
    const px = base.getContext('2d', { willReadFrequently: true }).getImageData(Math.floor(x), Math.floor(y), 1, 1).data;
    d.adjust.isolate = { r: px[0], g: px[1], b: px[2], tol: d.adjust.isolate ? d.adjust.isolate.tol : 40 };
    setEditMode(null);
    toast('Color aislado. Ajusta «Parecido del color» si hace falta.');
  } else if (state.editMode === 'tapBg') {
    const p = designToSource(d, x / base.width, y / base.height);
    busy('Quitando el fondo…'); await sleep(30);
    const r = removeBackground(d.source, { tol: 40, seeds: [p] });
    closeModal();
    if (r.share < 0.0005) { toast('Ahí no hay fondo que quitar.'); return; }
    bakeSource(d, r.canvas); syncEditorControls(); updateEditorPreview();
  }
}



// suavizado del trazo (flow): 0 = sin suavizar … 3 = muy suave
function flowLevel() { return settings.flow ?? 2; }
const FLOW_NAMES = ['Flow: no', 'Flow: bajo', 'Flow: medio', 'Flow: alto'];
function updateFlowBtn() { $('#brushFlow').textContent = FLOW_NAMES[flowLevel()]; }
$('#brushFlow').addEventListener('click', (e) => { e.stopPropagation(); settings.flow = (flowLevel() + 1) % 4; saveSettings(); updateFlowBtn(); });
/** Redondea una polilínea (Chaikin), más veces cuanto más flow. */
function smoothPoints(pts) {
  let p = pts.slice();
  // quita puntos casi repetidos
  p = p.filter((q, i) => i === 0 || Math.hypot(q[0] - p[i - 1][0], q[1] - p[i - 1][1]) > 0.4 || i === p.length - 1);
  const it = [0, 1, 2, 3][flowLevel()];
  for (let n = 0; n < it && p.length > 2; n++) {
    const out = [p[0]];
    for (let i = 0; i < p.length - 1; i++) {
      const [ax, ay] = p[i], [bx, by] = p[i + 1];
      out.push([ax * 0.75 + bx * 0.25, ay * 0.75 + by * 0.25], [ax * 0.25 + bx * 0.75, ay * 0.25 + by * 0.75]);
    }
    out.push(p[p.length - 1]);
    p = out;
  }
  return p;
}
/** Traza la línea con curvas que pasan por los puntos medios: sin esquinas. */
function smoothPath(ctx, p) {
  if (!p.length) return;
  ctx.moveTo(p[0][0], p[0][1]);
  if (p.length < 3) { for (let i = 1; i < p.length; i++) ctx.lineTo(p[i][0], p[i][1]); return; }
  for (let i = 1; i < p.length - 1; i++) {
    const mx = (p[i][0] + p[i + 1][0]) / 2, my = (p[i][1] + p[i + 1][1]) / 2;
    ctx.quadraticCurveTo(p[i][0], p[i][1], mx, my);
  }
  const l = p[p.length - 1]; ctx.lineTo(l[0], l[1]);
}

// borrador: pinta de blanco en la imagen original lo que se pase con el dedo
function brushKey() { return state.editMode === 'pencil' ? 'pencilMm' : 'brushMm'; }
function brushMm() { return settings[brushKey()] || (state.editMode === 'pencil' ? 1 : 4); }
$('#brushMinus').addEventListener('click', (e) => { e.stopPropagation(); settings[brushKey()] = Math.max(state.editMode === 'pencil' ? 0.5 : 1, brushMm() - (state.editMode === 'pencil' ? 0.5 : 1)); saveSettings(); $('#brushSize').textContent = `${String(brushMm()).replace('.', ',')} mm`; });
$('#brushPlus').addEventListener('click', (e) => { e.stopPropagation(); settings[brushKey()] = Math.min(30, brushMm() + (state.editMode === 'pencil' ? 0.5 : 1)); saveSettings(); $('#brushSize').textContent = `${String(brushMm()).replace('.', ',')} mm`; });
['pointerdown', 'pointerup'].forEach((t) => $('#editorMode').addEventListener(t, (e) => e.stopPropagation()));
$('#brushUndo').addEventListener('click', (e) => { e.stopPropagation(); $('#photoUndo').click(); });
$('#pencilBtn').addEventListener('click', () => {
  setEditMode('pencil', 'Lápiz');
  window.scrollTo({ top: 0, behavior: 'smooth' });
});
$('#eraseBtn').addEventListener('click', () => {
  setEditMode('erase', 'Borrador');
  window.scrollTo({ top: 0, behavior: 'smooth' });
});
function finishErase() {
  const d = editingDesign(), base = state._edBase, raw = eraseDraft; eraseDraft = null;
  if (!d || !base || !raw || !raw.length) return;
  if (raw._end) raw.push(raw._end); // el trazo termina donde levantaste el dedo
  const pts = smoothPoints(raw);
  // puntos de la vista → píxeles de la imagen fuente
  const src = pts.map(([x, y]) => designToSource(d, x / base.width, y / base.height));
  const o = orientedSize(d);
  const srcPxPerMm = o.w / d.widthMm;
  const out = document.createElement('canvas'); out.width = d.source.width; out.height = d.source.height;
  const ctx = out.getContext('2d'); ctx.drawImage(d.source, 0, 0);
  const ink = state.editMode === 'pencil' ? '#000' : '#fff';
  ctx.strokeStyle = ink; ctx.fillStyle = ink; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.lineWidth = Math.max(1, brushMm() * srcPxPerMm);
  ctx.beginPath(); smoothPath(ctx, src.map((p) => [p.x, p.y]));
  if (src.length === 1) { ctx.arc(src[0].x, src[0].y, ctx.lineWidth / 2, 0, Math.PI * 2); ctx.fill(); } else ctx.stroke();
  bakeSource(d, out, 20);
  syncEditorControls(); updateEditorPreview();
}

// zonas: rectángulos u óvalos en coordenadas del diseño (0..1)
function withZones(c, d) {
  const zones = d.zones || [];
  if (!zones.length && !zoneDraft && !eraseDraft) return c;
  const o = document.createElement('canvas'); o.width = c.width; o.height = c.height;
  const ctx = o.getContext('2d'); ctx.drawImage(c, 0, 0);
  const lw = Math.max(2, c.width / 300);
  zones.forEach((z, i) => {
    const x = z.u * c.width, y = z.v * c.height, w = z.w * c.width, h = z.h * c.height;
    ctx.save();
    ctx.beginPath();
    if (z.shape === 'oval') ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2); else ctx.rect(x, y, w, h);
    if (z.erase) { ctx.fillStyle = 'rgba(192,57,43,0.18)'; ctx.fill(); }
    ctx.lineWidth = z.id === state.adjZone ? lw * 1.6 : lw; ctx.strokeStyle = '#1f6fb2'; ctx.setLineDash(z.id === state.adjZone ? [] : [lw * 4, lw * 3]); ctx.stroke();
    ctx.setLineDash([]); ctx.fillStyle = '#1f6fb2'; ctx.font = `bold ${lw * 9}px sans-serif`; ctx.fillText(String(i + 1), x + lw * 3, y + lw * 10);
    ctx.restore();
  });
  if (eraseDraft && eraseDraft.length) {
    ctx.save(); ctx.strokeStyle = state.editMode === 'pencil' ? 'rgba(20,20,20,0.85)' : 'rgba(224,82,58,0.55)'; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.lineWidth = brushMm() * c.width / d.widthMm;
    ctx.beginPath(); smoothPath(ctx, smoothPoints(eraseDraft));
    if (eraseDraft.length === 1) ctx.lineTo(eraseDraft[0][0] + 0.1, eraseDraft[0][1]);
    ctx.stroke(); ctx.restore();
  }
  if (zoneDraft) {
    ctx.save(); ctx.strokeStyle = '#1f6fb2'; ctx.lineWidth = lw; ctx.setLineDash([lw * 4, lw * 3]);
    const x = Math.min(zoneDraft.x0, zoneDraft.x1), y = Math.min(zoneDraft.y0, zoneDraft.y1);
    ctx.beginPath(); ctx.ellipse(x + Math.abs(zoneDraft.x1 - zoneDraft.x0) / 2, y + Math.abs(zoneDraft.y1 - zoneDraft.y0) / 2, Math.abs(zoneDraft.x1 - zoneDraft.x0) / 2, Math.abs(zoneDraft.y1 - zoneDraft.y0) / 2, 0, 0, Math.PI * 2); ctx.stroke();
    ctx.restore();
  }
  return o;
}
function redrawEditorOverlay() {
  const d = editingDesign(); if (!d || !state._edBase) return;
  editorViewer.set(withZones(state._edBase, d), true);
}
function finishZone() {
  const d = editingDesign(), base = state._edBase, z0 = zoneDraft; zoneDraft = null;
  if (!d || !base || !z0) return;
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const u0 = clamp01(Math.min(z0.x0, z0.x1) / base.width), v0 = clamp01(Math.min(z0.y0, z0.y1) / base.height);
  const u1 = clamp01(Math.max(z0.x0, z0.x1) / base.width), v1 = clamp01(Math.max(z0.y0, z0.y1) / base.height);
  if (u1 - u0 < 0.02 || v1 - v0 < 0.02) { redrawEditorOverlay(); toast('Arrastra un poco más para dibujar la zona.'); return; }
  d.zones = d.zones || [];
  const z = { id: cryptoId(), shape: 'oval', u: u0, v: v0, w: u1 - u0, h: v1 - v0, adjust: {}, erase: false };
  d.zones.push(z);
  state.adjZone = z.id;
  setEditMode(null);
  toast(`Zona ${d.zones.length} creada. Ajústala con la barra de debajo de la imagen.`, 3500);
}
$('#zoneAdd').addEventListener('click', () => setEditMode('drawZone', 'Arrastra para dibujar la zona'));
function renderZones() {
  const d = editingDesign(); const list = $('#zoneList'); list.innerHTML = '';
  if (!d) return;
  (d.zones || []).forEach((z, i) => {
    const el = document.createElement('div'); el.className = 'zone';
    el.innerHTML = `<b>Zona ${i + 1}</b><button type="button" data-a="adj">Ajustar</button><button type="button" data-a="shape">${z.shape === 'oval' ? 'Óvalo' : 'Rectángulo'}</button><button type="button" data-a="erase" class="${z.erase ? 'on' : ''}">Vaciar</button><button type="button" data-a="del">✕</button>`;
    el.querySelector('[data-a=adj]').classList.toggle('on', z.id === state.adjZone);
    el.querySelector('[data-a=adj]').onclick = () => { state.adjZone = z.id; renderAdjBar(); renderZones(); redrawEditorOverlay(); window.scrollTo({ top: 0, behavior: 'smooth' }); };
    el.querySelector('[data-a=shape]').onclick = () => { z.shape = z.shape === 'oval' ? 'rect' : 'oval'; renderZones(); updateEditorPreview(); };
    el.querySelector('[data-a=erase]').onclick = () => { z.erase = !z.erase; renderZones(); renderAdjBar(); updateEditorPreview(); };
    el.querySelector('[data-a=del]').onclick = () => { d.zones.splice(i, 1); if (state.adjZone === z.id) state.adjZone = null; renderZones(); renderAdjBar(); updateEditorPreview(); };
    list.append(el);
  });
}

// ---------------------------------------------------------------- hojas
let dragMark = null, dragRaf = 0;
const sheetsViewer = new Viewer($('#sheetsViewer'), {
  onTap: (x, y) => { if (!state.markEdit) tapSheet(x, y); },
  onDragStart: (x, y, vs) => {
    if (!state.markEdit || !sheetLayout || !sheetLayout.marks) return false;
    const { s, ox, oy } = sheetLayout;
    const hit = Math.max(24 / vs, 14 * s * 2);
    let best = null, bd = Infinity;
    for (const m of sheetLayout.marks) {
      const dd = Math.hypot(ox + m.x * s - x, oy + m.y * s - y);
      if (dd < bd) { bd = dd; best = m; }
    }
    if (!best || bd > hit) return false;
    dragMark = best; return true;
  },
  onDragMove: (x, y) => {
    if (!dragMark) return;
    const { s, ox, oy } = sheetLayout;
    const p = clampToBand({ x: (x - ox) / s, y: (y - oy) / s }, dragMark.band);
    const t = state.design.tiling;
    t.markPos = { ...(t.markPos || {}), [dragMark.key]: p };
    if (!dragRaf) dragRaf = requestAnimationFrame(() => { dragRaf = 0; updateSheets(); });
  },
  onDragEnd: () => { dragMark = null; updateSheets(); },
});
let sheetLayout = null;

function syncSheetControls() {
  const d = state.design; if (!d) return;
  const t = d.tiling;
  $$('#joinSeg button').forEach((b) => b.classList.toggle('on', b.dataset.v === t.join));
  $$('#orientSeg button').forEach((b) => b.classList.toggle('on', b.dataset.v === t.orientation));
  $$('#layoutSeg button').forEach((b) => b.classList.toggle('on', b.dataset.v === (t.layout || 'auto')));
  $('#ovRow').hidden = t.join !== 'solape';
  setSlider('#ovMm', t.overlapMm, (v) => `${cm(v)} cm`);
  $('#marks').checked = t.marks;
  $('#labelSw').checked = t.label ?? true;
  $('#markEdit').checked = !!state.markEdit;
  $('#axisV').checked = !!t.axisV; $('#axisH').checked = !!t.axisH;
  $$('#view-sheets .layer-seg button').forEach((b) => b.classList.toggle('on', b.dataset.v === (d.adjust.layer || 'completa')));
  setSlider('#density', state.density, densityLabel);
}
function densityLabel(v) { return ['Muy clara', 'Clara', 'Media-clara', 'Media', 'Oscura', 'Muy oscura'][v] || v; }

function updateSheets(refit = false) {
  const d = state.design; if (!d) return;
  const dots = designDots(d, settings.calib);
  const grid = layoutFor(d);
  const pv = getPreview(d, 1600);
  const s = pv.scale;
  // límites de la cuadrícula
  const minX = Math.min(0, ...grid.tiles.map((t) => t.x)), minY = Math.min(0, ...grid.tiles.map((t) => t.y));
  const maxX = Math.max(dots.w, ...grid.tiles.map((t) => t.x + t.w)), maxY = Math.max(dots.h, ...grid.tiles.map((t) => t.y + t.h));
  const pad = 12;
  const W = Math.ceil((maxX - minX) * s) + pad * 2, H = Math.ceil((maxY - minY) * s) + pad * 2;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#d9d3c9'; ctx.fillRect(0, 0, W, H);
  const ox = pad - minX * s, oy = pad - minY * s;
  // papel de cada hoja
  ctx.fillStyle = '#fff';
  for (const t of grid.tiles) ctx.fillRect(ox + t.x * s, oy + t.y * s, t.w * s, t.h * s);
  ctx.drawImage(pv.canvas, ox, oy);
  if (d.tiling.axisV || d.tiling.axisH) {
    ctx.save(); ctx.strokeStyle = '#1f6fb2'; ctx.lineWidth = 2; ctx.setLineDash([12, 4, 2, 4]);
    if (d.tiling.axisV) { ctx.beginPath(); ctx.moveTo(ox + dots.w * s / 2, oy); ctx.lineTo(ox + dots.w * s / 2, oy + dots.h * s); ctx.stroke(); }
    if (d.tiling.axisH) { ctx.beginPath(); ctx.moveTo(ox, oy + dots.h * s / 2); ctx.lineTo(ox + dots.w * s, oy + dots.h * s / 2); ctx.stroke(); }
    ctx.restore();
  }
  // vacías según la vista previa
  const empty = new Set();
  const pw = pv.canvas.width, ph = pv.canvas.height;
  for (const t of grid.tiles) {
    const x0 = Math.max(0, Math.floor(t.x * s)), y0 = Math.max(0, Math.floor(t.y * s));
    const x1 = Math.min(pw, Math.ceil((t.x + t.w) * s)), y1 = Math.min(ph, Math.ceil((t.y + t.h) * s));
    let ink = false;
    for (let y = y0; y < y1 && !ink; y++) for (let x = x0; x < x1; x++) if (pv.bits[y * pw + x]) { ink = true; break; }
    if (!ink) empty.add(t.label);
  }
  // solapes
  if (grid.overlap > 0) {
    ctx.fillStyle = 'rgba(224, 82, 58, 0.07)';
    for (const p of tilePairs(grid)) if (p.r.w > 2 && p.r.h > 2) ctx.fillRect(ox + p.r.x * s, oy + p.r.y * s, p.r.w * s, p.r.h * s);
  }
  const fs = Math.max(11, Math.min(20, Math.min(grid.tiles[0].w, grid.tiles[0].h) * s * 0.05));
  for (const t of grid.tiles) {
    const x = ox + t.x * s, y = oy + t.y * s, w = t.w * s, h = t.h * s;
    const sel = state.selected.has(t.label), em = empty.has(t.label);
    if (em) {
      ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
      ctx.strokeStyle = 'rgba(0,0,0,0.12)'; ctx.lineWidth = 2;
      for (let k = -h; k < w; k += 14) { ctx.beginPath(); ctx.moveTo(x + k, y); ctx.lineTo(x + k + h, y + h); ctx.stroke(); }
      ctx.restore();
    }
    if (sel) { ctx.fillStyle = 'rgba(87,179,124,0.22)'; ctx.fillRect(x, y, w, h); }
    ctx.strokeStyle = sel ? '#2e8b57' : 'rgba(192,57,43,0.7)'; ctx.lineWidth = sel ? 3 : 1.25;
    ctx.setLineDash(sel ? [] : [8, 5]); ctx.strokeRect(x + 1, y + 1, w - 2, h - 2); ctx.setLineDash([]);
    ctx.font = `bold ${fs}px system-ui, sans-serif`;
    const label = em ? `${t.label} vacía` : t.label;
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = sel ? '#2e8b57' : em ? '#8a8073' : '#c0392b';
    ctx.globalAlpha = 0.85; ctx.fillRect(x + 3, y + 3, tw + fs * 0.5, fs * 1.3); ctx.globalAlpha = 1;
    ctx.fillStyle = '#fff'; ctx.textBaseline = 'middle';
    ctx.fillText(label, x + 3 + fs * 0.25, y + 3 + fs * 0.67);
  }
  let markList = [];
  const canMove = d.tiling.marks && grid.overlap && grid.tiles.length > 1;
  $('#markEditRow').hidden = !canMove;
  if (!canMove) state.markEdit = false;
  if (canMove) {
    markList = overlapMarks(d, grid);
    if (state.markEdit) {
      ctx.fillStyle = 'rgba(31,111,178,0.12)';
      for (const m of markList) ctx.fillRect(ox + m.band.x * s, oy + m.band.y * s, m.band.w * s, m.band.h * s);
    }
    ctx.lineWidth = state.markEdit ? 2.5 : 2;
    const r = Math.max(14 * s, (state.markEdit ? 11 : 6) / Math.min(1, sheetsViewer.s || 1));
    for (const m of markList) {
      ctx.strokeStyle = m.manual ? '#7b3fb5' : '#1f6fb2';
      const x = ox + m.x * s, y = oy + m.y * s;
      if (state.markEdit) { ctx.fillStyle = 'rgba(255,255,255,0.85)'; ctx.beginPath(); ctx.arc(x, y, r * 1.3, 0, Math.PI * 2); ctx.fill(); }
      ctx.beginPath(); ctx.moveTo(x - r, y); ctx.lineTo(x + r, y); ctx.moveTo(x, y - r); ctx.lineTo(x, y + r); ctx.stroke();
      ctx.beginPath(); ctx.arc(x, y, r * 0.57, 0, Math.PI * 2); ctx.stroke();
    }
  }
  sheetLayout = { grid, s, ox, oy, empty, marks: markList };
  $('#nudgeBox').hidden = grid.kind !== 'grid';
  sheetsViewer.unit = { mmPerPx: 1 / (s * PRINTER.dotsPerMm * settings.calib.x), x0: ox, y0: oy };
  sheetsViewer.set(c, !refit);
  const n = grid.tiles.length, ne = empty.size;
  const used = settings.skipEmpty ? n - ne : n;
  $('#sheetsSummary').innerHTML = `<b>${cm(d.widthMm)} × ${cm(d.heightMm)} cm</b> · ${n === 1 ? '1 hoja' : `${n} hojas${grid.kind === 'grid' ? ` (${grid.nx} × ${grid.ny})` : ', distribución optimizada'}`}${grid.tiles.every((t) => t.land) ? ', giradas' : grid.landscape ? ', algunas giradas' : ''}${ne && settings.skipEmpty ? ` · se imprimen ${used}, ${ne} vacía${ne > 1 ? 's' : ''}` : ''}`;
  const selN = [...state.selected].filter((l) => grid.tiles.some((t) => t.label === l)).length;
  $('#printSel').disabled = selN === 0;
  $('#printSel').textContent = selN ? `Imprimir seleccionadas (${selN})` : 'Imprimir seleccionadas';
  $('#printAll').textContent = `Imprimir todas (${used})`;
}

function tapSheet(px, py) {
  if (!sheetLayout) return;
  const { grid, s, ox, oy } = sheetLayout;
  const x = (px - ox) / s, y = (py - oy) / s;
  // la hoja cuyo centro está más cerca, entre las que contienen el punto
  const hits = grid.tiles.filter((t) => x >= t.x && x < t.x + t.w && y >= t.y && y < t.y + t.h);
  if (!hits.length) return;
  hits.sort((a, b) => Math.hypot(a.x + a.w / 2 - x, a.y + a.h / 2 - y) - Math.hypot(b.x + b.w / 2 - x, b.y + b.h / 2 - y));
  const l = hits[0].label;
  if (state.selected.has(l)) state.selected.delete(l); else state.selected.add(l);
  updateSheets();
}

$$('#joinSeg button').forEach((b) => b.addEventListener('click', () => { state.design.tiling.join = b.dataset.v; state.selected.clear(); syncSheetControls(); updateSheets(true); }));
$$('#layoutSeg button').forEach((b) => b.addEventListener('click', () => { state.design.tiling.layout = b.dataset.v; state.selected.clear(); syncSheetControls(); updateSheets(true); }));
$$('#orientSeg button').forEach((b) => b.addEventListener('click', () => { state.design.tiling.orientation = b.dataset.v; state.selected.clear(); syncSheetControls(); updateSheets(true); }));
$('#ovMm').addEventListener('input', (e) => { state.design.tiling.overlapMm = +e.target.value; e.target.parentElement.querySelector('output').textContent = `${cm(+e.target.value)} cm`; updateSheets(); });
$('#marks').addEventListener('change', (e) => { state.design.tiling.marks = e.target.checked; updateSheets(true); });
$('#labelSw').addEventListener('change', (e) => { state.design.tiling.label = e.target.checked; updateSheets(true); });
$('#markEdit').addEventListener('change', (e) => { state.markEdit = e.target.checked; updateSheets(); if (state.markEdit) toast('Arrastra las marcas azules con el dedo.'); });
$('#markAuto').addEventListener('click', () => { state.design.tiling.markPos = {}; updateSheets(); toast('Marcas colocadas de nuevo de forma automática.'); });
$('#axisV').addEventListener('change', (e) => { state.design.tiling.axisV = e.target.checked; updateSheets(); });
$('#axisH').addEventListener('change', (e) => { state.design.tiling.axisH = e.target.checked; updateSheets(); });
$$('.nudge [data-nx], .nudge [data-ny]').forEach((b) => b.addEventListener('click', () => {
  const t = state.design.tiling;
  if (b.dataset.nx) t.offsetX = (t.offsetX || 0) + +b.dataset.nx;
  if (b.dataset.ny) t.offsetY = (t.offsetY || 0) + +b.dataset.ny;
  // limitar al margen libre
  const g = layoutFor(state.design);
  const lim = (v, slack) => Math.max(-slack / 2 / PRINTER.dotsPerMm, Math.min(slack / 2 / PRINTER.dotsPerMm, v));
  t.offsetX = Math.round(lim(t.offsetX, g.slackX)); t.offsetY = Math.round(lim(t.offsetY, g.slackY));
  if (!g.slackX && b.dataset.nx || !g.slackY && b.dataset.ny) toast('No hay margen libre para mover los cortes en esa dirección.');
  updateSheets();
}));
$('.nudge [data-center]').addEventListener('click', () => { state.design.tiling.offsetX = 0; state.design.tiling.offsetY = 0; updateSheets(); });
$('#density').addEventListener('input', (e) => { state.density = +e.target.value; e.target.parentElement.querySelector('output').textContent = densityLabel(state.density); });

function singleJobs(onlySelected) {
  const d = state.design;
  const grid = layoutFor(d);
  const tiles = grid.tiles.filter((t) => !onlySelected || state.selected.has(t.label));
  const info = { client: state.meta.client, widthMm: d.widthMm, heightMm: d.heightMm, layer: d.adjust.layer };
  return tiles.map((t) => ({ label: t.label, make: () => composeSheet(d, grid, t, info) }));
}

$('#printAll').addEventListener('click', async () => { if (await askSave()) printSheets(singleJobs(false)); });
$('#printSel').addEventListener('click', async () => { if (await askSave()) printSheets(singleJobs(true)); });
$('#exportPdf').addEventListener('click', () => exportPdf(singleJobs(state.selected.size > 0)));
$('#saveDesign').addEventListener('click', () => saveCurrent(true));

// ---------------------------------------------------------------- impresión
async function ensureConnected() {
  if (!A49Printer.supported()) {
    const msg = IS_IOS
      ? '<p>Safari no puede conectar con la impresora. Instala la app gratuita <b>Bluefy</b> desde la App Store y abre esta misma dirección dentro de Bluefy, o usa «Exportar PDF».</p>'
      : '<p>Este navegador no puede conectar con la impresora. Abre TattooPrint con Chrome en Android, o usa «Exportar PDF».</p>';
    await modal({ title: 'Bluetooth no disponible', body: msg, actions: [{ label: 'Vale', kind: 'primary' }] });
    return false;
  }
  if (printer.connected) return true;
  busy('Conectando con la impresora…');
  try { await printer.reconnect(); closeModal(); return true; } catch (e) { /* hay que buscarla */ }
  const ok = await modal({
    title: 'Conectar la impresora',
    body: '<p>Enciende la Orico A49 y pulsa «Buscar». Elige <b>apa49_…</b> en la lista.</p><p class="hint">Si no aparece, prueba en Ajustes con «mostrar todos los dispositivos».</p>',
    actions: [
      { label: 'Cancelar', value: false },
      { label: 'Buscar', kind: 'primary', value: true, onClick: async () => { try { await printer.choose(false); return true; } catch (e) { toast(friendlyBtError(e)); return false; } } },
    ],
  });
  return !!ok && printer.connected;
}

function friendlyBtError(e) {
  const m = String(e && (e.message || e));
  if (/cancel/i.test(m) || e.name === 'NotFoundError') return 'No se eligió ninguna impresora.';
  if (/globally disabled|not available|adapter/i.test(m)) return 'Activa el Bluetooth del móvil.';
  return m;
}

async function printSheets(jobs) {
  if (!jobs.length) { toast('No hay hojas que imprimir.'); return; }
  if (!(await ensureConnected())) return;
  printer.chunk = settings.chunk; printer.delay = settings.delay;
  const body = document.createElement('div');
  body.innerHTML = '<p id="pTxt"></p><div class="progress"><div id="pBar"></div></div><p class="hint" id="pSub"></p>';
  let cancel = false;
  modal({ title: 'Imprimiendo', body, actions: [{ label: 'Parar después de esta hoja', onClick: () => { cancel = true; $('#pSub').textContent = 'Se parará al terminar esta hoja.'; return false; } }] });
  setChip();
  let done = 0, skipped = 0;
  const total = jobs.length;
  for (let k = 0; k < jobs.length && !cancel; k++) {
    const job = jobs[k];
    const setTxt = (t) => { const e = $('#pTxt'); if (e) e.textContent = t; };
    const setBar = (f) => { const e = $('#pBar'); if (e) e.style.width = `${Math.round(f * 100)}%`; };
    setTxt(`Preparando hoja ${job.label} (${k + 1} de ${total})…`); setBar(0);
    await sleep(40);
    const sheet = job.make();
    if (sheet.empty && settings.skipEmpty) { skipped++; continue; }
    if (done > 0 && settings.waitBetween) {
      const go = await modal({ title: `Siguiente: hoja ${job.label}`, body: `<p>Coloca una hoja nueva en la impresora y pulsa «Imprimir».</p><p class="hint">Hoja ${k + 1} de ${total}.</p>`, actions: [{ label: 'Terminar', value: false }, { label: `Imprimir ${job.label}`, kind: 'primary', value: true }] });
      if (!go) break;
      modal({ title: 'Imprimiendo', body, actions: [{ label: 'Parar después de esta hoja', onClick: () => { cancel = true; $('#pSub').textContent = 'Se parará al terminar esta hoja.'; return false; } }] });
    }
    let retry = true;
    while (retry) {
      retry = false;
      try {
        setTxt(`Imprimiendo hoja ${job.label} (${k + 1} de ${total})`);
        const steps = buildJob(sheet, { density: state.density, paper: settings.paper, compress: settings.compress });
        await printer.runJob(steps, (f) => setBar(f));
        setBar(1); done++;
      } catch (err) {
        console.error(err);
        const r = await modal({ title: `Problema con la hoja ${job.label}`, body: `<p>${esc(err.message || err)}</p>`, actions: [{ label: 'Cancelar', value: 'cancel' }, { label: 'Saltar', value: 'skip' }, { label: 'Reintentar', kind: 'primary', value: 'retry' }] });
        if (r === 'retry') {
          if (!printer.connected) { try { await printer.reconnect(); } catch (e) { if (!(await ensureConnected())) { cancel = true; break; } } }
          modal({ title: 'Imprimiendo', body, actions: [] });
          retry = true;
        } else if (r === 'cancel') cancel = true;
      }
    }
  }
  closeModal(); setChip();
  toast(`${done} hoja${done === 1 ? '' : 's'} impresa${done === 1 ? '' : 's'}${skipped ? ` · ${skipped} vacía${skipped > 1 ? 's' : ''} sin imprimir` : ''}.`, 4000);
  if (done && state.recordId) {
    const rec = await db.get(state.recordId);
    if (rec) { rec.lastPrintedAt = Date.now(); await db.put(rec); }
  }
}

async function exportPdf(jobs) {
  if (!jobs.length) return;
  busy('Preparando PDF…');
  await sleep(40);
  const sheets = [];
  for (const j of jobs) { const s = j.make(); if (!(s.empty && settings.skipEmpty)) sheets.push(s); await sleep(0); }
  const blob = sheetsToPdf(sheets);
  closeModal();
  const name = `TattooPrint-${safeName(state.meta.client || state.meta.name)}-${new Date().toISOString().slice(0, 10)}.pdf`;
  const file = new File([blob], name, { type: 'application/pdf' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    const how = await modal({ title: 'PDF listo', body: `<p>${sheets.length} hoja${sheets.length === 1 ? '' : 's'} tamaño carta, a tamaño real.</p>`, actions: [{ label: 'Descargar', value: 'dl' }, { label: 'Compartir', kind: 'primary', value: 'share' }], dismissable: true });
    if (how === 'share') { try { await navigator.share({ files: [file], title: name }); } catch (e) {} return; }
    if (how !== 'dl') return;
  }
  download(blob, name);
}

// ---------------------------------------------------------------- guardar
const ZONES = ['Antebrazo', 'Brazo', 'Hombro', 'Espalda', 'Pecho', 'Costado', 'Abdomen', 'Muslo', 'Gemelo', 'Pierna', 'Mano', 'Pie', 'Cuello', 'Nuca', 'Muñeca', 'Tobillo'];

async function askMeta(title, confirmLabel) {
  const recs = await db.all();
  const clients = [...new Set(recs.map((r) => r.client).filter(Boolean))].sort();
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <label class="field">Cliente<input id="mClient" list="dlClients" value="${esc(state.meta.client)}" placeholder="Nombre del cliente"></label>
    <label class="field">Zona del cuerpo<input id="mZone" list="dlZones" value="${esc(state.meta.zone)}" placeholder="Por ejemplo, antebrazo"></label>
    <label class="field">Nombre del diseño<input id="mName" value="${esc(state.meta.name)}" placeholder="Opcional"></label>
    <datalist id="dlClients">${clients.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
    <datalist id="dlZones">${ZONES.map((z) => `<option value="${z}">`).join('')}</datalist>`;
  const v = await modal({
    title, body: wrap, actions: [{ label: 'Ahora no', value: 'skip' }, { label: confirmLabel, kind: 'primary', value: 'save', onClick: () => { state.meta = { client: $('#mClient').value.trim(), zone: $('#mZone').value.trim(), name: $('#mName').value.trim() }; } }],
  });
  return v;
}

async function askSave() {
  if (state.recordId) { await saveCurrent(false); return true; }
  const v = await askMeta('Guardar en el historial', 'Guardar e imprimir');
  if (v === 'save') await saveCurrent(false, true);
  return v === 'save' || v === 'skip';
}

function designSettings(d) {
  return { rotation: d.rotation, mirrorH: d.mirrorH, mirrorV: d.mirrorV, widthMm: d.widthMm, heightMm: d.heightMm, lockRatio: d.lockRatio, adjust: { ...d.adjust }, tiling: { ...d.tiling }, name: d.name, caption: d.caption || '', captionAuto: !!d.captionAuto, zones: structuredClone(d.zones || []) };
}
async function sourceBlobOf(d) {
  if (!d._blob) d._blob = await canvasToBlob(d.source, 'image/png');
  return d._blob;
}

async function saveCurrent(interactive, metaDone = false) {
  if (interactive && !metaDone) {
    const v = await askMeta('Guardar diseño', 'Guardar');
    if (v !== 'save') return;
  }
  const now = Date.now();
  const rec = (state.recordId && (await db.get(state.recordId))) || { id: cryptoId(), createdAt: now };
  Object.assign(rec, { client: state.meta.client, zone: state.meta.zone, name: state.meta.name, updatedAt: now, density: state.density });
  if (state.mode === 'single') {
    const d = state.design;
    rec.type = 'single';
    rec.single = { settings: designSettings(d), sourceBlob: await sourceBlobOf(d) };
    rec.thumb = await thumbOf(getPreview(d).canvas);
    rec.summary = `${cm(d.widthMm)} × ${cm(d.heightMm)} cm`;
  } else {
    rec.type = 'multi';
    const items = [];
    for (const d of state.multi.items) items.push({ settings: designSettings(d), sourceBlob: await sourceBlobOf(d) });
    rec.multi = { items };
    const pages = packDesigns(state.multi.items, settings.calib).pages;
    rec.thumb = pages.length ? await thumbOf(renderPackedPreview(pages[0], 0.12)) : '';
    rec.summary = `${state.multi.items.length} diseños en ${pages.length} hoja${pages.length === 1 ? '' : 's'}`;
  }
  await db.put(rec);
  state.recordId = rec.id;
  if (interactive) toast('Guardado.');
}

// ---------------------------------------------------------------- inicio / historial
async function renderHome() {
  const list = $('#historyList');
  const q = $('#search').value.trim().toLowerCase();
  let recs = [];
  try { recs = await db.all(); } catch (e) { console.error(e); }
  recs.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const f = recs.filter((r) => !q || [r.client, r.zone, r.name].some((x) => (x || '').toLowerCase().includes(q)));
  $('#historyEmpty').hidden = recs.length > 0;
  const groups = new Map();
  for (const r of f) { const k = r.client || 'Sin cliente'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  list.innerHTML = '';
  for (const [client, items] of groups) {
    const g = document.createElement('div'); g.className = 'client-group';
    g.innerHTML = `<h4>${esc(client)}</h4>`;
    for (const r of items) {
      const el = document.createElement('div'); el.className = 'item';
      const date = new Date(r.lastPrintedAt || r.updatedAt).toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
      el.innerHTML = `<img alt="" src="${r.thumb || ''}"><div><div class="t">${esc(r.name || (r.type === 'multi' ? 'Hoja con varios diseños' : 'Diseño'))}</div><div class="s">${esc([r.zone, r.summary].filter(Boolean).join(' · '))}</div><div class="s">${r.lastPrintedAt ? 'Impreso ' : 'Guardado '}${date}</div></div>
        <div class="acts"><button type="button" data-a="open">Abrir</button><button type="button" data-a="print">Imprimir</button><button type="button" data-a="del" class="del">Borrar</button></div>`;
      el.querySelector('[data-a=open]').onclick = () => openRecord(r.id, false);
      el.querySelector('[data-a=print]').onclick = () => openRecord(r.id, true);
      el.querySelector('[data-a=del]').onclick = async () => {
        const ok = await modal({ title: 'Borrar diseño', body: `<p>Se borrará «${esc(r.name || 'Diseño')}» de ${esc(r.client || 'sin cliente')}. No se puede deshacer.</p>`, actions: [{ label: 'Cancelar', value: false }, { label: 'Borrar', kind: 'primary', value: true }] });
        if (ok) { await db.del(r.id); if (state.recordId === r.id) state.recordId = null; renderHome(); }
      };
      g.append(el);
    }
    list.append(g);
  }
}
$('#search').addEventListener('input', () => renderHome());

async function designFromSaved(item) {
  const src = await sourceFromBlob(item.sourceBlob);
  const d = newDesign(src, {});
  Object.assign(d, structuredClone(item.settings));
  d.adjust = { ...DEFAULT_ADJUST, ...d.adjust };
  d._blob = item.sourceBlob;
  return d;
}

async function openRecord(id, toPrint) {
  busy('Abriendo…');
  try {
    const r = await db.get(id);
    state.recordId = r.id; state.meta = { client: r.client || '', zone: r.zone || '', name: r.name || '' };
    state.density = r.density ?? settings.density; state.selected.clear(); state.editingMultiItem = null;
    if (r.type === 'multi') {
      state.mode = 'multi'; state.multi = { items: [], page: 0 };
      for (const it of r.multi.items) state.multi.items.push(await designFromSaved(it));
      closeModal(); show('multi');
    } else {
      state.mode = 'single'; state.design = await designFromSaved(r.single);
      closeModal(); show(toPrint ? 'sheets' : 'editor');
    }
  } catch (e) {
    console.error(e); closeModal(); toast('No se pudo abrir el diseño.');
  }
}

// ---------------------------------------------------------------- varios en una hoja
const multiViewer = new Viewer($('#multiViewer'));

$('#btnNewMulti').addEventListener('click', () => {
  state.mode = 'multi'; state.multi = { items: [], page: 0 }; state.recordId = null;
  state.meta = { client: '', zone: '', name: '' }; state.density = settings.density; state.editingMultiItem = null;
  show('multi');
});

$('#fileMulti').addEventListener('change', async (e) => {
  const files = [...e.target.files]; e.target.value = '';
  for (const file of files) {
    busy('Añadiendo diseño…', file.name);
    try {
      const src = await loadSource(file);
      if (!src) continue;
      let w = 60, h;
      if (src.naturalMm) {
        const k = Math.min(1, 80 / src.naturalMm.w, 120 / src.naturalMm.h);
        w = Math.round(src.naturalMm.w * k); h = Math.round(src.naturalMm.h * k);
      }
      const d = newDesign(src.canvas, h ? { widthMm: w, heightMm: h } : { widthMm: w });
      d.name = src.name;
      state.multi.items.push(d);
    } catch (err) { console.error(err); toast(`No se pudo abrir ${file.name}`); }
  }
  closeModal();
  renderMulti(true);
});

function renderPackedPreview(page, scale) {
  const W = Math.round(PRINTER.widthDots * scale), H = Math.round(PRINTER.sheetHeightDots * scale);
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
  for (const p of page.placements) {
    const pv = getPreview(p.d, 700).canvas;
    ctx.save();
    ctx.translate(p.x * scale, p.y * scale);
    if (p.rot) { ctx.translate(p.w * scale, 0); ctx.rotate(Math.PI / 2); }
    ctx.drawImage(pv, 0, 0, p.dots.w * scale, p.dots.h * scale);
    ctx.restore();
    ctx.strokeStyle = 'rgba(192,57,43,0.5)'; ctx.setLineDash([6, 4]);
    ctx.strokeRect(p.x * scale + 0.5, p.y * scale + 0.5, p.w * scale - 1, p.h * scale - 1); ctx.setLineDash([]);
    if (p.cap && p.d.caption) {
      ctx.fillStyle = '#000'; ctx.font = `bold ${Math.max(9, 22 * scale)}px sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(p.d.caption, (p.x + p.w / 2) * scale, (p.y + p.h + p.cap / 2) * scale);
      ctx.textAlign = 'start';
    }
  }
  return c;
}

function renderMulti(refit = false) {
  const items = state.multi.items;
  const list = $('#multiList'); list.innerHTML = '';
  items.forEach((d, idx) => {
    const el = document.createElement('div'); el.className = 'mitem';
    const img = document.createElement('img'); img.alt = '';
    thumbOf(getPreview(d, 700).canvas, 120).then((u) => (img.src = u));
    const mid = document.createElement('div');
    mid.innerHTML = `<div class="s" style="font-size:13px;color:var(--muted);margin-bottom:4px">${esc(d.name || `Diseño ${idx + 1}`)} · alto ${cm(d.heightMm)} cm</div><span class="unit-input"><input type="number" inputmode="decimal" step="0.1" min="0.5" value="${(d.widthMm / 10).toFixed(1)}" aria-label="Ancho en cm"><em>cm</em></span>`;
    const inp = mid.querySelector('input');
    inp.addEventListener('change', () => {
      const v = parseFloat(inp.value.replace(',', '.'));
      if (v > 0) {
        d.widthMm = v * 10; if (d.lockRatio) d.heightMm = Math.round(d.widthMm * designAspect(d) * 10) / 10;
        if (d.captionAuto) d.caption = `${cm(d.widthMm)} cm`;
        renderMulti();
      }
    });
    const acts = document.createElement('div'); acts.className = 'acts';
    acts.innerHTML = '<button type="button" data-a="edit">Editar</button><button type="button" data-a="dup" title="Duplicar">⧉</button><button type="button" data-a="mir" title="Añadir copia en espejo">⇋</button><button type="button" data-a="del" title="Quitar">✕</button>';
    acts.querySelector('[data-a=mir]').onclick = () => { const c = cloneDesign(d); c.mirrorH = !d.mirrorH; items.splice(idx + 1, 0, c); renderMulti(); };
    acts.querySelector('[data-a=edit]').onclick = () => openMultiItemEditor(d);
    acts.querySelector('[data-a=dup]').onclick = () => {
      const c = newDesign(d.source, {}); Object.assign(c, structuredClone(designSettings(d))); c._blob = d._blob;
      items.splice(idx + 1, 0, c); renderMulti();
    };
    acts.querySelector('[data-a=del]').onclick = () => { items.splice(idx, 1); renderMulti(); };
    el.append(img, mid, acts);
    list.append(el);
  });
  const { pages, tooBig } = packDesigns(items, settings.calib);
  if (tooBig.length) toast(`${tooBig.length} diseño(s) no caben en una hoja; usa «Nuevo diseño» para dividirlos.`, 4000);
  state.multi.page = Math.min(state.multi.page, Math.max(0, pages.length - 1));
  $('#multiPager').hidden = pages.length <= 1;
  $('#mPage').textContent = `Hoja ${state.multi.page + 1} de ${pages.length}`;
  const page = pages[state.multi.page] || { placements: [] };
  multiViewer.unit = { mmPerPx: 1 / (0.4 * PRINTER.dotsPerMm * settings.calib.x), x0: 0, y0: 0 };
  multiViewer.set(renderPackedPreview(page, 0.4), !refit);
  $('#multiBadge').textContent = items.length ? `${items.length} diseño${items.length === 1 ? '' : 's'} · ${pages.length} hoja${pages.length === 1 ? '' : 's'}${tooBig.length ? ` · ${tooBig.length} no cabe${tooBig.length > 1 ? 'n' : ''}` : ''}` : 'Añade diseños abajo';
  $('#mPrint').textContent = pages.length > 1 ? `Imprimir ${pages.length} hojas` : 'Imprimir';
  setSlider('#mDensity', state.density, densityLabel);
  state.multi.pages = pages;
}
$('#mPrev').addEventListener('click', () => { state.multi.page = Math.max(0, state.multi.page - 1); renderMulti(); });
$('#mNext').addEventListener('click', () => { state.multi.page++; renderMulti(); });
$('#mDensity').addEventListener('input', (e) => { state.density = +e.target.value; e.target.parentElement.querySelector('output').textContent = densityLabel(state.density); });

function multiJobs() {
  const pages = packDesigns(state.multi.items, settings.calib).pages;
  return pages.map((p, k) => ({ label: String(k + 1), make: () => composePackedSheet(p) }));
}
$('#mPrint').addEventListener('click', async () => {
  if (!state.multi.items.length) { toast('Añade al menos un diseño.'); return; }
  if (await askSave()) printSheets(multiJobs());
});
$('#mPdf').addEventListener('click', () => { if (state.multi.items.length) exportPdf(multiJobs()); });
$('#mSave').addEventListener('click', () => { if (state.multi.items.length) saveCurrent(true); });

function openMultiItemEditor(d) {
  state.editingMultiItem = d;
  state.view = 'editor';
  $$('.view').forEach((v) => (v.hidden = v.id !== 'view-editor'));
  $$('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.view === 'editor'));
  syncEditorControls(); requestAnimationFrame(() => updateEditorPreview(true));
}


// ---------------------------------------------------------------- varios tamaños, pareja y envolvente
function cloneDesign(d) {
  const c = newDesign(d.source, {});
  Object.assign(c, structuredClone(designSettings(d)));
  c.adjust = { ...DEFAULT_ADJUST, ...c.adjust };
  c._blob = d._blob; c.srcVersion = d.srcVersion || 0;
  return c;
}

function goMulti(items) {
  if (state.mode === 'multi' && state.editingMultiItem) {
    const i = state.multi.items.indexOf(state.editingMultiItem);
    state.multi.items.splice(i < 0 ? state.multi.items.length : i, i < 0 ? 0 : 1, ...items);
  } else {
    state.mode = 'multi'; state.multi = { items, page: 0 }; state.recordId = null;
  }
  state.editingMultiItem = null;
  show('multi');
}

const numFmt = (v) => (Math.round(v * 10) / 10).toString().replace('.', ',');

$('#sizesBtn').addEventListener('click', async () => {
  const d = editingDesign(); if (!d) return;
  const w = d.widthMm / 10;
  const def = [w - 2, w, w + 2].filter((v) => v >= 1).map(numFmt).join('; ');
  const wrap = document.createElement('div');
  wrap.innerHTML = `<p class="hint">El mismo diseño a varios anchos en una sola hoja, para que el cliente elija en la piel.</p>
    <label class="field">Anchos en cm, separados por punto y coma<input id="szList" value="${def}" inputmode="text"></label>
    <label class="switch"><input id="szCap" type="checkbox" checked><span></span>Escribir la medida debajo de cada uno</label>`;
  const ok = await modal({ title: 'Varios tamaños en una hoja', body: wrap, actions: [{ label: 'Cancelar', value: false }, { label: 'Crear hoja', kind: 'primary', value: true }] });
  if (!ok) return;
  const list = $('#szList').value.split(/[;\s]+/).map((x) => parseFloat(x.replace(',', '.'))).filter((v) => v >= 0.5 && v <= 30);
  if (!list.length) { toast('Escribe al menos una medida, por ejemplo 8; 10; 12'); return; }
  const cap = $('#szCap').checked;
  const items = list.map((v) => {
    const c = cloneDesign(d);
    c.widthMm = v * 10; c.heightMm = Math.round(c.widthMm * designAspect(c) * 10) / 10; c.lockRatio = true;
    c.caption = cap ? `${numFmt(v)} cm` : ''; c.captionAuto = cap;
    return c;
  });
  goMulti(items);
  toast(`${items.length} tamaños en la hoja.`);
});

$('#pairBtn').addEventListener('click', () => {
  const d = editingDesign(); if (!d) return;
  const a = cloneDesign(d), b = cloneDesign(d);
  b.mirrorH = !d.mirrorH;
  goMulti([a, b]);
  toast('Pareja en espejo lista.');
});

$('#wrapBtn').addEventListener('click', async () => {
  const d = editingDesign(); if (!d) return;
  if (d._undoWrap) {
    Object.assign(d, d._undoWrap); d._undoWrap = null; d.srcVersion = (d.srcVersion || 0) + 1;
    syncEditorControls(); updateEditorPreview(true); toast('Envolvente deshecha.'); return;
  }
  const wrap = document.createElement('div');
  wrap.innerHTML = `<p class="hint">Para brazaletes y bandas que dan la vuelta entera. Mide el contorno con una cinta en el borde de arriba y en el de abajo del tatuaje. Si son distintos (antebrazo, gemelo), la plantilla se curva para que asiente sin arrugas.</p>
    <div class="size-row">
      <label>Contorno arriba<span class="unit-input"><input id="wrTop" type="number" inputmode="decimal" step="0.1"><em>cm</em></span></label>
      <label>Contorno abajo<span class="unit-input"><input id="wrBot" type="number" inputmode="decimal" step="0.1"><em>cm</em></span></label>
    </div>
    <div class="size-row" style="margin-top:10px">
      <label>Alto del diseño<span class="unit-input"><input id="wrH" type="number" inputmode="decimal" step="0.1" value="${(d.heightMm / 10).toFixed(1)}"><em>cm</em></span></label>
      <label>Hueco al cerrar<span class="unit-input"><input id="wrGap" type="number" inputmode="decimal" step="1" value="5"><em>mm</em></span></label>
    </div>
    <p class="hint">El ancho del diseño se ajusta a la vuelta completa menos el hueco.</p>`;
  const ok = await modal({ title: 'Plantilla envolvente', body: wrap, actions: [{ label: 'Cancelar', value: false }, { label: 'Aplicar', kind: 'primary', value: true, onClick: () => {
    const t = parseFloat($('#wrTop').value.replace(',', '.')), b = parseFloat(($('#wrBot').value || $('#wrTop').value).replace(',', '.'));
    const h = parseFloat($('#wrH').value.replace(',', '.'));
    if (!(t > 3 && b > 3 && h > 0.5)) { toast('Rellena los contornos y el alto.'); return false; }
    wrap._v = { topMm: t * 10, bottomMm: b * 10, heightMm: h * 10, gapMm: Math.max(0, parseFloat($('#wrGap').value) || 0) };
  } }] });
  if (!ok || !wrap._v) return;
  busy('Ajustando la plantilla…'); await sleep(30);
  try {
    const r = wrapWarp(d, settings.calib, wrap._v);
    d._undoWrap = { source: d.source, rotation: d.rotation, mirrorH: d.mirrorH, mirrorV: d.mirrorV, widthMm: d.widthMm, heightMm: d.heightMm, lockRatio: d.lockRatio, _blob: d._blob, _undoTrim: d._undoTrim };
    d.source = r.canvas; d.rotation = 0; d.mirrorH = false; d.mirrorV = false; d.zones = []; state.adjZone = null;
    d.widthMm = r.widthMm; d.heightMm = r.heightMm; d.lockRatio = true;
    d._blob = null; d._undoTrim = null; d.srcVersion = (d.srcVersion || 0) + 1;
    closeModal(); syncEditorControls(); updateEditorPreview(true);
    toast(`Plantilla envolvente: ${cm(d.widthMm)} × ${cm(d.heightMm)} cm.`, 3500);
  } catch (e) { console.error(e); closeModal(); toast('No se pudo ajustar la plantilla.'); }
});

// ---------------------------------------------------------------- prueba sobre la piel
const skin = { photo: null, pxPerMm: null, freeMmPx: 1, x: 0, y: 0, rot: 0, mul: 1, mirror: false, alpha: 0.8, refMode: false, refPts: [], pointers: new Map(), stencilKey: '', stencil: null, view: { s: 1, ox: 0, oy: 0 } };

function skinDesign() { return editingDesign(); }

function skinStencil(d) {
  const pv = getPreview(d, 1400);
  const key = previewKey(d, 1400);
  if (skin.stencilKey === key && skin.stencil) return skin.stencil;
  const c = document.createElement('canvas'); c.width = pv.canvas.width; c.height = pv.canvas.height;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(c.width, c.height);
  for (let i = 0; i < pv.bits.length; i++) if (pv.bits[i]) { const o = i * 4; img.data[o] = 58; img.data[o + 1] = 36; img.data[o + 2] = 138; img.data[o + 3] = 255; }
  ctx.putImageData(img, 0, 0);
  skin.stencil = c; skin.stencilKey = key;
  return c;
}

function skinOpen() {
  $('#skinEmpty').hidden = !!skin.photo;
  setSlider('#skinAlpha', Math.round(skin.alpha * 100), (v) => `${v}%`);
  $('#skinMirror').classList.toggle('on', skin.mirror);
  skinResize(); skinDraw();
}

function skinResize() {
  const st = $('#skinStage'), c = $('#skinCanvas');
  const dpr = window.devicePixelRatio || 1;
  c.width = Math.max(1, Math.round(st.clientWidth * dpr)); c.height = Math.max(1, Math.round(st.clientHeight * dpr));
  if (skin.photo) {
    const s = Math.min(c.width / skin.photo.width, c.height / skin.photo.height);
    skin.view = { s, ox: (c.width - skin.photo.width * s) / 2, oy: (c.height - skin.photo.height * s) / 2 };
  }
}

function skinSizePx(d) {
  const mmPx = skin.pxPerMm || skin.freeMmPx;
  return { w: d.widthMm * skin.mul * mmPx, h: d.heightMm * skin.mul * mmPx };
}

function skinDraw() {
  const c = $('#skinCanvas'), ctx = c.getContext('2d');
  ctx.fillStyle = '#0c0a08'; ctx.fillRect(0, 0, c.width, c.height);
  const d = skinDesign();
  if (!skin.photo || !d) { $('#skinBadge').textContent = ''; return; }
  const { s, ox, oy } = skin.view;
  ctx.drawImage(skin.photo, ox, oy, skin.photo.width * s, skin.photo.height * s);
  drawSkinOverlay(ctx, d, s, ox, oy);
  if (skin.refPts.length) {
    ctx.strokeStyle = '#ffd400'; ctx.fillStyle = '#ffd400'; ctx.lineWidth = 3 * (window.devicePixelRatio || 1);
    const pts = skin.refPts.map((p) => [ox + p.x * s, oy + p.y * s]);
    ctx.beginPath(); pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke();
    for (const [x, y] of pts) { ctx.beginPath(); ctx.arc(x, y, 7 * (window.devicePixelRatio || 1), 0, Math.PI * 2); ctx.fill(); }
  }
  const real = skin.pxPerMm ? `${cm(d.widthMm * skin.mul)} × ${cm(d.heightMm * skin.mul)} cm` : 'sin escala: marca la medida de la regla';
  $('#skinBadge').textContent = skin.refMode ? `Toca los dos extremos de la medida (${skin.refPts.length}/2)` : real;
  $('#skinUse').disabled = !skin.pxPerMm || Math.abs(skin.mul - 1) < 0.005;
  $('#skinSave').disabled = false;
}

function drawSkinOverlay(ctx, d, s, ox, oy) {
  const st = skinStencil(d), sz = skinSizePx(d);
  ctx.save();
  ctx.translate(ox + skin.x * s, oy + skin.y * s);
  ctx.rotate(skin.rot);
  if (skin.mirror) ctx.scale(-1, 1);
  ctx.globalAlpha = skin.alpha;
  ctx.globalCompositeOperation = 'multiply';
  ctx.drawImage(st, -sz.w * s / 2, -sz.h * s / 2, sz.w * s, sz.h * s);
  ctx.restore();
}

async function skinLoad(file) {
  if (!file) return;
  busy('Abriendo foto…');
  try {
    let bmp;
    try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch (e) { bmp = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('No se pudo leer la foto.')); i.src = URL.createObjectURL(file); }); }
    const k = Math.min(1, 2400 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    skin.photo = c; skin.pxPerMm = null; skin.refPts = []; skin.refMode = false; skin.rot = 0; skin.mul = 1;
    skin.x = c.width / 2; skin.y = c.height / 2;
    const d = skinDesign();
    skin.freeMmPx = (c.width * 0.45) / Math.max(1, d.widthMm);
    closeModal(); skinOpen();
    toast('Marca la medida de la regla para verlo a tamaño real.', 3500);
  } catch (e) { closeModal(); toast(e.message || 'No se pudo abrir la foto.'); }
}
$('#skinCam').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; skinLoad(f); });
$('#skinFile').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; skinLoad(f); });
$('#skinBtn').addEventListener('click', () => show('skin'));
$('#skinBack').addEventListener('click', () => {
  if (state.editingMultiItem) openMultiItemEditor(state.editingMultiItem); else show('editor');
});
$('#skinRef').addEventListener('click', () => {
  if (!skin.photo) { toast('Primero haz o elige una foto.'); return; }
  skin.refMode = true; skin.refPts = []; skinDraw();
  toast('Toca un extremo de la medida en la regla y después el otro.', 3500);
});
$('#skinRotL').addEventListener('click', () => { skin.rot -= Math.PI / 12; skinDraw(); });
$('#skinRotR').addEventListener('click', () => { skin.rot += Math.PI / 12; skinDraw(); });
$('#skinSmaller').addEventListener('click', () => { skin.mul /= 1.05; skinDraw(); });
$('#skinBigger').addEventListener('click', () => { skin.mul *= 1.05; skinDraw(); });
$('#skinMirror').addEventListener('click', () => { skin.mirror = !skin.mirror; $('#skinMirror').classList.toggle('on', skin.mirror); skinDraw(); });
$('#skinAlpha').addEventListener('input', (e) => { skin.alpha = +e.target.value / 100; e.target.parentElement.querySelector('output').textContent = `${e.target.value}%`; skinDraw(); });
$('#skinUse').addEventListener('click', () => {
  const d = skinDesign(); if (!d || !skin.pxPerMm) return;
  d.widthMm = Math.round(d.widthMm * skin.mul * 10) / 10; d.heightMm = Math.round(d.heightMm * skin.mul * 10) / 10;
  skin.mul = 1;
  if (d.captionAuto) d.caption = `${cm(d.widthMm)} cm`;
  skinDraw(); toast(`Tamaño cambiado a ${cm(d.widthMm)} × ${cm(d.heightMm)} cm.`);
});
$('#skinSave').addEventListener('click', async () => {
  const d = skinDesign(); if (!skin.photo || !d) return;
  const c = document.createElement('canvas'); c.width = skin.photo.width; c.height = skin.photo.height;
  const ctx = c.getContext('2d'); ctx.drawImage(skin.photo, 0, 0);
  drawSkinOverlay(ctx, d, 1, 0, 0);
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
  const name = `TattooPrint-prueba-${safeName(state.meta.client || d.name)}.jpg`;
  const file = new File([blob], name, { type: 'image/jpeg' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  download(blob, name);
});

(() => {
  const st = $('#skinStage');
  const loc = (e) => { const r = st.getBoundingClientRect(), dpr = window.devicePixelRatio || 1; return { x: (e.clientX - r.left) * dpr, y: (e.clientY - r.top) * dpr }; };
  const toPhoto = (p) => ({ x: (p.x - skin.view.ox) / skin.view.s, y: (p.y - skin.view.oy) / skin.view.s });
  st.addEventListener('pointerdown', async (e) => {
    if (!skin.photo) return;
    st.setPointerCapture(e.pointerId);
    const p = loc(e);
    if (skin.refMode) {
      skin.refPts.push(toPhoto(p)); skinDraw();
      if (skin.refPts.length === 2) {
        const [a, b] = skin.refPts;
        const dist = Math.hypot(b.x - a.x, b.y - a.y);
        const wrap = document.createElement('div');
        wrap.innerHTML = '<label class="field">¿Cuántos centímetros hay entre los dos puntos?<span class="unit-input"><input id="refCm" type="number" inputmode="decimal" step="0.1" value="5"><em>cm</em></span></label>';
        const ok = await modal({ title: 'Medida de referencia', body: wrap, actions: [{ label: 'Cancelar', value: false }, { label: 'Aceptar', kind: 'primary', value: true, onClick: () => { wrap._v = parseFloat($('#refCm').value.replace(',', '.')); if (!(wrap._v > 0)) return false; } }] });
        skin.refMode = false;
        if (ok && dist > 4) { skin.pxPerMm = dist / (wrap._v * 10); skin.mul = 1; toast('Escala lista: el diseño se ve a su tamaño real.'); }
        else skin.refPts = [];
        skinDraw();
      }
      return;
    }
    skin.pointers.set(e.pointerId, p);
  });
  st.addEventListener('pointermove', (e) => {
    if (!skin.pointers.has(e.pointerId)) return;
    const p = loc(e), prev = skin.pointers.get(e.pointerId);
    if (skin.pointers.size === 1) {
      skin.x += (p.x - prev.x) / skin.view.s; skin.y += (p.y - prev.y) / skin.view.s;
    } else if (skin.pointers.size === 2) {
      const other = [...skin.pointers.entries()].find(([id]) => id !== e.pointerId)[1];
      const d0 = Math.hypot(prev.x - other.x, prev.y - other.y), d1 = Math.hypot(p.x - other.x, p.y - other.y);
      const a0 = Math.atan2(prev.y - other.y, prev.x - other.x), a1 = Math.atan2(p.y - other.y, p.x - other.x);
      if (d0 > 0) skin.mul *= d1 / d0;
      skin.rot += a1 - a0;
      skin.x += (p.x - prev.x) / 2 / skin.view.s; skin.y += (p.y - prev.y) / 2 / skin.view.s;
    }
    skin.pointers.set(e.pointerId, p);
    if (!skin._raf) skin._raf = requestAnimationFrame(() => { skin._raf = 0; skinDraw(); });
  });
  const end = (e) => { skin.pointers.delete(e.pointerId); };
  st.addEventListener('pointerup', end); st.addEventListener('pointercancel', end);
})();

// ---------------------------------------------------------------- ajustes
function syncSettings() {
  setSlider('#sDensity', settings.density, densityLabel);
  $('#sPaper').value = settings.paper;
  $('#sWait').checked = settings.waitBetween;
  $('#sSkip').checked = settings.skipEmpty;
  $('#sCompress').checked = settings.compress;
  $('#sChunk').value = settings.chunk;
  $('#sDelay').value = settings.delay;
  $('#cX').value = (200 * settings.calib.x).toFixed(1);
  $('#cY').value = (250 * settings.calib.y).toFixed(1);
  $('#cState').textContent = settings.calib.x === 1 && settings.calib.y === 1 ? 'Sin calibración (tamaño estándar).'
    : `Corrección activa: ancho ×${(1 / settings.calib.x).toFixed(4)}, alto ×${(1 / settings.calib.y).toFixed(4)}.`;
  setChip();
}
$('#sDensity').addEventListener('input', (e) => { settings.density = +e.target.value; state.density = settings.density; e.target.parentElement.querySelector('output').textContent = densityLabel(settings.density); saveSettings(); });
$('#sPaper').addEventListener('change', (e) => { settings.paper = e.target.value; saveSettings(); });
$('#sWait').addEventListener('change', (e) => { settings.waitBetween = e.target.checked; saveSettings(); });
$('#sSkip').addEventListener('change', (e) => { settings.skipEmpty = e.target.checked; saveSettings(); });
$('#sCompress').addEventListener('change', (e) => { settings.compress = e.target.checked; saveSettings(); });
$('#sChunk').addEventListener('change', (e) => { settings.chunk = Math.max(20, Math.min(512, +e.target.value || 180)); saveSettings(); });
$('#sDelay').addEventListener('change', (e) => { settings.delay = Math.max(0, Math.min(100, +e.target.value || 0)); saveSettings(); });
$('#cSave').addEventListener('click', () => {
  const x = parseFloat($('#cX').value.replace(',', '.')), y = parseFloat($('#cY').value.replace(',', '.'));
  if (!(x > 150 && x < 250 && y > 200 && y < 300)) { toast('Las medidas no parecen correctas.'); return; }
  // si la regla de 200 mm mide x, hay que multiplicar por 200/x
  settings.calib = { x: (200 / x) * settings.calib.x, y: (250 / y) * settings.calib.y };
  saveSettings(); syncSettings(); toast('Calibración guardada.');
});
$('#cReset').addEventListener('click', () => { settings.calib = { x: 1, y: 1 }; saveSettings(); syncSettings(); });

$('#btnFind').addEventListener('click', async () => { try { await printer.choose(false); toast('Impresora conectada.'); } catch (e) { toast(friendlyBtError(e)); } setChip(); });
$('#btnFindAll').addEventListener('click', async () => { try { await printer.choose(true); toast('Impresora conectada.'); } catch (e) { toast(friendlyBtError(e)); } setChip(); });
$('#btnDisconnect').addEventListener('click', () => { printer.disconnect(); setChip(); });
$('#btnFeed').addEventListener('click', async () => { if (await ensureConnected()) { try { await printer.feed(96); } catch (e) { toast(String(e.message || e)); } } });
$('#btnDiag').addEventListener('click', async () => {
  const wrap = document.createElement('div');
  wrap.innerHTML = '<p class="hint">Copia este texto y pásaselo a quien te ayuda con la app.</p><textarea readonly style="width:100%;height:45vh;font:12px monospace;background:#0c0a08;color:#f3ede4;border:1px solid #3a332a;border-radius:10px;padding:8px"></textarea>';
  const ta = wrap.querySelector('textarea'); ta.value = printer.diagnostics();
  await modal({ title: 'Diagnóstico', body: wrap, dismissable: true, actions: [
    { label: 'Cerrar' },
    { label: 'Copiar', kind: 'primary', onClick: async () => { try { await navigator.clipboard.writeText(ta.value); toast('Copiado.'); } catch (e) { ta.select(); document.execCommand('copy'); toast('Copiado.'); } return false; } },
  ] });
});
$('#btnTest').addEventListener('click', () => printSheets([{ label: 'prueba', make: () => calibrationSheet() }]));

$('#bExport').addEventListener('click', async () => {
  busy('Preparando copia…');
  try { const b = await exportBackup(); closeModal(); download(b, `TattooPrint-copia-${new Date().toISOString().slice(0, 10)}.json`); }
  catch (e) { closeModal(); toast('No se pudo exportar.'); }
});
$('#bImport').addEventListener('change', async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  busy('Importando copia…');
  try { const n = await importBackup(f); closeModal(); toast(`${n} diseños importados.`); }
  catch (err) { closeModal(); toast(err.message || 'No se pudo importar.'); }
});

// ---------------------------------------------------------------- estado de la impresora
function setChip() {
  const chip = $('#printerChip');
  chip.classList.toggle('on', printer.connected && !printer.busy);
  chip.classList.toggle('busy', printer.busy);
  chip.classList.toggle('off', !printer.connected);
  $('.chip-text', chip).textContent = printer.connected ? (printer.busy ? 'Imprimiendo…' : printer.name || 'Conectada') : 'Sin impresora';
  const st = $('#printerState');
  if (st) st.textContent = printer.connected ? `Conectada a ${printer.name}.` : (A49Printer.supported() ? 'No conectada.' : 'Este navegador no tiene Bluetooth.');
}
printer.addEventListener('change', setChip);
$('#printerChip').addEventListener('click', async () => {
  if (printer.connected) { show('settings'); return; }
  if (await ensureConnected()) toast('Impresora conectada.');
  setChip();
});

// ---------------------------------------------------------------- arranque
$('#appVersion').textContent = `v${VERSION}`;
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
if (!A49Printer.supported()) {
  $('#noBluetooth').hidden = false;
  if (IS_IOS) $('#noBluetooth').innerHTML = 'Safari no puede usar Bluetooth. Para imprimir desde iPhone o iPad, instala la app gratuita <b>Bluefy</b> desde la App Store y abre esta misma dirección dentro de Bluefy. Mientras tanto puedes exportar las hojas en PDF.';
}
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
  let reloaded = false;
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController && !reloaded && !printer.busy && state.view === 'home') { reloaded = true; location.reload(); } });
}
window.addEventListener('resize', () => {
  if (state.view === 'skin') { skinResize(); skinDraw(); }
  if (state.view === 'editor') editorViewer.fit();
  if (state.view === 'sheets') sheetsViewer.fit();
  if (state.view === 'multi') multiViewer.fit();
});
show('home');
setChip();

// para pruebas
window.__tp = { state, settings, printer, computeTiles, designDots, orientedSize, get sheetLayout() { return sheetLayout; }, sheetsViewer, editorViewer };
