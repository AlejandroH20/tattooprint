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

export class A49Printer extends EventTarget {
  constructor() {
    super();
    this.device = null; this.writer = null; this.notifiers = [];
    this.rx = []; this.waiters = [];
    this.chunk = 180; this.delay = 6;
    this.busy = false;
  }

  static supported() { return typeof navigator !== 'undefined' && !!navigator.bluetooth; }

  get connected() { return !!(this.device && this.device.gatt && this.device.gatt.connected && this.writer); }
  get name() { return this.device ? this.device.name : ''; }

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
    this.device.addEventListener('gattserverdisconnected', () => {
      this.writer = null;
      this.dispatchEvent(new Event('change'));
    });
    await this.connect();
  }

  async reconnect() {
    if (!this.device && navigator.bluetooth.getDevices) {
      const list = await navigator.bluetooth.getDevices();
      const saved = localStorage.getItem('tp.printerId');
      this.device = list.find((d) => d.id === saved) || list.find((d) => /^(apa49|e49|a49)/i.test(d.name || '')) || null;
      if (this.device) {
        this.device.addEventListener('gattserverdisconnected', () => {
          this.writer = null; this.dispatchEvent(new Event('change'));
        });
      }
    }
    if (!this.device) throw new Error('No hay impresora guardada. Pulsa «Buscar impresora».');
    await this.connect();
  }

  async connect() {
    const server = await this.device.gatt.connect();
    let services = [];
    try { services = await server.getPrimaryServices(); } catch (e) { services = []; }
    const writers = [];
    this.notifiers = [];
    for (const s of services) {
      let chars = [];
      try { chars = await s.getCharacteristics(); } catch (e) { continue; }
      for (const c of chars) {
        if (c.properties.write || c.properties.writeWithoutResponse) writers.push(c);
        if (c.properties.notify || c.properties.indicate) {
          try {
            await c.startNotifications();
            c.addEventListener('characteristicvaluechanged', (ev) => this._onData(ev.target.value));
            this.notifiers.push(c);
          } catch (e) { /* algunos no dejan suscribirse */ }
        }
      }
    }
    if (!writers.length) throw new Error('La impresora no ofrece un canal de escritura conocido.');
    writers.sort((a, b) => {
      const pa = PREFERRED_WRITE.indexOf(a.uuid), pb = PREFERRED_WRITE.indexOf(b.uuid);
      return (pa < 0 ? 99 : pa) - (pb < 0 ? 99 : pb);
    });
    this.writer = writers[0];
    try { localStorage.setItem('tp.printerId', this.device.id); } catch (e) {}
    this.dispatchEvent(new Event('change'));
  }

  disconnect() {
    try { this.device && this.device.gatt.disconnect(); } catch (e) {}
    this.writer = null;
    this.dispatchEvent(new Event('change'));
  }

  _onData(view) {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    for (const b of bytes) this.rx.push(b);
    this._check();
  }

  _check() {
    for (const w of [...this.waiters]) {
      const r = Uint8Array.from(this.rx);
      if (w.match(r)) {
        this.rx = [];
        this.waiters.splice(this.waiters.indexOf(w), 1);
        clearTimeout(w.timer);
        w.resolve(r);
      }
    }
  }

  _wait(match, timeout) {
    return new Promise((resolve) => {
      const w = { match, resolve };
      w.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        resolve(null);
      }, timeout);
      this.waiters.push(w);
      this._check();
    });
  }

  async _write(data, onProgress) {
    const c = this.writer;
    const useNoResp = c.properties.writeWithoutResponse;
    let off = 0;
    while (off < data.length) {
      const part = data.subarray(off, Math.min(off + this.chunk, data.length));
      try {
        if (useNoResp) await c.writeValueWithoutResponse(part);
        else await c.writeValueWithResponse(part);
      } catch (e) {
        if (this.chunk > 20 && /size|length|large|GATT/i.test(String(e))) {
          this.chunk = Math.max(20, this.chunk >> 1);
          continue; // reintenta con trozos más pequeños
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
    this.busy = true;
    try {
      for (const s of steps) {
        this.rx = [];
        let waiter = null;
        if (s.reply === 'ok') waiter = this._wait((r) => r.length >= 2, s.timeout);
        if (s.reply === 'status') waiter = this._wait((r) => r.length >= 1, s.timeout);
        if (s.reply === 'final') waiter = this._wait((r) => r.length >= 1 && (isOk(r) || r[0] === 0xaa), s.timeout);
        await this._write(s.data, s.bulk ? (a, b) => onProgress && onProgress(a / b) : null);
        if (!waiter) continue;
        const r = await waiter;
        if (s.reply === 'status') {
          if (!r) { if (s.required) throw new Error('La impresora no responde. ¿Está encendida y cerca?'); continue; }
          const problems = describeStatus(r[0]);
          if (problems.length) throw new Error(problems.join('. ') + '.');
        } else if (s.reply === 'ok') {
          if (s.required && !(r && isOk(r))) {
            throw new Error(r ? `La impresora rechazó «${s.label}».` : `Sin respuesta al paso «${s.label}».`);
          }
        } else if (s.reply === 'final') {
          if (!r) throw new Error('La impresora no confirmó el final de la hoja.');
        }
      }
    } finally {
      this.busy = false;
    }
  }

  async feed(dots = 96) { await this._write(CMD.lineFeed(dots)); }
  async retract(dots = 96) { await this._write(CMD.reverseFeed(dots)); }
}
