// قاعدة البيانات على الهاتف (IndexedDB): سريعة وتعمل بدون إنترنت
let dbPromise;
export function openDB() {
  if (!dbPromise) dbPromise = new Promise((res, rej) => {
    const r = indexedDB.open('sales-archive', 3);
    r.onupgradeneeded = e => {
      const d = r.result;
      if (e.oldVersion < 1) {
        d.createObjectStore('users', { keyPath: 'uid' });
        const p = d.createObjectStore('photos', { keyPath: 'id' });
        p.createIndex('ym', ['uid', 'ym']);
        p.createIndex('date', ['uid', 'date']);
        p.createIndex('pending', ['uid', 'pending']);
      }
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'k' });
      // أُزيلت القراءة الذكية والمواد (الإصدار 3): الصور نفسها لا تُمس
      if (d.objectStoreNames.contains('items')) d.deleteObjectStore('items');
      const ps = r.transaction.objectStore('photos');
      if (ps.indexNames.contains('ocr')) ps.deleteIndex('ocr');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbPromise;
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function os(name) { return (await openDB()).transaction(name).objectStore(name); }
function done(t) { return new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = t.onabort = () => rej(t.error); }); }

export const idb = {
  get: async (s, k) => req((await os(s)).get(k)),
  byIndex: async (s, i, q) => req((await os(s)).index(i).getAll(q)),
  async put(s, ...vals) {
    const t = (await openDB()).transaction(s, 'readwrite');
    vals.forEach(v => t.objectStore(s).put(v));
    return done(t);
  },
  async del(s, k) {
    const t = (await openDB()).transaction(s, 'readwrite');
    t.objectStore(s).delete(k);
    return done(t);
  },
};

export async function getMeta(k, def = null) { const r = await idb.get('meta', k); return r ? r.v : def; }
export function setMeta(k, v) { return idb.put('meta', { k, v }); }

export const savePhoto = p => idb.put('photos', p);
export const removePhoto = id => idb.del('photos', id);
