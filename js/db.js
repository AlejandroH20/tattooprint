// Guardado local (IndexedDB) de diseños y clientes. Nada sale del dispositivo.
const DB_NAME = 'tattooprint';
const STORE = 'designs';
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const s = db.createObjectStore(STORE, { keyPath: 'id' });
        s.createIndex('updatedAt', 'updatedAt');
      }
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbp;
}

function tx(mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const s = t.objectStore(STORE);
    const out = fn(s);
    t.oncomplete = () => resolve(out && out.result !== undefined ? out.result : out);
    t.onerror = () => reject(t.error);
  }));
}

export const db = {
  put: (rec) => tx('readwrite', (s) => s.put(rec)),
  get: (id) => tx('readonly', (s) => s.get(id)),
  del: (id) => tx('readwrite', (s) => s.delete(id)),
  all: () => tx('readonly', (s) => s.getAll()),
  clear: () => tx('readwrite', (s) => s.clear()),
};

export function blobToDataUrl(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result); r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });
}

export async function dataUrlToBlob(url) {
  const r = await fetch(url);
  return r.blob();
}

/** Copia de seguridad completa en un único archivo JSON. */
export async function exportBackup() {
  const recs = await db.all();
  const out = [];
  for (const r of recs) {
    const c = structuredClone({ ...r, single: undefined, multi: undefined });
    if (r.single) c.single = { ...r.single, sourceBlob: await blobToDataUrl(r.single.sourceBlob) };
    if (r.multi) {
      c.multi = { ...r.multi, items: [] };
      for (const it of r.multi.items) c.multi.items.push({ ...it, sourceBlob: await blobToDataUrl(it.sourceBlob) });
    }
    out.push(c);
  }
  return new Blob([JSON.stringify({ app: 'TattooPrint', version: 1, exportedAt: new Date().toISOString(), designs: out })], { type: 'application/json' });
}

export async function importBackup(file) {
  const data = JSON.parse(await file.text());
  if (!data || data.app !== 'TattooPrint' || !Array.isArray(data.designs)) throw new Error('El archivo no es una copia de TattooPrint.');
  let n = 0;
  for (const r of data.designs) {
    if (r.single) r.single.sourceBlob = await dataUrlToBlob(r.single.sourceBlob);
    if (r.multi) for (const it of r.multi.items) it.sourceBlob = await dataUrlToBlob(it.sourceBlob);
    await db.put(r); n++;
  }
  return n;
}
