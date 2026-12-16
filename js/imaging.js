// Procesado de imagen, división en hojas y composición de cada hoja.
import { PRINTER } from './printer.js';

export const FOOTER_DOTS = 32; // franja inferior de 4 mm con el código de hoja y el mapa
const MM = PRINTER.dotsPerMm;

export const DEFAULT_ADJUST = {
  mode: 'umbral',     // 'umbral' | 'tramado' | 'contorno' | 'gris'
  threshold: 160,
  brightness: 0,
  contrast: 0,
  invert: false,
  edgeSens: 50,
  lineWidth: 2,       // grosor de contorno en puntos de impresión
  layer: 'completa',  // 'completa' | 'lineas' | 'sombras'
  lineThr: 100,       // por debajo de este gris es trazo (capas)
  shade: 215,         // gris más claro que cuenta como sombra
  despeckle: 0,       // quitar puntos sueltos: 0 = no; n × 0,5 mm de diámetro
  thicken: 0,         // engordar líneas, en puntos (0,125 mm cada uno)
};

export function newDesign(source, opts = {}) {
  const aspect = source.height / source.width;
  const widthMm = opts.widthMm || 150;
  return {
    id: opts.id || cryptoId(),
    source,                       // canvas o ImageBitmap
    rotation: 0, mirrorH: false, mirrorV: false,
    widthMm, heightMm: opts.heightMm || Math.round(widthMm * aspect * 10) / 10,
    lockRatio: true,
    adjust: { ...DEFAULT_ADJUST, ...(opts.adjust || {}) },
    tiling: { join: 'solape', overlapMm: 10, orientation: 'auto', marks: true, offsetX: 0, offsetY: 0 },
    client: opts.client || '', zone: opts.zone || '', notes: '',
    name: opts.name || '',
  };
}

export function cryptoId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function orientedSize(d) {
  const sw = d.source.width, sh = d.source.height;
  return (d.rotation % 180 === 0) ? { w: sw, h: sh } : { w: sh, h: sw };
}

/** Relación de aspecto actual (alto / ancho) teniendo en cuenta el giro. */
export function designAspect(d) {
  const o = orientedSize(d);
  return o.h / o.w;
}

/** Tamaño del diseño en puntos de impresión (aplica calibración). */
export function designDots(d, calib = { x: 1, y: 1 }) {
  return {
    w: Math.max(1, Math.round(d.widthMm * MM * calib.x)),
    h: Math.max(1, Math.round(d.heightMm * MM * calib.y)),
  };
}

// En iPhone con iOS 16.0–16.3 existe OffscreenCanvas pero sin dibujo 2D: se comprueba una vez.
const OFFSCREEN_OK = (() => {
  try { return typeof OffscreenCanvas !== 'undefined' && !!new OffscreenCanvas(1, 1).getContext('2d'); } catch (e) { return false; }
})();

export function makeCanvas(w, h) {
  if (OFFSCREEN_OK) return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas'); c.width = w; c.height = h; return c;
}

/**
 * Dibuja la zona [rx, ry, rw, rh] del diseño (en puntos) dentro de un lienzo,
 * a `scale` píxeles por punto.
 */
export function renderRegion(d, dots, rx, ry, rw, rh, scale = 1) {
  const cw = Math.max(1, Math.round(rw * scale)), ch = Math.max(1, Math.round(rh * scale));
  const c = makeCanvas(cw, ch);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cw, ch);
  const o = orientedSize(d);
  ctx.save();
  ctx.scale(scale, scale);
  ctx.translate(-rx, -ry);
  ctx.scale(dots.w / o.w, dots.h / o.h);
  if (d.mirrorH) { ctx.translate(o.w, 0); ctx.scale(-1, 1); }
  if (d.mirrorV) { ctx.translate(0, o.h); ctx.scale(1, -1); }
  const r = ((d.rotation % 360) + 360) % 360;
  if (r === 90) { ctx.translate(o.w, 0); ctx.rotate(Math.PI / 2); }
  else if (r === 180) { ctx.translate(o.w, o.h); ctx.rotate(Math.PI); }
  else if (r === 270) { ctx.translate(0, o.h); ctx.rotate(-Math.PI / 2); }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(d.source, 0, 0);
  ctx.restore();
  return c;
}

/** Convierte un lienzo a valores de gris 0..255 aplicando brillo, contraste e inversión. */
function toGray(canvas, adj) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const n = canvas.width * canvas.height;
  const g = new Float32Array(n);
  const c = 1 + adj.contrast / 100;
  const b = adj.brightness * 1.28;
  const iso = adj.isolate || null; // aislar un color: lo demás queda en blanco
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const a = data[p + 3] / 255;
    let v = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) * a + 255 * (1 - a);
    if (iso && (a < 0.5 || Math.abs(data[p] - iso.r) + Math.abs(data[p + 1] - iso.g) + Math.abs(data[p + 2] - iso.b) > iso.tol * 3)) { g[i] = 255; continue; }
    v = (v - 128) * c + 128 + b;
    if (adj.invert) v = 255 - v;
    g[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  return g;
}

/**
 * Procesa un lienzo a 1 bit (1 = negro). `scale` = píxeles por punto de
 * impresión, para que el grosor de los contornos se vea igual en la vista previa.
 */
export function processCanvas(canvas, adj, scale = 1) {
  const w = canvas.width, h = canvas.height, n = w * h;
  const g = toGray(canvas, adj);
  let bits;
  if (adj.layer === 'lineas') {
    bits = new Uint8Array(n);
    for (let i = 0; i < n; i++) bits[i] = g[i] < adj.lineThr ? 1 : 0;
  } else if (adj.layer === 'sombras') {
    bits = shadeOutline(g, w, h, adj, scale);
  } else {
    bits = processMode(g, w, h, adj, scale);
  }
  return cleanUp(bits, w, h, adj, scale);
}

/** Borde de las zonas grises (entre el umbral de línea y el límite de sombra). */
function shadeOutline(g, w, h, adj, scale) {
  const n = w * h;
  const mask = new Uint8Array(n);
  const lo = Math.min(adj.lineThr, adj.shade - 1);
  for (let i = 0; i < n; i++) mask[i] = g[i] >= lo && g[i] < adj.shade ? 1 : 0;
  // fuera las manchitas de menos de ~2 mm de lado
  removeSmall(mask, w, h, Math.round(Math.pow(2 * 8 * scale, 2)));
  // el borde = la zona menos su interior
  const inv = new Uint8Array(n);
  for (let i = 0; i < n; i++) inv[i] = mask[i] ? 0 : 1;
  // rellena agujeritos dentro de la sombra (puntos de tinta, ruido)
  removeSmall(inv, w, h, Math.round(Math.pow(2 * 8 * scale, 2)));
  for (let i = 0; i < n; i++) mask[i] = inv[i] ? 0 : 1;
  const grown = new Uint8Array(n);
  dilate(inv, grown, w, h, 1);
  const edge = new Uint8Array(n);
  for (let i = 0; i < n; i++) edge[i] = mask[i] && grown[i] ? 1 : 0;
  const r = Math.max(0, Math.round((adj.lineWidth * scale - 1) / 2));
  if (!r) return edge;
  const out = new Uint8Array(n); dilate(edge, out, w, h, r); return out;
}

function cleanUp(bits, w, h, adj, scale) {
  if (adj.despeckle > 0) {
    const d = adj.despeckle * 0.5 * 8 * scale; // diámetro en píxeles
    removeSmall(bits, w, h, Math.max(1, Math.round(Math.PI / 4 * d * d)));
  }
  if (adj.thicken > 0) {
    const r = Math.round(adj.thicken * scale);
    if (r > 0) { const out = new Uint8Array(w * h); dilate(bits, out, w, h, r); return out; }
  }
  return bits;
}

/** Borra las manchas negras de menos de `minArea` píxeles (vecindad de 8). */
export function removeSmall(bits, w, h, minArea) {
  if (minArea <= 1) return bits;
  const n = w * h;
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  const comp = new Int32Array(Math.min(n, minArea));
  for (let start = 0; start < n; start++) {
    if (!bits[start] || seen[start]) continue;
    let sp = 0, count = 0;
    stack[sp++] = start; seen[start] = 1;
    while (sp) {
      const i = stack[--sp];
      if (count < comp.length) comp[count] = i;
      count++;
      const x = i % w, y = (i - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= w) continue;
          const j = yy * w + xx;
          if (bits[j] && !seen[j]) { seen[j] = 1; stack[sp++] = j; }
        }
      }
    }
    if (count < minArea) for (let k = 0; k < count; k++) bits[comp[k]] = 0;
  }
  return bits;
}

function processMode(g, w, h, adj, scale) {
  const n = w * h;
  const bits = new Uint8Array(n);
  if (adj.mode === 'tramado' || adj.mode === 'gris') {
    // Atkinson
    const t = adj.mode === 'gris' ? 128 : adj.threshold;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const old = g[i];
        const nv = old < t ? 0 : 255;
        bits[i] = nv === 0 ? 1 : 0;
        const e = (old - nv) / 8;
        if (x + 1 < w) g[i + 1] += e;
        if (x + 2 < w) g[i + 2] += e;
        if (y + 1 < h) {
          if (x > 0) g[i + w - 1] += e;
          g[i + w] += e;
          if (x + 1 < w) g[i + w + 1] += e;
        }
        if (y + 2 < h) g[i + 2 * w] += e;
      }
    }
  } else if (adj.mode === 'contorno') {
    // suavizado 3x3 + Sobel
    const s = new Float32Array(n);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let sum = 0, cnt = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= w) continue;
          sum += g[yy * w + xx]; cnt++;
        }
      }
      s[y * w + x] = sum / cnt;
    }
    const thr = 320 - adj.edgeSens * 3;
    const edge = new Uint8Array(n);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = -s[i - w - 1] - 2 * s[i - 1] - s[i + w - 1] + s[i - w + 1] + 2 * s[i + 1] + s[i + w + 1];
      const gy = -s[i - w - 1] - 2 * s[i - w] - s[i - w + 1] + s[i + w - 1] + 2 * s[i + w] + s[i + w + 1];
      if (Math.abs(gx) + Math.abs(gy) > thr) edge[i] = 1;
    }
    const r = Math.max(0, Math.round((adj.lineWidth * scale - 1) / 2));
    if (r === 0) bits.set(edge);
    else dilate(edge, bits, w, h, r);
  } else {
    const t = adj.threshold;
    for (let i = 0; i < n; i++) bits[i] = g[i] < t ? 1 : 0;
  }
  return bits;
}

function dilate(src, dst, w, h, r) {
  // horizontal y luego vertical (cuadrado de lado 2r+1)
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let run = -1e9;
    for (let x = 0; x < w; x++) {
      if (src[y * w + x]) run = x;
      if (x - run <= r) tmp[y * w + x] = 1;
    }
    run = 1e9;
    for (let x = w - 1; x >= 0; x--) {
      if (src[y * w + x]) run = x;
      if (run - x <= r) tmp[y * w + x] = 1;
    }
  }
  for (let x = 0; x < w; x++) {
    let run = -1e9;
    for (let y = 0; y < h; y++) {
      if (tmp[y * w + x]) run = y;
      if (y - run <= r) dst[y * w + x] = 1;
    }
    run = 1e9;
    for (let y = h - 1; y >= 0; y--) {
      if (tmp[y * w + x]) run = y;
      if (run - y <= r) dst[y * w + x] = 1;
    }
  }
}

/** Pinta bits (1 = negro) en un lienzo visible. */
export function bitsToCanvas(bits, w, h, canvas) {
  const c = canvas || makeCanvas(w, h);
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(w, h);
  const d = img.data;
  for (let i = 0, p = 0; i < bits.length; i++, p += 4) {
    const v = bits[i] ? 20 : 255;
    d[p] = v; d[p + 1] = v; d[p + 2] = v; d[p + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

/** Vista previa del diseño procesado, como mucho maxPx de lado. */
export function renderPreview(d, calib, maxPx = 1400) {
  const dots = designDots(d, calib);
  const scale = Math.min(1, maxPx / Math.max(dots.w, dots.h));
  const c = renderRegion(d, dots, 0, 0, dots.w, dots.h, scale);
  const bits = processDesign(d, c, { rx: 0, ry: 0, scale, dots });
  return { canvas: bitsToCanvas(bits, c.width, c.height), bits, scale, dots };
}

/** Recorta márgenes blancos de una imagen fuente. Devuelve un lienzo nuevo. */
export function autoTrim(src, limit = 245, pad = 4) {
  const w = src.width, h = src.height;
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
  ctx.drawImage(src, 0, 0);
  const { data } = ctx.getImageData(0, 0, w, h);
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = (y * w + x) * 4;
    const v = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    if (v < limit) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return { canvas: c, box: { x: 0, y: 0, w, h } };
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad);
  x1 = Math.min(w - 1, x1 + pad); y1 = Math.min(h - 1, y1 + pad);
  const tw = x1 - x0 + 1, th = y1 - y0 + 1;
  const out = makeCanvas(tw, th);
  out.getContext('2d').drawImage(c, x0, y0, tw, th, 0, 0, tw, th);
  return { canvas: out, box: { x: x0, y: y0, w: tw, h: th } };
}

// --- División en hojas ------------------------------------------------------

/**
 * Reparte el diseño en hojas. Prueba varias distribuciones y se queda con la que
 * necesita menos hojas con dibujo:
 *  - cuadrícula regular (vertical u horizontal);
 *  - por filas: cada fila con su orientación y solo con las hojas que tocan tinta;
 *  - por columnas: lo mismo, girado.
 * `ink` (opcional) = {bits, w, h, s}: la vista previa procesada, s = píxeles por punto.
 */
export function computeTiles(dots, tiling, ink) {
  const footer = (tiling.label ?? true) ? FOOTER_DOTS : 0;
  const pw = PRINTER.widthDots, ph = PRINTER.sheetHeightDots - footer;
  const o = tiling.join === 'solape' ? Math.round(tiling.overlapMm * MM) : 0;
  const SIZE = { P: { w: pw, h: ph }, L: { w: ph, h: pw } };
  const allowed = tiling.orientation === 'vertical' ? ['P'] : tiling.orientation === 'horizontal' ? ['L'] : ['P', 'L'];
  const inkMap = ink ? makeInkMap(ink, dots) : null;

  const cands = [];
  for (const k of allowed) cands.push(gridLayout(dots, SIZE[k], k === 'L', o, tiling));
  if (inkMap && tiling.layout !== 'grid' && inkMap.bbox) {
    cands.push(stripLayout('rows', dots, SIZE, allowed, o, inkMap));
    cands.push(stripLayout('cols', dots, SIZE, allowed, o, inkMap));
  }
  const score = (c) => (inkMap ? c.tiles.filter((t) => inkMap.has(t.x, t.y, t.w, t.h)).length : c.tiles.length);
  let best = null, bestN = Infinity;
  for (const c of cands) {
    const n = score(c);
    if (n < bestN) { best = c; bestN = n; } // en empate gana la primera (cuadrícula)
  }
  best.tiles.forEach((t, k) => { t.n = k; });
  return { ...best, overlap: o, footer, dots, used: bestN, landscape: best.tiles.some((t) => t.land) };
}

function gridLayout(dots, sz, land, o, tiling) {
  const nx = dots.w <= sz.w ? 1 : Math.ceil((dots.w - o) / (sz.w - o));
  const ny = dots.h <= sz.h ? 1 : Math.ceil((dots.h - o) / (sz.h - o));
  const covW = nx * sz.w - (nx - 1) * o, covH = ny * sz.h - (ny - 1) * o;
  const slackX = covW - dots.w, slackY = covH - dots.h;
  const offX = clamp(Math.round((tiling.offsetX || 0) * MM), -slackX / 2, slackX / 2);
  const offY = clamp(Math.round((tiling.offsetY || 0) * MM), -slackY / 2, slackY / 2);
  const startX = -slackX / 2 + offX, startY = -slackY / 2 + offY;
  const tiles = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    tiles.push({ i, j, label: rowLetter(j) + (i + 1), land, x: Math.round(startX + i * (sz.w - o)), y: Math.round(startY + j * (sz.h - o)), w: sz.w, h: sz.h });
  }
  return { kind: 'grid', nx, ny, tw: sz.w, th: sz.h, tiles, slackX, slackY };
}

/** Mapa de tinta a partir de la vista previa, con consultas en puntos de impresión. */
function makeInkMap(ink, dots) {
  const { bits, w, h, s } = ink;
  // integral para consultas rápidas
  const I = new Int32Array((w + 1) * (h + 1));
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      const v = bits[y * w + x];
      if (v) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      row += v; I[(y + 1) * (w + 1) + x + 1] = I[y * (w + 1) + x + 1] + row;
    }
  }
  const sum = (ax, ay, bx, by) => {
    ax = Math.max(0, Math.min(w, ax)); bx = Math.max(0, Math.min(w, bx));
    ay = Math.max(0, Math.min(h, ay)); by = Math.max(0, Math.min(h, by));
    if (bx <= ax || by <= ay) return 0;
    return I[by * (w + 1) + bx] - I[ay * (w + 1) + bx] - I[by * (w + 1) + ax] + I[ay * (w + 1) + ax];
  };
  const M = 8; // 1 mm de margen alrededor de la tinta
  return {
    bbox: x1 < 0 ? null : { x: Math.max(0, x0 / s - M), y: Math.max(0, y0 / s - M), x2: Math.min(dots.w, (x1 + 1) / s + M), y2: Math.min(dots.h, (y1 + 1) / s + M) },
    has: (x, y, tw, th) => sum(Math.floor(x * s), Math.floor(y * s), Math.ceil((x + tw) * s), Math.ceil((y + th) * s)) > 0,
    /** Tramos con tinta a lo largo de una franja: axis 'x' recorre columnas de la franja horizontal [a, b). */
    runs(axis, a, b) {
      const out = [];
      if (axis === 'x') {
        const ya = Math.floor(a * s), yb = Math.ceil(b * s);
        let start = -1;
        for (let x = 0; x <= w; x++) {
          const on = x < w && sum(x, ya, x + 1, yb) > 0;
          if (on && start < 0) start = x;
          if (!on && start >= 0) { out.push([Math.max(0, start / s - M), Math.min(dots.w, x / s + M)]); start = -1; }
        }
      } else {
        const xa = Math.floor(a * s), xb = Math.ceil(b * s);
        let start = -1;
        for (let y = 0; y <= h; y++) {
          const on = y < h && sum(xa, y, xb, y + 1) > 0;
          if (on && start < 0) start = y;
          if (!on && start >= 0) { out.push([Math.max(0, start / s - M), Math.min(dots.h, y / s + M)]); start = -1; }
        }
      }
      // une tramos que se tocan
      const merged = [];
      for (const r of out) { const last = merged[merged.length - 1]; if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else merged.push([...r]); }
      return merged;
    },
  };
}

/** Cubre tramos 1D con piezas de largo T que se solapan `o` cuando son seguidas. */
function cover1D(runs, T, o) {
  const starts = [];
  let end = -Infinity;
  for (const [a, b] of runs) {
    let pos = a;
    while (end < b) {
      const start = pos > end ? pos : end - o;
      starts.push(start); end = start + T; pos = end;
    }
  }
  // centra cada cadena de piezas seguidas sobre su tinta para repartir el margen
  const chains = [];
  for (const st of starts) {
    const c = chains[chains.length - 1];
    if (c && Math.abs(st - (c.end - o)) < 1) { c.items.push(st); c.end = st + T; } else chains.push({ items: [st], end: st + T });
  }
  const out = [];
  for (const c of chains) {
    const first = c.items[0], last = c.end;
    let ra = Infinity, rb = -Infinity;
    for (const [a, b] of runs) if (b > first && a < last) { ra = Math.min(ra, Math.max(a, first)); rb = Math.max(rb, Math.min(b, last)); }
    let shift = 0;
    if (Number.isFinite(ra)) shift = clamp(((ra + rb) - (first + last)) / 2, rb - last, ra - first);
    for (const st of c.items) out.push(Math.round(st + shift));
  }
  return out;
}

/** Filas (o columnas) seguidas; cada una elige su orientación para usar menos hojas. */
function stripLayout(mode, dots, SIZE, allowed, o, inkMap) {
  const rows = mode === 'rows';
  const bb = inkMap.bbox;
  const from = rows ? bb.y : bb.x, to = rows ? bb.y2 : bb.x2;
  const memo = new Map();
  const solve = (pos) => {
    if (pos >= to - 1) return { n: 0, plan: [] };
    const key = Math.round(pos);
    if (memo.has(key)) return memo.get(key);
    let best = null;
    for (const k of allowed) {
      const sz = SIZE[k];
      const band = rows ? sz.h : sz.w, along = rows ? sz.w : sz.h;
      const runs = inkMap.runs(rows ? 'x' : 'y', pos, pos + band);
      const starts = cover1D(runs, along, o);
      const rest = solve(pos + band - o);
      const n = starts.length + rest.n;
      if (!best || n < best.n) best = { n, plan: [{ k, pos, starts }, ...rest.plan] };
    }
    memo.set(key, best);
    return best;
  };
  const plan = solve(from).plan;
  const tiles = [];
  let r = 0;
  for (const strip of plan) {
    if (!strip.starts.length) continue;
    const sz = SIZE[strip.k];
    strip.starts.forEach((st, c) => {
      const t = rows
        ? { x: st, y: Math.round(strip.pos), w: sz.w, h: sz.h }
        : { x: Math.round(strip.pos), y: st, w: sz.w, h: sz.h };
      tiles.push({ ...t, land: strip.k === 'L', i: rows ? c : r, j: rows ? r : c, label: rows ? rowLetter(r) + (c + 1) : rowLetter(c) + (r + 1) });
    });
    r++;
  }
  if (!rows) tiles.sort((a, b) => a.label.localeCompare(b.label, 'es', { numeric: true }));
  return { kind: mode, tiles, slackX: 0, slackY: 0 };
}

/** Pares de hojas que se pisan o se tocan, con la zona común (en puntos del diseño). */
export function tilePairs(grid) {
  if (grid._pairs) return grid._pairs;
  const D = grid.dots, out = [];
  const T = grid.tiles;
  for (let a = 0; a < T.length; a++) for (let b = a + 1; b < T.length; b++) {
    const A = T[a], B = T[b];
    const x = Math.max(A.x, B.x, 0), y = Math.max(A.y, B.y, 0);
    const x2 = Math.min(A.x + A.w, B.x + B.w, D.w), y2 = Math.min(A.y + A.h, B.y + B.h, D.h);
    if (x2 - x >= -1 && y2 - y >= -1 && (x2 - x > 1 || y2 - y > 1)) out.push({ a: A, b: B, r: { x, y, w: x2 - x, h: y2 - y } });
  }
  return (grid._pairs = out);
}

function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
export function rowLetter(j) {
  let s = ''; j += 1;
  while (j > 0) { const m = (j - 1) % 26; s = String.fromCharCode(65 + m) + s; j = Math.floor((j - 1) / 26); }
  return s;
}

/** Procesa la zona de una hoja a resolución de impresión. */
export function renderTileBits(d, grid, tile) {
  const PAD = (d.adjust.despeckle > 0 || d.adjust.layer === 'sombras') ? 40 : 6;
  const c = renderRegion(d, grid.dots, tile.x - PAD, tile.y - PAD, tile.w + 2 * PAD, tile.h + 2 * PAD, 1);
  const full = processDesign(d, c, { rx: tile.x - PAD, ry: tile.y - PAD, scale: 1, dots: grid.dots });
  const fw = c.width;
  const bits = new Uint8Array(tile.w * tile.h);
  for (let y = 0; y < tile.h; y++) {
    const so = (y + PAD) * fw + PAD;
    bits.set(full.subarray(so, so + tile.w), y * tile.w);
  }
  // fuera del diseño queda en blanco (evita bordes falsos del contorno)
  for (let y = 0; y < tile.h; y++) {
    const gy = tile.y + y;
    for (let x = 0; x < tile.w; x++) {
      const gx = tile.x + x;
      if (gx < 0 || gy < 0 || gx >= grid.dots.w || gy >= grid.dots.h) bits[y * tile.w + x] = 0;
    }
  }
  return bits;
}

export function hasInk(bits) {
  for (let i = 0; i < bits.length; i++) if (bits[i]) return true;
  return false;
}

// Dibujo de marcas sobre un mapa de bits
function setPx(bits, w, h, x, y, v = 1) {
  if (x < 0 || y < 0 || x >= w || y >= h) return;
  bits[y * w + x] = v;
}
function dashV(bits, w, h, x, dash = 10, gap = 10) {
  for (let y = 0; y < h; y++) if ((y % (dash + gap)) < dash) { setPx(bits, w, h, x, y); setPx(bits, w, h, x + 1, y); }
}
function dashH(bits, w, h, y, dash = 10, gap = 10) {
  for (let x = 0; x < w; x++) if ((x % (dash + gap)) < dash) { setPx(bits, w, h, x, y); setPx(bits, w, h, x, y + 1); }
}

const MARK_ARM = 14, MARK_R = 8, MARK_CLEAR = 18;

function drawMark(bits, w, h, cx, cy, halo) {
  if (halo) {
    for (let y = -MARK_CLEAR; y <= MARK_CLEAR; y++) for (let x = -MARK_CLEAR; x <= MARK_CLEAR; x++) {
      if (x * x + y * y <= MARK_CLEAR * MARK_CLEAR) setPx(bits, w, h, cx + x, cy + y, 0);
    }
  }
  for (let k = -MARK_ARM; k <= MARK_ARM; k++) for (let t = -1; t <= 0; t++) {
    setPx(bits, w, h, cx + k, cy + t, 1); setPx(bits, w, h, cx + t, cy + k, 1);
  }
  for (let a = 0; a < 360; a += 2) {
    const x = Math.round(cx + MARK_R * Math.cos(a * Math.PI / 180)), y = Math.round(cy + MARK_R * Math.sin(a * Math.PI / 180));
    setPx(bits, w, h, x, y, 1);
  }
}

/**
 * Busca, en cada franja de solape, dos huecos sin dibujo para las marcas de
 * alineación. Devuelve posiciones en puntos del diseño (las mismas para las dos hojas).
 */
export function overlapMarks(d, grid) {
  if (grid._marks) return grid._marks;
  const o = grid.overlap, D = grid.dots, marks = [];
  if (!o) return (grid._marks = marks);
  const sc = 0.25; // 2 píxeles por mm
  {
    const edges = [];
    for (const p of tilePairs(grid)) {
      const r = p.r;
      if (r.w < 12 || r.h < 12) continue;                // se tocan pero no se pisan
      const long = Math.max(r.w, r.h), short = Math.min(r.w, r.h);
      if (long < short * 2.5 && long < 300) continue;      // esquinas: ya se alinean con las demás
      edges.push({ key: `${p.a.label}|${p.b.label}`, axis: r.h >= r.w ? 'v' : 'h', ...r, two: long >= 240 });
    }
    for (const e of edges) {
      if (e.w <= 0 || e.h <= 0) continue;
      const c = renderRegion(d, D, e.x, e.y, e.w, e.h, sc);
      const ink = processDesign(d, c, { rx: e.x, ry: e.y, scale: sc, dots: D });
      const W = c.width, H = c.height;
      // integral de tinta
      const I = new Int32Array((W + 1) * (H + 1));
      for (let y = 0; y < H; y++) { let row = 0; for (let x = 0; x < W; x++) { row += ink[y * W + x]; I[(y + 1) * (W + 1) + x + 1] = I[y * (W + 1) + x + 1] + row; } }
      const R = Math.ceil(MARK_CLEAR * sc) + 1;
      const box = (cx, cy) => {
        const x0 = Math.max(0, cx - R), y0 = Math.max(0, cy - R), x1 = Math.min(W, cx + R + 1), y1 = Math.min(H, cy + R + 1);
        return I[y1 * (W + 1) + x1] - I[y0 * (W + 1) + x1] - I[y1 * (W + 1) + x0] + I[y0 * (W + 1) + x0];
      };
      const along = e.axis === 'v' ? H : W, across = e.axis === 'v' ? W : H;
      const vMin = Math.min(R, Math.floor(across / 2)), vMax = Math.max(vMin, across - 1 - R);
      const margin = Math.min(Math.round(along * 0.08), 40);
      const manual = (d.tiling.markPos || {});
      let k = 0;
      const spans = e.two ? [[margin, along / 2, along * 0.25], [along / 2, along - margin, along * 0.75]] : [[0, along, along / 2]];
      for (const [a, b, target] of spans) {
        const key = `${e.key}:${k++}`;
        const band = { x: e.x, y: e.y, w: e.w, h: e.h };
        if (manual[key]) {
          const p = clampToBand(manual[key], band);
          const ix = Math.round((p.x - e.x) * sc), iy = Math.round((p.y - e.y) * sc);
          marks.push({ key, x: p.x, y: p.y, ink: box(ix, iy) > 0, band, manual: true });
          continue;
        }
        let best = null;
        for (let u = Math.ceil(a); u < b; u++) {
          for (let v = vMin; v <= vMax; v++) {
            const cx = e.axis === 'v' ? v : u, cy = e.axis === 'v' ? u : v;
            const cost = box(cx, cy) * 1000 + Math.abs(u - target) + Math.abs(v - across / 2) * 0.5;
            if (!best || cost < best.cost) best = { cost, cx, cy, ink: box(cx, cy) };
          }
        }
        if (best) marks.push({ key, x: Math.round(e.x + (best.cx + 0.5) / sc), y: Math.round(e.y + (best.cy + 0.5) / sc), ink: best.ink > 0, band });
      }
    }
  }
  return (grid._marks = marks);
}

/** Mantiene una marca dentro de su franja de solape (para que salga en las dos hojas). */
export function clampToBand(p, band) {
  const m = Math.min(MARK_ARM + 2, Math.floor(Math.min(band.w, band.h) / 2));
  return {
    x: Math.round(Math.max(band.x + m, Math.min(band.x + band.w - m, p.x))),
    y: Math.round(Math.max(band.y + m, Math.min(band.y + band.h - m, p.y))),
  };
}

function addMarks(bits, grid, tile, d) {
  const w = tile.w, h = tile.h, o = grid.overlap;
  if (o > 0) {
    for (const m of overlapMarks(d, grid)) {
      const x = m.x - tile.x, y = m.y - tile.y;
      if (x >= -MARK_CLEAR && y >= -MARK_CLEAR && x < w + MARK_CLEAR && y < h + MARK_CLEAR) drawMark(bits, w, h, x, y, m.ink);
    }
    return;
  }
  // borde con borde: línea de corte fina y punteada donde esta hoja toca a otra
  for (const p of tilePairs(grid)) {
    if (p.a !== tile && p.b !== tile) continue;
    const r = p.r;
    const x0 = r.x - tile.x, y0 = r.y - tile.y;
    if (r.w <= 2) { const x = x0 <= 1 ? 0 : w - 1; for (let y = Math.max(0, y0); y < Math.min(h, y0 + r.h); y++) if (y % 12 < 3) setPx(bits, w, h, x, y); }
    else if (r.h <= 2) { const y = y0 <= 1 ? 0 : h - 1; for (let x = Math.max(0, x0); x < Math.min(w, x0 + r.w); x++) if (x % 12 < 3) setPx(bits, w, h, x, y); }
  }
}

// Línea central: trazo-punto, con un hueco blanco a cada lado para que se vea sobre la tinta.
function axisPattern(k) { const m = k % 44; return m < 24 ? 1 : (m >= 32 && m < 36) ? 1 : 0; }
function addAxes(bits, grid, tile, t) {
  const w = tile.w, h = tile.h, D = grid.dots;
  const x0 = Math.max(0, -tile.y), y1 = Math.min(h, D.h - tile.y); // filas dentro del diseño
  if (t.axisV) {
    const cx = Math.round(D.w / 2) - tile.x;
    if (cx >= -3 && cx < w + 3) {
      for (let y = x0; y < y1; y++) {
        const on = axisPattern(y + tile.y);
        for (let k = -3; k <= 3; k++) setPx(bits, w, h, cx + k, y, 0);
        if (on) { setPx(bits, w, h, cx - 1, y, 1); setPx(bits, w, h, cx, y, 1); setPx(bits, w, h, cx + 1, y, 1); }
      }
    }
  }
  if (t.axisH) {
    const cy = Math.round(D.h / 2) - tile.y;
    const xa = Math.max(0, -tile.x), xb = Math.min(w, D.w - tile.x);
    if (cy >= -3 && cy < h + 3) {
      for (let x = xa; x < xb; x++) {
        const on = axisPattern(x + tile.x);
        for (let k = -3; k <= 3; k++) setPx(bits, w, h, x, cy + k, 0);
        if (on) { setPx(bits, w, h, x, cy - 1, 1); setPx(bits, w, h, x, cy, 1); setPx(bits, w, h, x, cy + 1, 1); }
      }
    }
  }
}

function rotateCW(bits, w, h) {
  // devuelve h × w
  const out = new Uint8Array(w * h);
  const nw = h;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (bits[y * w + x]) out[x * nw + (nw - 1 - y)] = 1;
  }
  return out;
}

function renderFooter(grid, tile, info) {
  const W = PRINTER.widthDots, H = grid.footer;
  const c = makeCanvas(W, H);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#000'; ctx.strokeStyle = '#000';
  ctx.textBaseline = 'middle';
  ctx.font = 'bold 26px sans-serif';
  ctx.fillText(tile.label, 8, H / 2 + 2);
  const lw = ctx.measureText(tile.label).width;
  // mapa de montaje: todas las hojas a escala, la actual rellena
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
  for (const t of grid.tiles) { bx0 = Math.min(bx0, t.x); by0 = Math.min(by0, t.y); bx1 = Math.max(bx1, t.x + t.w); by1 = Math.max(by1, t.y + t.h); }
  const k = Math.min((H - 6) / (by1 - by0), 160 / (bx1 - bx0));
  const mx = 16 + lw, my = (H - (by1 - by0) * k) / 2;
  ctx.lineWidth = 1.5;
  for (const t of grid.tiles) {
    const x = mx + (t.x - bx0) * k, y = my + (t.y - by0) * k, tw = t.w * k, th = t.h * k;
    if (t === tile) ctx.fillRect(x, y, tw, th);
    else ctx.strokeRect(x + 0.75, y + 0.75, Math.max(1, tw - 1.5), Math.max(1, th - 1.5));
  }
  const { data } = ctx.getImageData(0, 0, W, H);
  const bits = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) bits[i] = data[i * 4] < 140 ? 1 : 0;
  return bits;
}

const fmt = (v) => (Math.round(v * 10) / 10).toString().replace('.', ',');

/**
 * Compone la hoja completa lista para imprimir.
 * Devuelve {bits, width, height, empty}
 */
export function composeSheet(d, grid, tile, info) {
  let bits = renderTileBits(d, grid, tile);
  const empty = !hasInk(bits);
  if (grid.tiles.length > 1 && d.tiling.marks) addMarks(bits, grid, tile, d);
  if (d.tiling.axisV || d.tiling.axisH) addAxes(bits, grid, tile, d.tiling);
  let w = tile.w, h = tile.h;
  if (tile.land) { bits = rotateCW(bits, w, h); [w, h] = [h, w]; }
  // ajustar al ancho de la impresora
  if (w !== PRINTER.widthDots) {
    const nb = new Uint8Array(PRINTER.widthDots * h);
    const off = Math.floor((PRINTER.widthDots - w) / 2);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (bits[y * w + x]) nb[y * PRINTER.widthDots + x + off] = 1;
    bits = nb; w = PRINTER.widthDots;
  }
  if (grid.footer) {
    const f = renderFooter(grid, tile, info);
    const all = new Uint8Array(w * (h + grid.footer));
    all.set(bits, 0); all.set(f, w * h);
    bits = all; h += grid.footer;
  }
  return { bits, width: w, height: h, empty };
}

// --- Varios diseños en una hoja ---------------------------------------------

/** Coloca diseños en hojas (estantes). Devuelve [{placements:[{d,x,y,rot,w,h}]}]. */
export const CAPTION_DOTS = 30; // rótulo de 4 mm bajo un diseño (p. ej. «10 cm»)

export function packDesigns(designs, calib, gapMm = 4) {
  const W = PRINTER.widthDots, H = PRINTER.sheetHeightDots, gap = Math.round(gapMm * MM);
  const base = designs.map((d) => ({ d, dots: designDots(d, calib), cap: d.caption ? CAPTION_DOTS : 0 }));
  // tamaño de cada pieza con su hueco; en giro, el rótulo sigue debajo
  const dims = (it, rot) => {
    const w = rot ? it.dots.h : it.dots.w, h = rot ? it.dots.w : it.dots.h;
    return { w, h, bw: w + gap, bh: h + it.cap + gap };
  };
  const fitsSheet = (it) => [false, true].some((r) => { const k = dims(it, r); return k.w <= W && k.h + it.cap <= H; });
  const tooBig = base.filter((it) => !fitsSheet(it));
  const ok = base.filter((it) => fitsSheet(it));
  const orders = [
    (a, b) => b.dots.w * b.dots.h - a.dots.w * a.dots.h,
    (a, b) => Math.max(b.dots.w, b.dots.h) - Math.max(a.dots.w, a.dots.h),
    (a, b) => b.dots.h - a.dots.h,
    (a, b) => b.dots.w - a.dots.w,
  ];
  let best = null;
  for (const ord of orders) {
    const pages = maxRectsPack([...ok].sort(ord), W + gap, H + gap, dims);
    const used = pages.reduce((m, p) => Math.max(m, ...p.placements.map((q) => q.y + q.h + q.cap)), 0);
    if (!best || pages.length < best.pages.length || (pages.length === best.pages.length && used < best.used)) best = { pages, used };
  }
  return { pages: best ? best.pages : [], tooBig: tooBig.map((i) => i.d) };
}

/** Colocación MaxRects (mejor lado corto), con giro de 90°, en tantas hojas como haga falta. */
function maxRectsPack(items, BW, BH, dims) {
  const bins = [];
  const newBin = () => { const b = { free: [{ x: 0, y: 0, w: BW, h: BH }], placements: [] }; bins.push(b); return b; };
  const tryPlace = (bin, it) => {
    let best = null;
    for (const rot of [false, true]) {
      const k = dims(it, rot);
      for (const f of bin.free) {
        if (k.bw <= f.w && k.bh <= f.h) {
          const ss = Math.min(f.w - k.bw, f.h - k.bh), ls = Math.max(f.w - k.bw, f.h - k.bh);
          if (!best || ss < best.ss || (ss === best.ss && (ls < best.ls || (ls === best.ls && f.y < best.y)))) best = { ss, ls, x: f.x, y: f.y, rot, k };
        }
      }
    }
    return best;
  };
  const split = (bin, r) => {
    const out = [];
    for (const f of bin.free) {
      if (r.x >= f.x + f.w || r.x + r.w <= f.x || r.y >= f.y + f.h || r.y + r.h <= f.y) { out.push(f); continue; }
      if (r.x > f.x) out.push({ x: f.x, y: f.y, w: r.x - f.x, h: f.h });
      if (r.x + r.w < f.x + f.w) out.push({ x: r.x + r.w, y: f.y, w: f.x + f.w - (r.x + r.w), h: f.h });
      if (r.y > f.y) out.push({ x: f.x, y: f.y, w: f.w, h: r.y - f.y });
      if (r.y + r.h < f.y + f.h) out.push({ x: f.x, y: r.y + r.h, w: f.w, h: f.y + f.h - (r.y + r.h) });
    }
    // quita los que están dentro de otros
    bin.free = out.filter((a, i) => !out.some((b, j) => j !== i && a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h && (j < i || a.w !== b.w || a.h !== b.h || a.x !== b.x || a.y !== b.y)));
  };
  for (const it of items) {
    let placed = false;
    for (const bin of bins) {
      const p = tryPlace(bin, it);
      if (p) { bin.placements.push({ d: it.d, dots: it.dots, x: p.x, y: p.y, w: p.k.w, h: p.k.h, rot: p.rot, cap: it.cap }); split(bin, { x: p.x, y: p.y, w: p.k.bw, h: p.k.bh }); placed = true; break; }
    }
    if (!placed) {
      const bin = newBin(), p = tryPlace(bin, it);
      if (p) { bin.placements.push({ d: it.d, dots: it.dots, x: p.x, y: p.y, w: p.k.w, h: p.k.h, rot: p.rot, cap: it.cap }); split(bin, { x: p.x, y: p.y, w: p.k.bw, h: p.k.bh }); }
    }
  }
  return bins.map((b) => ({ placements: b.placements }));
}

export function composePackedSheet(page) {
  const W = PRINTER.widthDots;
  let H = 0;
  for (const p of page.placements) H = Math.max(H, p.y + p.h + (p.cap || 0));
  H = Math.min(PRINTER.sheetHeightDots, H + 8);
  const out = new Uint8Array(W * H);
  for (const p of page.placements) {
    const c = renderRegion(p.d, p.dots, 0, 0, p.dots.w, p.dots.h, 1);
    let bits = processDesign(p.d, c, { rx: 0, ry: 0, scale: 1, dots: p.dots });
    let w = p.dots.w, h = p.dots.h;
    if (p.rot) { bits = rotateCW(bits, w, h); [w, h] = [h, w]; }
    for (let y = 0; y < h; y++) {
      const oy = (p.y + y) * W + p.x;
      for (let x = 0; x < w; x++) if (bits[y * w + x]) out[oy + x] = 1;
    }
    if (p.cap && p.d.caption) {
      const c2 = makeCanvas(w, p.cap);
      const x2 = c2.getContext('2d', { willReadFrequently: true });
      x2.fillStyle = '#fff'; x2.fillRect(0, 0, w, p.cap);
      x2.fillStyle = '#000'; x2.font = 'bold 22px sans-serif'; x2.textAlign = 'center'; x2.textBaseline = 'middle';
      x2.fillText(p.d.caption, w / 2, p.cap / 2 + 1, w);
      const { data } = x2.getImageData(0, 0, w, p.cap);
      for (let y = 0; y < p.cap; y++) {
        const oy = (p.y + h + y) * W + p.x;
        if (p.y + h + y >= H) break;
        for (let x = 0; x < w; x++) if (data[(y * w + x) * 4] < 140) out[oy + x] = 1;
      }
    }
  }
  return { bits: out, width: W, height: H, empty: false };
}

/** Hoja de calibración: reglas de 20 cm en horizontal y 25 cm en vertical. */
export function calibrationSheet() {
  const W = PRINTER.widthDots, H = 26 * 10 * MM;
  const c = makeCanvas(W, H);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#000'; ctx.strokeStyle = '#000';
  const x0 = 24, y0 = 40;
  // horizontal 200 mm
  ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x0 + 200 * MM, y0); ctx.stroke();
  for (let k = 0; k <= 200; k++) {
    const x = x0 + k * MM, len = k % 10 === 0 ? 30 : k % 5 === 0 ? 18 : 9;
    ctx.lineWidth = k % 10 === 0 ? 3 : 1.5;
    ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y0 + len); ctx.stroke();
    if (k % 10 === 0) { ctx.font = '22px sans-serif'; ctx.fillText(String(k / 10), x + 3, y0 + 52); }
  }
  // vertical 250 mm
  const vx = 60, vy0 = y0 + 2;
  ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(vx, vy0); ctx.lineTo(vx, vy0 + 250 * MM); ctx.stroke();
  for (let k = 0; k <= 250; k++) {
    const y = vy0 + k * MM, len = k % 10 === 0 ? 30 : k % 5 === 0 ? 18 : 9;
    ctx.lineWidth = k % 10 === 0 ? 3 : 1.5;
    ctx.beginPath(); ctx.moveTo(vx, y); ctx.lineTo(vx + len, y); ctx.stroke();
    if (k % 10 === 0 && k > 0) { ctx.font = '22px sans-serif'; ctx.fillText(String(k / 10), vx + 36, y + 8); }
  }
  ctx.font = 'bold 36px sans-serif';
  ctx.fillText('TattooPrint · prueba de tamaño', 300, 400);
  ctx.font = '28px sans-serif';
  ctx.fillText('Mide con una regla de 0 a 20 en la línea de arriba', 300, 460);
  ctx.fillText('y de 0 a 25 en la línea de la izquierda.', 300, 500);
  ctx.fillText('Escribe las medidas en Ajustes → Calibración.', 300, 540);
  ctx.strokeRect(300, 640, 50 * MM, 50 * MM);
  ctx.fillText('Cuadrado de 5 × 5 cm', 300, 640 + 50 * MM + 40);
  const { data } = ctx.getImageData(0, 0, W, H);
  const bits = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) bits[i] = data[i * 4] < 140 ? 1 : 0;
  return { bits, width: W, height: H, empty: false };
}


/**
 * Plantilla envolvente: deforma el diseño (tal como se ve, con giros y espejos)
 * para una zona cónica (antebrazo, gemelo…). El ancho del diseño pasa a ser la
 * vuelta completa menos el hueco de cierre. Medidas en mm.
 * Devuelve {canvas, widthMm, heightMm}.
 */
export function wrapWarp(d, calib, { topMm, bottomMm, heightMm, gapMm = 0 }) {
  const L1 = Math.max(10, topMm - gapMm), L2 = Math.max(10, bottomMm - gapMm), H = heightMm;
  // 1) diseño orientado a buena resolución
  const o = orientedSize(d);
  const k0 = Math.min(1, 3000 / Math.max(o.w, o.h));
  const dots = { w: Math.round(o.w * k0), h: Math.round(o.h * k0) };
  const flat = renderRegion(d, dots, 0, 0, dots.w, dots.h, 1);
  const sw = flat.width, sh = flat.height;
  if (Math.abs(L1 - L2) < 1) {
    return { canvas: flat, widthMm: Math.round(L1 * 10) / 10, heightMm: Math.round(H * 10) / 10 };
  }
  const src = flat.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, sw, sh).data;
  // 2) sector de corona: el lado corto arriba; si el ancho está abajo, se calcula al revés y se voltea
  const flip = L1 > L2;
  const a = Math.min(L1, L2), b = Math.max(L1, L2);
  const theta = Math.min(Math.PI * 0.9, (b - a) / H); // zonas muy cónicas se limitan
  const R1 = a / theta, R2 = R1 + H;
  const half = theta / 2;
  const Wmm = 2 * R2 * Math.sin(half);
  const y0 = R1 * Math.cos(half);          // punto más alto: las esquinas del arco corto
  const Hmm = R2 - y0;                      // punto más bajo: el centro del arco largo
  const kpx = Math.min(sw / b, 3500 / Math.max(Wmm, Hmm)); // píxeles por mm
  const OW = Math.max(1, Math.round(Wmm * kpx)), OH = Math.max(1, Math.round(Hmm * kpx));
  const out = makeCanvas(OW, OH);
  const octx = out.getContext('2d', { willReadFrequently: true });
  const img = octx.createImageData(OW, OH);
  const od = img.data;
  for (let py = 0; py < OH; py++) {
    const Y = y0 + (py + 0.5) / kpx;
    for (let px = 0; px < OW; px++) {
      const X = (px + 0.5) / kpx - Wmm / 2;
      const r = Math.hypot(X, Y), phi = Math.atan2(X, Y);
      const oi = ((flip ? OH - 1 - py : py) * OW + px) * 4;
      if (r < R1 || r > R2 || phi < -half || phi > half) { od[oi] = od[oi + 1] = od[oi + 2] = 255; od[oi + 3] = 255; continue; }
      const u = (phi + half) / theta, v = (r - R1) / H;
      const sx = Math.min(sw - 1, Math.floor(u * sw)), syy = Math.min(sh - 1, Math.floor((flip ? 1 - v : v) * sh));
      const si = (syy * sw + sx) * 4;
      od[oi] = src[si]; od[oi + 1] = src[si + 1]; od[oi + 2] = src[si + 2]; od[oi + 3] = 255;
    }
  }
  octx.putImageData(img, 0, 0);
  return { canvas: out, widthMm: Math.round(Wmm * 10) / 10, heightMm: Math.round(Hmm * 10) / 10 };
}


// ---------------------------------------------------------------- zonas con ajustes propios
/**
 * Procesa una zona ya dibujada del diseño (lienzo de renderRegion) aplicando las
 * zonas de `d.zones` con sus propios ajustes. region = {rx, ry, scale, dots}.
 */
export function processDesign(d, canvas, region) {
  const base = processCanvas(canvas, d.adjust, region.scale);
  const zones = d.zones || [];
  if (!zones.length) return base;
  const W = canvas.width, H = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  for (const z of zones) {
    // rectángulo de la zona en píxeles de este lienzo
    const zx = (z.u * region.dots.w - region.rx) * region.scale, zy = (z.v * region.dots.h - region.ry) * region.scale;
    const zw = z.w * region.dots.w * region.scale, zh = z.h * region.dots.h * region.scale;
    const M = 4;
    const x0 = Math.max(0, Math.floor(zx) - M), y0 = Math.max(0, Math.floor(zy) - M);
    const x1 = Math.min(W, Math.ceil(zx + zw) + M), y1 = Math.min(H, Math.ceil(zy + zh) + M);
    if (x1 <= x0 || y1 <= y0) continue;
    let sub = null;
    if (!z.erase) {
      const sc = makeCanvas(x1 - x0, y1 - y0);
      sc.getContext('2d').putImageData(ctx.getImageData(x0, y0, x1 - x0, y1 - y0), 0, 0);
      sub = processCanvas(sc, { ...d.adjust, ...(z.adjust || {}) }, region.scale);
    }
    const cx = zx + zw / 2, cy = zy + zh / 2, rx = zw / 2, ry = zh / 2;
    for (let y = Math.max(0, Math.floor(zy)); y < Math.min(H, Math.ceil(zy + zh)); y++) {
      for (let x = Math.max(0, Math.floor(zx)); x < Math.min(W, Math.ceil(zx + zw)); x++) {
        if (z.shape === 'oval') { const dx = (x + 0.5 - cx) / rx, dy = (y + 0.5 - cy) / ry; if (dx * dx + dy * dy > 1) continue; }
        base[y * W + x] = z.erase ? 0 : sub[(y - y0) * (x1 - x0) + (x - x0)];
      }
    }
  }
  return base;
}

/** De coordenadas del diseño (0..1, tal como se ve) a píxeles de la imagen fuente. */
export function designToSource(d, u, v) {
  const o = orientedSize(d);
  let ox = u * o.w, oy = v * o.h;
  if (d.mirrorH) ox = o.w - ox;
  if (d.mirrorV) oy = o.h - oy;
  const r = ((d.rotation % 360) + 360) % 360;
  if (r === 90) return { x: oy, y: o.w - ox };
  if (r === 180) return { x: o.w - ox, y: o.h - oy };
  if (r === 270) return { x: o.h - oy, y: ox };
  return { x: ox, y: oy };
}

// ---------------------------------------------------------------- herramientas de foto (sin internet)
function copyCanvas(src) {
  const c = makeCanvas(src.width, src.height);
  c.getContext('2d').drawImage(src, 0, 0);
  return c;
}

/**
 * Quita el fondo pintándolo de blanco. Rellena desde los bordes de la imagen
 * (o desde los puntos `seeds`, en píxeles de la fuente) mientras el color se
 * parezca al de partida. Trabaja a resolución reducida y aplica la máscara.
 */
export function removeBackground(src, { tol = 40, seeds = null } = {}) {
  const k = Math.min(1, 1400 / Math.max(src.width, src.height));
  const w = Math.max(1, Math.round(src.width * k)), h = Math.max(1, Math.round(src.height * k));
  const small = makeCanvas(w, h);
  const sctx = small.getContext('2d', { willReadFrequently: true });
  sctx.fillStyle = '#fff'; sctx.fillRect(0, 0, w, h); sctx.drawImage(src, 0, 0, w, h);
  const px = sctx.getImageData(0, 0, w, h).data;
  const mask = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  const ref = new Float32Array(3 * w * h); // color de partida de cada relleno
  let sp = 0;
  const push = (i, r, g, b) => { if (mask[i]) return; mask[i] = 1; stack[sp++] = i; ref[i * 3] = r; ref[i * 3 + 1] = g; ref[i * 3 + 2] = b; };
  const col = (i) => [px[i * 4], px[i * 4 + 1], px[i * 4 + 2]];
  const starts = [];
  if (seeds && seeds.length) {
    for (const s0 of seeds) { const x = Math.round(s0.x * k), y = Math.round(s0.y * k); if (x >= 0 && y >= 0 && x < w && y < h) starts.push(y * w + x); }
  } else {
    for (let x = 0; x < w; x++) { starts.push(x, (h - 1) * w + x); }
    for (let y = 0; y < h; y++) { starts.push(y * w, y * w + w - 1); }
  }
  const T = tol * 3, Tl = Math.max(18, tol * 0.9);
  // en modo automático solo arrancan los puntos del borde parecidos al color típico del borde
  let okStart = () => true;
  if (!(seeds && seeds.length)) {
    const med = [0, 1, 2].map((c) => { const v = starts.map((i) => px[i * 4 + c]).sort((a, b) => a - b); return v[v.length >> 1]; });
    okStart = (i) => Math.abs(px[i * 4] - med[0]) + Math.abs(px[i * 4 + 1] - med[1]) + Math.abs(px[i * 4 + 2] - med[2]) <= T;
  }
  for (const i of starts) if (okStart(i)) { const [r, g, b] = col(i); push(i, r, g, b); }
  while (sp) {
    const i = stack[--sp];
    const x = i % w, y = (i - x) / w;
    const rr = ref[i * 3], rg = ref[i * 3 + 1], rb = ref[i * 3 + 2];
    const cr = px[i * 4], cg = px[i * 4 + 1], cb = px[i * 4 + 2];
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      const j = yy * w + xx;
      if (mask[j]) continue;
      const r = px[j * 4], g = px[j * 4 + 1], b = px[j * 4 + 2];
      // parecido al color de partida y sin salto brusco respecto al vecino
      if (Math.abs(r - rr) + Math.abs(g - rg) + Math.abs(b - rb) > T) continue;
      if (Math.abs(r - cr) + Math.abs(g - cg) + Math.abs(b - cb) > Tl) continue;
      push(j, rr * 0.9 + r * 0.1, rg * 0.9 + g * 0.1, rb * 0.9 + b * 0.1);
    }
  }
  // aplica la máscara a tamaño completo
  const out = copyCanvas(src);
  const octx = out.getContext('2d', { willReadFrequently: true });
  const img = octx.getImageData(0, 0, out.width, out.height);
  const d = img.data, OW = out.width, OH = out.height;
  for (let y = 0; y < OH; y++) {
    const my = Math.min(h - 1, Math.floor(y * k));
    for (let x = 0; x < OW; x++) {
      if (mask[my * w + Math.min(w - 1, Math.floor(x * k))]) { const o = (y * OW + x) * 4; d[o] = d[o + 1] = d[o + 2] = 255; d[o + 3] = 255; }
    }
  }
  octx.putImageData(img, 0, 0);
  let removed = 0; for (let i = 0; i < mask.length; i++) removed += mask[i];
  return { canvas: out, share: removed / mask.length };
}

/**
 * Mejora una foto de un dibujo en papel: iguala la luz (quita sombras y el
 * tono del papel), estira el contraste y realza un poco el trazo.
 */
export function enhancePhoto(src) {
  const W = src.width, H = src.height;
  const out = copyCanvas(src);
  const octx = out.getContext('2d', { willReadFrequently: true });
  // fondo estimado: la imagen muy desenfocada (reducir y volver a ampliar)
  const bw = Math.max(8, Math.round(W / 24)), bh = Math.max(8, Math.round(H / 24));
  const tiny = makeCanvas(bw, bh);
  const tctx = tiny.getContext('2d', { willReadFrequently: true });
  tctx.imageSmoothingEnabled = true; tctx.imageSmoothingQuality = 'high';
  tctx.drawImage(src, 0, 0, bw, bh);
  // el trazo oscuro no es fondo: lo sustituimos por el máximo de su vecindad
  const t = tctx.getImageData(0, 0, bw, bh), td = t.data, tmax = new Uint8ClampedArray(td.length);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    for (let c = 0; c < 3; c++) {
      let m = 0;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const xx = Math.min(bw - 1, Math.max(0, x + dx)), yy = Math.min(bh - 1, Math.max(0, y + dy));
        m = Math.max(m, td[(yy * bw + xx) * 4 + c]);
      }
      tmax[(y * bw + x) * 4 + c] = m;
    }
    tmax[(y * bw + x) * 4 + 3] = 255;
  }
  tctx.putImageData(new ImageData(tmax, bw, bh), 0, 0);
  const bg = makeCanvas(W, H);
  const bctx = bg.getContext('2d', { willReadFrequently: true });
  bctx.imageSmoothingEnabled = true; bctx.imageSmoothingQuality = 'high';
  bctx.drawImage(tiny, 0, 0, W, H);
  const B = bctx.getImageData(0, 0, W, H).data;
  const img = octx.getImageData(0, 0, W, H), d = img.data;
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 4) {
    for (let c = 0; c < 3; c++) d[i + c] = Math.min(255, (d[i + c] / Math.max(1, B[i + c])) * 250);
    hist[Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2])]++;
  }
  // estirar: 0,5 % más oscuro a negro, 95 % más claro a blanco
  const n = W * H; let acc = 0, lo = 0, hi = 255;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > n * 0.005) { lo = v; break; } }
  acc = 0; for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > n * 0.05) { hi = v; break; } }
  if (hi - lo < 20) { lo = 0; hi = 255; }
  const f = 255 / (hi - lo);
  for (let i = 0; i < d.length; i += 4) for (let c = 0; c < 3; c++) d[i + c] = (d[i + c] - lo) * f;
  octx.putImageData(img, 0, 0);
  return out;
}
