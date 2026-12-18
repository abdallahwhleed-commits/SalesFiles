// قاعدة البيانات على الهاتف (IndexedDB): سريعة وتعمل بدون إنترنت
let dbPromise;
export function openDB() {
  if (!dbPromise) dbPromise = new Promise((res, rej) => {
    const r = indexedDB.open('sales-archive', 2);
    r.onupgradeneeded = e => {
      const d = r.result;
      if (e.oldVersion < 1) {
        d.createObjectStore('users', { keyPath: 'uid' });
        const p = d.createObjectStore('photos', { keyPath: 'id' });
        p.createIndex('ym', ['uid', 'ym']);
        p.createIndex('date', ['uid', 'date']);
        p.createIndex('pending', ['uid', 'pending']);
      }
      if (e.oldVersion < 2) {
        r.transaction.objectStore('photos').createIndex('ocr', ['uid', 'ocr']);
        const it = d.createObjectStore('items', { keyPath: 'id' });
        it.createIndex('uid', 'uid');
        it.createIndex('photo', 'photoId');
        d.createObjectStore('meta', { keyPath: 'k' });
      }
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

/* ---------- تطبيع أسماء المواد للبحث ---------- */
export function normText(s) {
  return String(s || '').toLowerCase()
    .replace(/[٠-٩]/g, d => d.charCodeAt(0) - 0x0660)
    .replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[ًٌٍَُِّْـ]/g, '');
}
export const matKey = s => normText(s).replace(/[^\p{L}\p{N}]+/gu, '');

/* حفظ صورة القائمة مع تحديث فهرس المواد في نفس العملية */
export async function savePhoto(p) {
  const t = (await openDB()).transaction(['photos', 'items'], 'readwrite');
  const ps = t.objectStore('photos'), is = t.objectStore('items');
  ps.put(p);
  const keys = await req(is.index('photo').getAllKeys(p.id));
  keys.forEach(k => is.delete(k));
  if (!p.deleted && Array.isArray(p.items)) {
    p.items.forEach((it, i) => {
      if (!it.name) return;
      is.put({
        id: `${p.id}#${i}`, uid: p.uid, photoId: p.id, key: matKey(it.name), name: it.name,
        qty: it.quantity || '', bonus: it.bonus || '', price: it.price || '',
        date: p.date, ym: p.ym, supplier: p.supplier || '', invoiceNo: p.invoiceNo || '',
      });
    });
  }
  await done(t);
}

export async function removePhoto(id) {
  const t = (await openDB()).transaction(['photos', 'items'], 'readwrite');
  t.objectStore('photos').delete(id);
  const is = t.objectStore('items');
  const keys = await req(is.index('photo').getAllKeys(id));
  keys.forEach(k => is.delete(k));
  await done(t);
}
