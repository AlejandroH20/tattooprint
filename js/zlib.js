// Compresor zlib (deflate) con ventana pequeña.
// La impresora espera zlib con ventana de 1024 bytes (wbits = 10), así que
// ninguna referencia puede mirar más de 1024 bytes atrás.

const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];

// Tablas de búsqueda longitud -> código
const LEN_CODE = new Uint16Array(259);
for (let c = 0; c < 29; c++) {
  const end = c === 28 ? 258 : LEN_BASE[c] + (1 << LEN_EXTRA[c]) - 1;
  for (let l = LEN_BASE[c]; l <= end && l <= 258; l++) LEN_CODE[l] = c;
}
LEN_CODE[258] = 28;

function distCode(d) {
  let c = 0;
  while (c < 29 && DIST_BASE[c + 1] <= d) c++;
  return c;
}
const DIST_CODE = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) DIST_CODE[d] = distCode(d);

class BitWriter {
  constructor(size) {
    this.buf = new Uint8Array(Math.max(1024, size));
    this.pos = 0; this.bit = 0; this.acc = 0;
  }
  ensure(n) {
    if (this.pos + n >= this.buf.length) {
      const nb = new Uint8Array(this.buf.length * 2 + n);
      nb.set(this.buf); this.buf = nb;
    }
  }
  // escribe bits LSB primero
  bits(value, count) {
    this.acc |= value << this.bit;
    this.bit += count;
    while (this.bit >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc >>>= 8; this.bit -= 8;
    }
  }
  // escribe un código Huffman (MSB primero)
  code(value, count) {
    let rev = 0;
    for (let i = 0; i < count; i++) { rev = (rev << 1) | (value & 1); value >>= 1; }
    this.bits(rev, count);
  }
  flush() {
    if (this.bit > 0) { this.ensure(1); this.buf[this.pos++] = this.acc & 0xff; this.acc = 0; this.bit = 0; }
  }
  byte(b) { this.flush(); this.ensure(1); this.buf[this.pos++] = b; }
  result() { this.flush(); return this.buf.slice(0, this.pos); }
}

function litCode(w, sym) {
  if (sym < 144) w.code(0x30 + sym, 8);
  else if (sym < 256) w.code(0x190 + sym - 144, 9);
  else if (sym < 280) w.code(sym - 256, 7);
  else w.code(0xc0 + sym - 280, 8);
}

function adler32(data) {
  let a = 1, b = 0;
  const n = data.length;
  let i = 0;
  while (i < n) {
    const end = Math.min(i + 3800, n);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * Comprime con formato zlib. windowBits entre 8 y 15 (por defecto 10).
 */
export function zlibCompress(data, windowBits = 10, maxChain = 48) {
  const win = 1 << windowBits;
  const n = data.length;
  const w = new BitWriter((n >> 2) + 64);
  // Cabecera: CM=8, CINFO=windowBits-8
  const cmf = ((windowBits - 8) << 4) | 8;
  let flg = 0;
  flg = 31 - ((cmf * 256) % 31);
  if (flg === 31) flg = 0;
  w.byte(cmf); w.byte(flg);

  w.bits(1, 1); // BFINAL
  w.bits(1, 2); // BTYPE = 01 (Huffman fijo)

  const HBITS = 15, HSIZE = 1 << HBITS, HMASK = HSIZE - 1;
  const head = new Int32Array(HSIZE).fill(-1);
  const prev = new Int32Array(win);
  const hash = (i) => ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HMASK;
  const insert = (i) => {
    if (i + 2 >= n) return;
    const h = hash(i);
    prev[i & (win - 1)] = head[h];
    head[h] = i;
  };

  let i = 0;
  while (i < n) {
    let bestLen = 0, bestDist = 0;
    if (i + 2 < n) {
      const maxLen = Math.min(258, n - i);
      // atajo para rachas (muy comunes en mapas de bits): distancia 1
      if (i > 0 && data[i - 1] === data[i] && data[i] === data[i + 1] && data[i] === data[i + 2]) {
        let l = 3;
        while (l < maxLen && data[i + l] === data[i - 1]) l++;
        bestLen = l; bestDist = 1;
      }
      if (bestLen < maxLen) {
        let cand = head[hash(i)];
        let chain = maxChain;
        const minPos = i - win + 1;
        while (cand >= 0 && cand >= minPos && chain-- > 0) {
          if (data[cand + bestLen] === data[i + bestLen] && data[cand] === data[i]) {
            let l = 0;
            while (l < maxLen && data[cand + l] === data[i + l]) l++;
            if (l > bestLen) { bestLen = l; bestDist = i - cand; if (l >= maxLen) break; }
          }
          const p = prev[cand & (win - 1)];
          if (p >= cand) break;
          cand = p;
        }
      }
    }
    if (bestLen >= 3 && bestDist <= win - 0 && bestDist >= 1) {
      const lc = LEN_CODE[bestLen];
      litCode(w, 257 + lc);
      if (LEN_EXTRA[lc]) w.bits(bestLen - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = DIST_CODE[bestDist];
      w.code(dc, 5);
      if (DIST_EXTRA[dc]) w.bits(bestDist - DIST_BASE[dc], DIST_EXTRA[dc]);
      const end = i + bestLen;
      for (; i < end; i++) insert(i);
    } else {
      litCode(w, data[i]);
      insert(i);
      i++;
    }
  }
  litCode(w, 256); // fin de bloque
  const ad = adler32(data);
  w.byte((ad >>> 24) & 0xff); w.byte((ad >>> 16) & 0xff); w.byte((ad >>> 8) & 0xff); w.byte(ad & 0xff);
  return w.result();
}

export { adler32 };
