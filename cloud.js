// السحابة (Firebase Firestore): نسخة ثانية من كل شيء، ومزامنة بين الأجهزة
import { firebaseConfig } from './firebase-config.js';

const FB = 'https://www.gstatic.com/firebasejs/10.12.2/';
export const cloudEnabled = !!(firebaseConfig && firebaseConfig.apiKey);
let cloud = null, loading = null;

export function initCloud() {
  if (!cloudEnabled || !navigator.onLine) return Promise.resolve(cloud);
  if (cloud) return Promise.resolve(cloud);
  if (!loading) loading = (async () => {
    try {
      const [a, au, fs] = await Promise.all([
        import(FB + 'firebase-app.js'), import(FB + 'firebase-auth.js'), import(FB + 'firebase-firestore.js')]);
      const app = a.getApps().length ? a.getApp() : a.initializeApp(firebaseConfig);
      const auth = au.getAuth(app);
      await auth.authStateReady?.();
      if (!auth.currentUser) await au.signInAnonymously(auth);
      cloud = { db: fs.getFirestore(app), fs };
      return cloud;
    } catch (e) {
      console.warn('cloud init failed', e);
      return null;
    } finally { loading = null; }
  })();
  return loading;
}

const blobToDataURL = b => new Promise((res, rej) => {
  const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(b);
});
export const dataURLToBlob = async u => (await fetch(u)).blob();
const ref = (...p) => cloud.fs.doc(cloud.db, ...p);

export const cloudApi = {
  async getUser(uid) { const s = await cloud.fs.getDoc(ref('users', uid)); return s.exists() ? s.data() : null; },
  async putUser(u) {
    await cloud.fs.setDoc(ref('users', u.uid), { name: u.name, email: u.email, phone: u.phone, createdAt: u.createdAt }, { merge: true });
  },
  async putPhoto(p, withImage) {
    if (withImage && p.full) await cloud.fs.setDoc(ref('users', p.uid, 'images', p.id), { data: await blobToDataURL(p.full) });
    await cloud.fs.setDoc(ref('users', p.uid, 'photos', p.id), {
      date: p.date, ym: p.ym, createdAt: p.createdAt, deleted: false, ver: p.ver || 0, rev: p.rev || 0,
      thumb: await blobToDataURL(p.thumb),
      ocr: p.ocr || '', ocrNote: p.ocrNote || '',
      supplier: p.supplier || '', invoiceNo: p.invoiceNo || '', invoiceDate: p.invoiceDate || '', total: p.total || '',
      items: p.items || [],
      updatedAt: cloud.fs.serverTimestamp(),
    });
  },
  async deletePhoto(p) {
    // حذف "ناعم" للبيانات حتى تعرف الأجهزة الأخرى بالحذف، وحذف كامل للصورة
    await cloud.fs.setDoc(ref('users', p.uid, 'photos', p.id), { deleted: true, updatedAt: cloud.fs.serverTimestamp() });
    await cloud.fs.deleteDoc(ref('users', p.uid, 'images', p.id));
  },
  async changesSince(uid, sinceMillis) {
    const { collection, query, where, getDocs, Timestamp } = cloud.fs;
    const s = await getDocs(query(collection(cloud.db, 'users', uid, 'photos'), where('updatedAt', '>', Timestamp.fromMillis(sinceMillis))));
    let max = sinceMillis;
    const docs = s.docs.map(d => {
      const v = d.data(); const t = v.updatedAt?.toMillis?.() || 0;
      if (t > max) max = t;
      return { id: d.id, ...v };
    });
    return { docs, max };
  },
  async getFull(uid, id) {
    const s = await cloud.fs.getDoc(ref('users', uid, 'images', id));
    return s.exists() ? dataURLToBlob(s.data().data) : null;
  },
};
