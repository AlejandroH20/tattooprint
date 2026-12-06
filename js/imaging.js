// Procesado de imagen, división en hojas y composición de cada hoja.
import { PRINTER } from './printer.js';

export const FOOTER_DOTS = 48; // franja inferior de 6 mm para etiqueta, mapa y regla
const MM = PRINTER.dotsPerMm;

export const DEFAULT_ADJUST = {
  mode: 'umbral',     // 'umbral' | 'tramado' | 'contorno' | 'gris'
  threshold: 160,
  brightness: 0,
  contrast: 0,
  invert: false,
  edgeSens: 50,
  lineWidth: 2,       // grosor de contorno en puntos de impresión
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

export function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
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
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const a = data[p + 3] / 255;
    let v = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) * a + 255 * (1 - a);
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
  const bits = processCanvas(c, d.adjust, scale);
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
 * Calcula la cuadrícula de hojas para un diseño de dots.w × dots.h puntos.
 */
export function computeTiles(dots, tiling) {
  const footer = tiling.marks ? FOOTER_DOTS : 0;
  const pw = PRINTER.widthDots, ph = PRINTER.sheetHeightDots - footer;
  const o = tiling.join === 'solape' ? Math.round(tiling.overlapMm * MM) : 0;
  const grid = (tw, th, landscape) => {
    const nx = dots.w <= tw ? 1 : Math.ceil((dots.w - o) / (tw - o));
    const ny = dots.h <= th ? 1 : Math.ceil((dots.h - o) / (th - o));
    return { nx, ny, tw, th, landscape };
  };
  const portrait = grid(pw, ph, false);
  const landscape = grid(ph, pw, true);
  let g;
  if (tiling.orientation === 'vertical') g = portrait;
  else if (tiling.orientation === 'horizontal') g = landscape;
  else g = (landscape.nx * landscape.ny < portrait.nx * portrait.ny) ? landscape : portrait;

  const covW = g.nx * g.tw - (g.nx - 1) * o;
  const covH = g.ny * g.th - (g.ny - 1) * o;
  const slackX = covW - dots.w, slackY = covH - dots.h;
  const offX = clamp(Math.round((tiling.offsetX || 0) * MM), -slackX / 2, slackX / 2);
  const offY = clamp(Math.round((tiling.offsetY || 0) * MM), -slackY / 2, slackY / 2);
  const startX = -slackX / 2 + offX, startY = -slackY / 2 + offY;
  const tiles = [];
  for (let j = 0; j < g.ny; j++) {
    for (let i = 0; i < g.nx; i++) {
      tiles.push({
        i, j, label: rowLetter(j) + (i + 1),
        x: Math.round(startX + i * (g.tw - o)), y: Math.round(startY + j * (g.th - o)),
        w: g.tw, h: g.th,
      });
    }
  }
  return { ...g, overlap: o, footer, tiles, slackX, slackY, dots };
}

function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
export function rowLetter(j) {
  let s = ''; j += 1;
  while (j > 0) { const m = (j - 1) % 26; s = String.fromCharCode(65 + m) + s; j = Math.floor((j - 1) / 26); }
  return s;
}

/** Procesa la zona de una hoja a resolución de impresión. */
export function renderTileBits(d, grid, tile) {
  const PAD = 6;
  const c = renderRegion(d, grid.dots, tile.x - PAD, tile.y - PAD, tile.w + 2 * PAD, tile.h + 2 * PAD, 1);
  const full = processCanvas(c, d.adjust, 1);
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
function drawCross(bits, w, h, cx, cy, size = 36, thick = 3) {
  // contorno blanco para que se vea encima de tinta
  for (let t = -thick - 2; t <= thick + 2; t++) {
    for (let k = -size - 2; k <= size + 2; k++) {
      setPx(bits, w, h, cx + k, cy + t, 0); setPx(bits, w, h, cx + t, cy + k, 0);
    }
  }
  for (let t = -thick; t <= thick; t++) {
    for (let k = -size; k <= size; k++) {
      setPx(bits, w, h, cx + k, cy + t, 1); setPx(bits, w, h, cx + t, cy + k, 1);
    }
  }
  // círculo
  const r = Math.round(size * 0.55);
  for (let a = 0; a < 360; a += 1) {
    const x = Math.round(cx + r * Math.cos(a * Math.PI / 180)), y = Math.round(cy + r * Math.sin(a * Math.PI / 180));
    setPx(bits, w, h, x, y, 1); setPx(bits, w, h, x + 1, y, 1);
  }
}
function dashV(bits, w, h, x, dash = 10, gap = 10) {
  for (let y = 0; y < h; y++) if ((y % (dash + gap)) < dash) { setPx(bits, w, h, x, y); setPx(bits, w, h, x + 1, y); }
}
function dashH(bits, w, h, y, dash = 10, gap = 10) {
  for (let x = 0; x < w; x++) if ((x % (dash + gap)) < dash) { setPx(bits, w, h, x, y); setPx(bits, w, h, x, y + 1); }
}

function addMarks(bits, grid, tile) {
  const w = tile.w, h = tile.h, o = grid.overlap;
  const left = tile.i > 0, right = tile.i < grid.nx - 1, up = tile.j > 0, down = tile.j < grid.ny - 1;
  if (o > 0) {
    if (right) { dashV(bits, w, h, w - o); drawCross(bits, w, h, w - Math.round(o / 2), Math.round(h * 0.25)); drawCross(bits, w, h, w - Math.round(o / 2), Math.round(h * 0.75)); }
    if (left) { dashV(bits, w, h, o - 2); drawCross(bits, w, h, Math.round(o / 2), Math.round(h * 0.25)); drawCross(bits, w, h, Math.round(o / 2), Math.round(h * 0.75)); }
    if (down) { dashH(bits, w, h, h - o); drawCross(bits, w, h, Math.round(w * 0.25), h - Math.round(o / 2)); drawCross(bits, w, h, Math.round(w * 0.75), h - Math.round(o / 2)); }
    if (up) { dashH(bits, w, h, o - 2); drawCross(bits, w, h, Math.round(w * 0.25), Math.round(o / 2)); drawCross(bits, w, h, Math.round(w * 0.75), Math.round(o / 2)); }
  } else {
    // borde con borde: línea de corte punteada en los lados que tocan otra hoja
    if (right) dashV(bits, w, h, w - 2, 4, 8);
    if (left) dashV(bits, w, h, 0, 4, 8);
    if (down) dashH(bits, w, h, h - 2, 4, 8);
    if (up) dashH(bits, w, h, 0, 4, 8);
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
  ctx.font = 'bold 34px sans-serif';
  ctx.fillText(tile.label, 8, H / 2 + 2);
  const lw = ctx.measureText(tile.label).width;
  // mapa de montaje
  const cell = Math.max(4, Math.min(14, Math.floor((H - 8) / grid.ny), Math.floor(160 / grid.nx)));
  const mx = 20 + lw, my = (H - cell * grid.ny) / 2;
  ctx.lineWidth = 1.5;
  for (let j = 0; j < grid.ny; j++) for (let i = 0; i < grid.nx; i++) {
    const x = mx + i * cell, y = my + j * cell;
    if (i === tile.i && j === tile.j) ctx.fillRect(x, y, cell, cell);
    else ctx.strokeRect(x + 0.75, y + 0.75, cell - 1.5, cell - 1.5);
  }
  // texto
  ctx.font = '22px sans-serif';
  const tx = mx + grid.nx * cell + 14;
  const txt = [info.client, `${fmt(info.widthMm / 10)}×${fmt(info.heightMm / 10)} cm`,
    grid.overlap ? `solape ${fmt(grid.overlap / MM / 10)} cm` : 'borde con borde', grid.landscape ? 'hoja girada' : '']
    .filter(Boolean).join(' · ');
  ctx.fillText(txt, tx, H / 2 + 1, W - tx - 440);
  // regla de 5 cm
  const rx = W - 8 - 5 * 10 * MM, ry = H - 6;
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(rx, ry); ctx.lineTo(rx + 400, ry); ctx.stroke();
  for (let k = 0; k <= 50; k++) {
    const x = rx + k * MM;
    const len = k % 10 === 0 ? 22 : k % 5 === 0 ? 14 : 7;
    ctx.lineWidth = k % 10 === 0 ? 2 : 1;
    ctx.beginPath(); ctx.moveTo(x, ry); ctx.lineTo(x, ry - len); ctx.stroke();
  }
  ctx.font = '16px sans-serif';
  ctx.fillText('5 cm', rx - 46, H / 2);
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
  if (grid.tiles.length > 1 && grid.footer) addMarks(bits, grid, tile);
  let w = tile.w, h = tile.h;
  if (grid.landscape) { bits = rotateCW(bits, w, h); [w, h] = [h, w]; }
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
export function packDesigns(designs, calib, gapMm = 4) {
  const W = PRINTER.widthDots, H = PRINTER.sheetHeightDots, gap = Math.round(gapMm * MM);
  const items = designs.map((d) => ({ d, dots: designDots(d, calib) }))
    .sort((a, b) => Math.max(b.dots.w, b.dots.h) - Math.max(a.dots.w, a.dots.h));
  const pages = [];
  let page = null, shelfY = 0, shelfH = 0, x = 0;
  const newPage = () => { page = { placements: [] }; pages.push(page); shelfY = 0; shelfH = 0; x = 0; };
  newPage();
  for (const it of items) {
    let { w, h } = it.dots;
    let rot = false;
    // ponerlo tumbado si es más ancho que alto y cabe mejor así
    if (w > W || (h < w && h <= W && w > W - x)) { [w, h] = [h, w]; rot = true; }
    if (w > W || h > H) { [w, h] = [h, w]; rot = !rot; }
    if (w > W || h > H) { it.tooBig = true; continue; }
    if (x + w > W) { shelfY += shelfH + gap; x = 0; shelfH = 0; }
    if (shelfY + h > H) { newPage(); }
    page.placements.push({ d: it.d, dots: it.dots, x, y: shelfY, w, h, rot });
    x += w + gap; shelfH = Math.max(shelfH, h);
  }
  return { pages: pages.filter((p) => p.placements.length), tooBig: items.filter((i) => i.tooBig).map((i) => i.d) };
}

export function composePackedSheet(page) {
  const W = PRINTER.widthDots;
  let H = 0;
  for (const p of page.placements) H = Math.max(H, p.y + p.h);
  H = Math.min(PRINTER.sheetHeightDots, H + 8);
  const out = new Uint8Array(W * H);
  for (const p of page.placements) {
    const c = renderRegion(p.d, p.dots, 0, 0, p.dots.w, p.dots.h, 1);
    let bits = processCanvas(c, p.d.adjust, 1);
    let w = p.dots.w, h = p.dots.h;
    if (p.rot) { bits = rotateCW(bits, w, h); [w, h] = [h, w]; }
    for (let y = 0; y < h; y++) {
      const oy = (p.y + y) * W + p.x;
      for (let x = 0; x < w; x++) if (bits[y * w + x]) out[oy + x] = 1;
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
