// السحابة (Firebase Firestore): نسخة ثانية من كل شيء، ومزامنة بين الأجهزة
const FB = 'https://www.gstatic.com/firebasejs/10.12.2/';

/* قراءة الإعدادات من firebase-config.js كنص (وليس كملف JavaScript):
   يقبل أي صيغة يلصقها المستخدم — كود Firebase كاملاً مع <script> و import،
   أو الكائن وحده، أو JSON — ويستخرج المفاتيح المطلوبة فقط. */
const CONFIG_KEYS = ['apiKey', 'authDomain', 'projectId', 'storageBucket', 'messagingSenderId', 'appId', 'measurementId'];
export function parseFirebaseConfig(text) {
  const t = String(text || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')               // تعليقات /* */
    .replace(/(^|[^:"'`])\/\/.*$/gm, '$1');          // تعليقات // (بدون لمس https://)
  const cfg = {};
  for (const k of CONFIG_KEYS) {
    const m = t.match(new RegExp(`["']?\\b${k}\\b["']?\\s*:\\s*(["'\`])([^"'\`]+)\\1`));
    if (m) cfg[k] = m[2].trim();
  }
  return cfg.apiKey && cfg.projectId && cfg.appId ? cfg : null;
}
async function loadConfig() {
  try {
    const res = await fetch(new URL('./firebase-config.js', import.meta.url));
    if (!res.ok) return null;
    const cfg = parseFirebaseConfig(await res.text());
    if (!cfg) console.warn('firebase-config.js: لم يتم العثور على apiKey و projectId و appId — البرنامج يعمل على الهاتف فقط');
    return cfg;
  } catch { return null; }
}
const firebaseConfig = await loadConfig();
export const cloudEnabled = !!firebaseConfig;
let cloud = null, loading = null;
export let cloudError = '';      // رمز آخر خطأ في الاتصال (لعرض سبب واضح للمستخدم)
/* أخطاء إعداد المشروع في Firebase Console (وليست مشكلة إنترنت) */
export function cloudSetupHint() {
  if (['auth/configuration-not-found', 'auth/admin-restricted-operation', 'auth/operation-not-allowed'].includes(cloudError))
    return 'فعّل الدخول المجهول (Anonymous) في Firebase Authentication';
  if (['auth/api-key-not-valid', 'auth/invalid-api-key'].some(c => cloudError.startsWith(c)))
    return 'إعدادات Firebase غير صحيحة (apiKey)';
  if (cloudError === 'permission-denied') return 'انشر قواعد Firestore (firestore.rules)';
  if (cloudError === 'not-found') return 'أنشئ قاعدة Firestore في المشروع';
  return '';
}
export const noteCloudError = e => { cloudError = e?.code || cloudError; };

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
      cloudError = '';
      return cloud;
    } catch (e) {
      console.warn('cloud init failed', e);
      cloudError = e?.code || '';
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
  /* image: النسخة المضغوطة (Blob) عند تغيّر الصورة، أو null لتحديث البيانات فقط */
  async putPhoto(p, image) {
    if (image) await putImage(p, image);
    await cloud.fs.setDoc(ref('users', p.uid, 'photos', p.id), {
      date: p.date, ym: p.ym, createdAt: p.createdAt, deleted: false, ver: p.ver || 0, rev: p.rev || 0,
      thumb: p.thumb ? await blobToDataURL(p.thumb) : '',
      updatedAt: cloud.fs.serverTimestamp(),
    });
  },
  async deletePhoto(p) {
    // حذف "ناعم" للبيانات حتى تعرف الأجهزة الأخرى بالحذف، وحذف كامل للصورة
    await cloud.fs.setDoc(ref('users', p.uid, 'photos', p.id), { deleted: true, updatedAt: cloud.fs.serverTimestamp() });
    await deleteImage(p.uid, p.id);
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
    if (!s.exists()) return null;
    const m = s.data();
    return m.d ? new Blob([m.d.toUint8Array()], { type: m.type || 'image/jpeg' }) : null;
  },
};

/* الصورة المضغوطة تُخزَّن داخل Firestore نفسه (بدون Firebase Storage)
   كبيانات ثنائية في مستند واحد: users/{uid}/images/{id} */
async function putImage(p, image) {
  const u8 = new Uint8Array(await image.arrayBuffer());
  await cloud.fs.setDoc(ref('users', p.uid, 'images', p.id), {
    d: cloud.fs.Bytes.fromUint8Array(u8), size: u8.length, type: image.type || 'image/jpeg', ver: p.ver || 0,
  });
}
const deleteImage = (uid, id) => cloud.fs.deleteDoc(ref('users', uid, 'images', id));
