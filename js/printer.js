// Comunicación con la Orico A49 (familia Luck "normal A4", variante Lujiang).
// Protocolo tomado de TiMini Print (https://github.com/dejniel/timini-print),
// licencia Apache 2.0. Ver AVISOS.txt.

import { zlibCompress } from './zlib.js';

export const PRINTER = {
  dpi: 203,
  dotsPerMm: 8,
  widthDots: 1648,        // ancho imprimible (206 mm)
  sheetHeightDots: 2160,  // alto útil de una hoja carta (270 mm)
};

// --- Órdenes -------------------------------------------------------------
const CMD = {
  density: (d) => Uint8Array.of(0x10, 0xff, 0x10, 0x00, d & 0xff),
  status: Uint8Array.of(0x10, 0xff, 0x40),
  enable: Uint8Array.of(0x10, 0xff, 0xf1, 0x03),
  wakeup: new Uint8Array(12),
  paperType: (mode) => Uint8Array.of(0x1f, 0x80, 0x01, mode & 0xff),
  adjust: (m) => Uint8Array.of(0x1f, 0x11, m & 0xff),
  position: Uint8Array.of(0x1d, 0x0c),
  lineFeed: (dots) => Uint8Array.of(0x1b, 0x4a, dots & 0xff),
  reverseFeed: (dots) => Uint8Array.of(0x1f, 0x11, 0x11, dots & 0xff),
  finalize: Uint8Array.of(0x10, 0xff, 0xf1, 0x45),
};

export const PAPER = {
  tattoo: { label: 'Papel de tatuaje', mode: 0x40 },
  sheet: { label: 'Hoja suelta con posicionado', mode: 0x30 },
};

const STATUS_BITS = [
  [0x02, 'La tapa está abierta'],
  [0x04, 'No hay papel'],
  [0x08, 'Batería baja'],
  [0x50, 'La impresora está demasiado caliente; espera un poco'],
  [0x01, 'La impresora está ocupada'],
];

export function describeStatus(byte) {
  return STATUS_BITS.filter(([m]) => byte & m).map(([, t]) => t);
}

const isOk = (r) => r.length >= 2 && r[0] === 0x4f && r[1] === 0x4b; // "OK"

/** Empaqueta filas 1 bit (1 = negro), MSB primero. */
export function packRows(bits, width, height) {
  const wb = (width + 7) >> 3;
  const out = new Uint8Array(wb * height);
  for (let y = 0; y < height; y++) {
    const ro = y * width, oo = y * wb;
    for (let x = 0; x < width; x++) {
      if (bits[ro + x]) out[oo + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return out;
}

function bitmapFrame(packed, widthBytes, height, compress) {
  if (compress) {
    const z = zlibCompress(packed, 10);
    const f = new Uint8Array(10 + z.length);
    f.set([0x1f, 0x10, widthBytes >> 8, widthBytes & 0xff, height >> 8, height & 0xff,
      (z.length >>> 24) & 0xff, (z.length >>> 16) & 0xff, (z.length >>> 8) & 0xff, z.length & 0xff]);
    f.set(z, 10);
    return f;
  }
  const f = new Uint8Array(8 + packed.length);
  f.set([0x1d, 0x76, 0x30, 0x00, widthBytes & 0xff, widthBytes >> 8, height & 0xff, height >> 8]);
  f.set(packed, 8);
  return f;
}

/**
 * Construye los pasos de un trabajo de una hoja.
 * page: {bits: Uint8Array (0/1), width, height}
 */
export function buildJob(page, { density = 3, paper = 'tattoo', compress = true } = {}) {
  const width = page.width, height = page.height;
  const wb = (width + 7) >> 3;
  const packed = packRows(page.bits, width, height);
  const steps = [];
  steps.push({ label: 'densidad', data: CMD.density(density), reply: 'ok', timeout: 3000, required: true });
  steps.push({ label: 'estado', data: CMD.status, reply: 'status', timeout: 3000, required: true });
  steps.push({ label: 'activar', data: CMD.enable });
  steps.push({ label: 'despertar', data: CMD.wakeup });
  const p = PAPER[paper] || PAPER.tattoo;
  steps.push({ label: 'tipo de papel', data: CMD.paperType(p.mode), reply: 'ok', timeout: 3000, required: false });
  if (paper === 'sheet') steps.push({ label: 'ajuste inicial', data: CMD.adjust(81) });
  steps.push({ label: 'imagen', data: bitmapFrame(packed, wb, height, compress), bulk: true });
  if (paper === 'sheet') {
    steps.push({ label: 'posicionar', data: CMD.position });
    steps.push({ label: 'ajuste final', data: CMD.adjust(80) });
  } else {
    steps.push({ label: 'avance', data: CMD.lineFeed(96) });
  }
  steps.push({ label: 'finalizar', data: CMD.finalize, reply: 'final', timeout: 120000, required: true });
  return steps;
}

// --- Bluetooth -------------------------------------------------------------
const u16 = (x) => `0000${x}-0000-1000-8000-00805f9b34fb`;
const KNOWN_SERVICES = [
  u16('ff00'), u16('ffe0'), u16('ffe5'), u16('ff10'), u16('ae30'), u16('ae00'),
  u16('18f0'), u16('fee7'), u16('ffb0'), u16('ffc0'), u16('fff0'),
  '49535343-fe7d-4ae5-8fa9-9fafd205e455',
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
];
const PREFERRED_WRITE = [u16('ff02'), u16('ffe1'), u16('ff12'), u16('ae01'), u16('2af1'),
  '49535343-8841-43f4-a8d4-ecbe34729bb3', '6e400002-b5a3-f393-e0a9-e50e24dcca9e'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const hex = (a) => Array.from(a, (b) => b.toString(16).padStart(2, '0')).join(' ');
const findOk = (r) => { for (let i = 0; i + 1 < r.length; i++) if (r[i] === 0x4f && r[i + 1] === 0x4b) return i; return -1; };

export class A49Printer extends EventTarget {
  constructor() {
    super();
    this.device = null; this.writer = null; this.notifiers = [];
    this.rx = []; this.chunk = 180; this.delay = 6;
    this.busy = false; this.log = []; this.warnings = [];
  }

  static supported() { return typeof navigator !== 'undefined' && !!navigator.bluetooth; }

  get connected() { return !!(this.device && this.device.gatt && this.device.gatt.connected && this.writer); }
  get name() { return this.device ? this.device.name : ''; }

  _log(dir, text) {
    const t = new Date().toISOString().slice(11, 23);
    this.log.push(`${t} ${dir} ${text}`);
    if (this.log.length > 300) this.log.splice(0, this.log.length - 300);
  }

  async choose(showAll = false) {
    const opts = showAll
      ? { acceptAllDevices: true, optionalServices: KNOWN_SERVICES }
      : {
          filters: [
            { namePrefix: 'apa49' }, { namePrefix: 'APA49' }, { namePrefix: 'Apa49' },
            { namePrefix: 'E49' }, { namePrefix: 'A49' }, { namePrefix: 'e49' },
          ],
          optionalServices: KNOWN_SERVICES,
        };
    this.device = await navigator.bluetooth.requestDevice(opts);
    this._watch();
    await this.connect();
  }

  _watch() {
    this.device.addEventListener('gattserverdisconnected', () => {
      this.writer = null; this._log('--', 'desconectada');
      this.dispatchEvent(new Event('change'));
    });
  }

  async reconnect() {
    if (!this.device && navigator.bluetooth.getDevices) {
      const list = await navigator.bluetooth.getDevices();
      const saved = localStorage.getItem('tp.printerId');
      this.device = list.find((d) => d.id === saved) || list.find((d) => /^(apa49|e49|a49)/i.test(d.name || '')) || null;
      if (this.device) this._watch();
    }
    if (!this.device) throw new Error('No hay impresora guardada. Pulsa «Buscar impresora».');
    await this.connect();
  }

  async connect() {
    this._log('--', `conectando a ${this.device.name || '(sin nombre)'}`);
    const server = await this.device.gatt.connect();
    let services = [];
    try { services = await server.getPrimaryServices(); } catch (e) { this._log('!!', 'servicios: ' + e); }
    const writers = [];
    this.notifiers = [];
    this.gattInfo = [];
    for (const s of services) {
      let chars = [];
      try { chars = await s.getCharacteristics(); } catch (e) { continue; }
      for (const c of chars) {
        const pr = Object.entries({ w: c.properties.write, wnr: c.properties.writeWithoutResponse, n: c.properties.notify, i: c.properties.indicate, r: c.properties.read })
          .filter(([, v]) => v).map(([k]) => k).join(',');
        this.gattInfo.push(`${s.uuid.slice(4, 8)}/${c.uuid.slice(4, 8)} [${pr}]`);
        if (c.properties.write || c.properties.writeWithoutResponse) writers.push(c);
        if (c.properties.notify || c.properties.indicate) {
          try {
            await c.startNotifications();
            const tag = c.uuid.slice(4, 8);
            c.addEventListener('characteristicvaluechanged', (ev) => this._onData(ev.target.value, tag));
            this.notifiers.push(c);
          } catch (e) { /* algunos no dejan suscribirse */ }
        }
      }
    }
    this._log('--', 'GATT: ' + (this.gattInfo.join('; ') || 'nada'));
    if (!writers.length) throw new Error('La impresora no ofrece un canal de escritura conocido. Mira Ajustes → Diagnóstico.');
    writers.sort((a, b) => {
      const pa = PREFERRED_WRITE.indexOf(a.uuid), pb = PREFERRED_WRITE.indexOf(b.uuid);
      return (pa < 0 ? 99 : pa) - (pb < 0 ? 99 : pb);
    });
    this.writer = writers[0];
    this._log('--', `escribo en ${this.writer.uuid.slice(4, 8)}`);
    try { localStorage.setItem('tp.printerId', this.device.id); } catch (e) {}
    this.dispatchEvent(new Event('change'));
  }

  disconnect() {
    try { this.device && this.device.gatt.disconnect(); } catch (e) {}
    this.writer = null;
    this.dispatchEvent(new Event('change'));
  }

  _onData(view, tag = '') {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    this._log('<-', `${tag} ${hex(bytes)}`);
    if (tag === 'ff03') {
      // canal de control (A49): 01 01 = lista, 01 02 = espera, 02 xx xx = tamaño de envío
      if (bytes[0] === 0x01 && bytes.length >= 2) this.paused = bytes[1] === 0x02;
      if (bytes[0] === 0x02 && bytes.length >= 3) {
        const max = bytes[1] | (bytes[2] << 8);
        if (max >= 20) { this.maxChunk = max; this._log('--', `envío máximo ${max} bytes`); }
      }
      return;
    }
    for (const b of bytes) this.rx.push(b);
  }

  async _waitResume() {
    if (!this.paused) return;
    const t0 = Date.now();
    while (this.paused && Date.now() - t0 < 5000) await sleep(20);
    if (this.paused) { this._log('!!', 'sigue en espera; continúo'); this.paused = false; }
  }

  /** Espera hasta que `done(buffer)` sea cierto o pase el tiempo. Devuelve el buffer. */
  async _collect(done, timeout) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (done(this.rx)) break;
      await sleep(25);
    }
    return Uint8Array.from(this.rx);
  }

  async _write(data, onProgress) {
    const c = this.writer;
    // Algunos navegadores (Bluefy en iPhone) no tienen las funciones nuevas: se usa writeValue
    const write = (c.properties.writeWithoutResponse && typeof c.writeValueWithoutResponse === 'function')
      ? (v) => c.writeValueWithoutResponse(v)
      : typeof c.writeValueWithResponse === 'function' ? (v) => c.writeValueWithResponse(v) : (v) => c.writeValue(v);
    if (data.length <= 32) this._log('->', hex(data)); else this._log('->', `${hex(data.subarray(0, 10))} … (${data.length} bytes)`);
    let off = 0;
    while (off < data.length) {
      await this._waitResume();
      const part = data.subarray(off, Math.min(off + Math.min(this.chunk, this.maxChunk || 512), data.length));
      try {
        // copia propia del trozo: algunos puentes de iOS no aceptan vistas parciales
        await write(part.byteOffset === 0 && part.byteLength === part.buffer.byteLength ? part : part.slice());
      } catch (e) {
        if (this.chunk > 20 && /size|length|large|GATT/i.test(String(e))) {
          this.chunk = Math.max(20, this.chunk >> 1);
          this._log('!!', `reduzco envío a ${this.chunk} bytes`);
          continue;
        }
        throw e;
      }
      off += part.length;
      if (onProgress) onProgress(off, data.length);
      if (this.delay) await sleep(this.delay);
    }
  }

  /** Envía un trabajo (lista de pasos). */
  async runJob(steps, onProgress) {
    if (!this.connected) throw new Error('La impresora no está conectada.');
    this.busy = true; this.warnings = [];
    try {
      for (const s of steps) {
        await sleep(30);
        this.rx = []; // descarta respuestas tardías de pasos anteriores
        await this._write(s.data, s.bulk ? (a, b) => onProgress && onProgress(a / b) : null);
        if (!s.reply) continue;
        if (s.reply === 'ok') {
          const r = await this._collect((b) => findOk(b) >= 0, s.timeout);
          if (findOk(r) < 0) {
            const msg = `«${s.label}» sin OK (${r.length ? hex(r) : 'sin respuesta'})`;
            this._log('!!', msg); this.warnings.push(msg);
          }
        } else if (s.reply === 'status') {
          let r = await this._collect((b) => b.length >= 1, s.timeout);
          await sleep(120); r = Uint8Array.from(this.rx);
          // quita un "OK" que llegue tarde del paso anterior
          let k = 0;
          while (k + 1 < r.length && r[k] === 0x4f && r[k + 1] === 0x4b) k += 2;
          if (k >= r.length) {
            const msg = `estado ${r.length ? hex(r) : 'sin respuesta'}`;
            this._log('!!', msg); this.warnings.push(msg);
            continue;
          }
          const problems = describeStatus(r[k]);
          if (problems.length) throw new Error(problems.join('. ') + '.');
        } else if (s.reply === 'final') {
          const r = await this._collect((b) => findOk(b) >= 0 || b.includes(0xaa), s.timeout);
          if (!(findOk(r) >= 0 || r.includes(0xaa))) {
            throw new Error('La impresora no confirmó el final de la hoja. Mira Ajustes → Diagnóstico.');
          }
        }
      }
    } finally {
      this.busy = false;
    }
  }

  diagnostics() {
    return [
      `TattooPrint · ${new Date().toLocaleString('es-ES')}`,
      `Navegador: ${navigator.userAgent}`,
      `Impresora: ${this.name || '(ninguna)'} · conectada: ${this.connected ? 'sí' : 'no'}`,
      `Canal de escritura: ${this.writer ? this.writer.uuid : '-'}`,
      `GATT: ${(this.gattInfo || []).join('; ')}`,
      `Avisos último trabajo: ${this.warnings.join(' | ') || 'ninguno'}`,
      '--- registro ---',
      ...this.log.slice(-120),
    ].join('\n');
  }

  async feed(dots = 96) { await this._write(CMD.lineFeed(dots)); }
  async retract(dots = 96) { await this._write(CMD.reverseFeed(dots)); }
}
