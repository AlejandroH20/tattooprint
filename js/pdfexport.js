// Genera un PDF tamaño carta con una página por hoja, a tamaño real.
import { zlibCompress } from './zlib.js';
import { packRows, PRINTER } from './printer.js';

const enc = new TextEncoder();

export function sheetsToPdf(sheets) {
  const PAGE_W = 612, PAGE_H = 792; // carta en puntos PDF
  const ptPerDot = 72 / PRINTER.dpi;
  const objs = []; // [num] = Uint8Array
  const add = (parts) => { objs.push(parts); return objs.length; };
  const catalogNum = 1, pagesNum = 2;
  objs.push(null, null);
  const pageNums = [];
  for (const s of sheets) {
    const wb = (s.width + 7) >> 3;
    const packed = packRows(s.bits, s.width, s.height);
    const z = zlibCompress(packed, 15, 16);
    const imgNum = add([enc.encode(`<< /Type /XObject /Subtype /Image /Width ${wb * 8} /Height ${s.height} /ColorSpace /DeviceGray /BitsPerComponent 1 /Decode [1 0] /Filter /FlateDecode /Length ${z.length} >>\nstream\n`), z, enc.encode('\nendstream')]);
    const w = wb * 8 * ptPerDot, h = s.height * ptPerDot;
    const x = (PAGE_W - PRINTER.widthDots * ptPerDot) / 2;
    const y = PAGE_H - 13.3 - h; // ~4,7 mm de margen superior
    const content = enc.encode(`q ${w.toFixed(3)} 0 0 ${h.toFixed(3)} ${x.toFixed(3)} ${y.toFixed(3)} cm /Im0 Do Q`);
    const contNum = add([enc.encode(`<< /Length ${content.length} >>\nstream\n`), content, enc.encode('\nendstream')]);
    const pageNum = add([enc.encode(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /XObject << /Im0 ${imgNum} 0 R >> >> /Contents ${contNum} 0 R >>`)]);
    pageNums.push(pageNum);
  }
  objs[catalogNum - 1] = [enc.encode(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`)];
  objs[pagesNum - 1] = [enc.encode(`<< /Type /Pages /Kids [${pageNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageNums.length} >>`)];

  const chunks = [enc.encode('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n')];
  let offset = chunks[0].length;
  const offsets = [];
  objs.forEach((parts, k) => {
    offsets.push(offset);
    const head = enc.encode(`${k + 1} 0 obj\n`), tail = enc.encode('\nendobj\n');
    chunks.push(head); offset += head.length;
    for (const p of parts) { chunks.push(p); offset += p.length; }
    chunks.push(tail); offset += tail.length;
  });
  const xref = [`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`];
  for (const o of offsets) xref.push(String(o).padStart(10, '0') + ' 00000 n \n');
  xref.push(`trailer\n<< /Size ${objs.length + 1} /Root ${catalogNum} 0 R >>\nstartxref\n${offset}\n%%EOF\n`);
  chunks.push(enc.encode(xref.join('')));
  return new Blob(chunks, { type: 'application/pdf' });
}
