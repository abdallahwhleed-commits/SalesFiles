import { sha256hex } from './sha256.js';
import { firebaseConfig } from './firebase-config.js';

/* =========================================================
   أدوات عامة
   ========================================================= */
const $ = s => document.querySelector(s);
const MONTHS = ['كانون الثاني', 'شباط', 'آذار', 'نيسان', 'أيار', 'حزيران',
  'تموز', 'آب', 'أيلول', 'تشرين الأول', 'تشرين الثاني', 'كانون الأول'];
const WEEKDAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
const pad = n => String(n).padStart(2, '0');
const isoOf = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayISO = () => isoOf(new Date());
const toLatinDigits = s => String(s)
  .replace(/[٠-٩]/g, d => d.charCodeAt(0) - 0x0660)
  .replace(/[۰-۹]/g, d => d.charCodeAt(0) - 0x06F0);
const fmtDate = iso => { const [y, m, d] = iso.split('-'); return `${+d}/${+m}/${y}`; };
const weekday = iso => { const [y, m, d] = iso.split('-').map(Number); return WEEKDAYS[new Date(y, m - 1, d).getDay()]; };
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

function parseUserDate(text) {
  const t = toLatinDigits(text).trim();
  let m = t.match(/^(\d{1,2})\s*[\/\-.\s]\s*(\d{1,2})\s*[\/\-.\s]\s*(\d{2,4})$/);
  let d, mo, y;
  if (m) { d = +m[1]; mo = +m[2]; y = +m[3]; }
  else if ((m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else return null;
  if (y < 100) y += 2000;
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return isoOf(dt);
}

let toastTimer;
function toast(msg, ms = 2200) {
  const el = $('#toast');
  el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

const blobToDataURL = b => new Promise((res, rej) => {
  const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(b);
});
const dataURLToBlob = async u => (await fetch(u)).blob();

/* =========================================================
   قاعدة البيانات على الهاتف (IndexedDB) — سريعة وتعمل بدون إنترنت
   ========================================================= */
let dbPromise;
function openDB() {
  if (!dbPromise) dbPromise = new Promise((res, rej) => {
    const r = indexedDB.open('sales-archive', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('users', { keyPath: 'uid' });
      const p = d.createObjectStore('photos', { keyPath: 'id' });
      p.createIndex('ym', ['uid', 'ym']);
      p.createIndex('date', ['uid', 'date']);
      p.createIndex('pending', ['uid', 'pending']);
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbPromise;
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function os(name, mode = 'readonly') { return (await openDB()).transaction(name, mode).objectStore(name); }
const idb = {
  get: async (s, k) => req((await os(s)).get(k)),
  byIndex: async (s, i, q) => req((await os(s)).index(i).getAll(q)),
  async put(s, ...vals) {
    const d = await openDB();
    return new Promise((res, rej) => {
      const t = d.transaction(s, 'readwrite');
      vals.forEach(v => t.objectStore(s).put(v));
      t.oncomplete = () => res(); t.onerror = t.onabort = () => rej(t.error);
    });
  },
  async del(s, k) {
    const d = await openDB();
    return new Promise((res, rej) => {
      const t = d.transaction(s, 'readwrite');
      t.objectStore(s).delete(k);
      t.oncomplete = () => res(); t.onerror = t.onabort = () => rej(t.error);
    });
  },
};

/* =========================================================
   السحابة (Firebase Firestore) — نسخة على الإنترنت
   ========================================================= */
const FB = 'https://www.gstatic.com/firebasejs/10.12.2/';
let cloud = null;          // { db, fs }
let cloudLoading = null;
const cloudEnabled = !!(firebaseConfig && firebaseConfig.apiKey);

function initCloud() {
  if (!cloudEnabled) return Promise.resolve(null);
  if (cloud) return Promise.resolve(cloud);
  if (!navigator.onLine) return Promise.resolve(null);
  if (!cloudLoading) cloudLoading = (async () => {
    try {
      const [a, au, fs] = await Promise.all([
        import(FB + 'firebase-app.js'), import(FB + 'firebase-auth.js'), import(FB + 'firebase-firestore.js')]);
      const app = a.getApps().length ? a.getApp() : a.initializeApp(firebaseConfig);
      const auth = au.getAuth(app);
      if (!auth.currentUser) await au.signInAnonymously(auth);
      cloud = { db: fs.getFirestore(app), fs };
      return cloud;
    } catch (e) {
      console.warn('cloud init failed', e);
      return null;
    } finally { cloudLoading = null; }
  })();
  return cloudLoading;
}

const cDoc = (...path) => cloud.fs.doc(cloud.db, ...path);
const cloudApi = {
  async getUser(uid) { const s = await cloud.fs.getDoc(cDoc('users', uid)); return s.exists() ? s.data() : null; },
  async putUser(u) {
    await cloud.fs.setDoc(cDoc('users', u.uid), { name: u.name, email: u.email, phone: u.phone, createdAt: u.createdAt }, { merge: true });
  },
  async putPhoto(p) {
    if (p.full) await cloud.fs.setDoc(cDoc('users', p.uid, 'images', p.id), { data: await blobToDataURL(p.full) });
    await cloud.fs.setDoc(cDoc('users', p.uid, 'photos', p.id), {
      date: p.date, ym: p.ym, createdAt: p.createdAt, note: p.note || '',
      thumb: await blobToDataURL(p.thumb),
    });
  },
  async deletePhoto(p) {
    await cloud.fs.deleteDoc(cDoc('users', p.uid, 'photos', p.id));
    await cloud.fs.deleteDoc(cDoc('users', p.uid, 'images', p.id));
  },
  async listMonth(uid, ym) {
    const { collection, query, where, getDocs } = cloud.fs;
    const s = await getDocs(query(collection(cloud.db, 'users', uid, 'photos'), where('ym', '==', ym)));
    return s.docs.map(d => ({ id: d.id, ...d.data() }));
  },
  async listAll(uid) {
    const { collection, getDocs } = cloud.fs;
    const s = await getDocs(collection(cloud.db, 'users', uid, 'photos'));
    return s.docs.map(d => ({ id: d.id, ...d.data() }));
  },
  async getFull(uid, id) {
    const s = await cloud.fs.getDoc(cDoc('users', uid, 'images', id));
    return s.exists() ? dataURLToBlob(s.data().data) : null;
  },
};

/* =========================================================
   الحساب: الاسم + الإيميل + الهاتف
   ========================================================= */
const normName = s => s.trim().replace(/\s+/g, ' ').toLowerCase();
const normEmail = s => toLatinDigits(s).trim().toLowerCase();
function phoneKey(s) {
  const digits = toLatinDigits(s).replace(/\D/g, '');
  return digits.length > 9 ? digits.slice(-9) : digits;   // 07701234567 و +9647701234567 نفس الحساب
}
const makeUid = (email, phone) => sha256hex(`sales-archive|${normEmail(email)}|${phoneKey(phone)}`).slice(0, 40);

let user = null;

async function login(name, email, phone) {
  const uid = makeUid(email, phone);
  let u = await idb.get('users', uid);
  if (!u && cloudEnabled) {
    const c = await initCloud();
    if (c) {
      const remote = await cloudApi.getUser(uid);
      if (remote) u = { uid, ...remote, synced: 1 };
    }
  }
  if (u) {
    if (normName(u.name) !== normName(name)) throw new Error('الاسم لا يطابق الاسم المسجّل بهذا الإيميل والرقم.');
    await idb.put('users', u);
  } else {
    u = { uid, name: name.trim(), email: normEmail(email), phone: toLatinDigits(phone).trim(), createdAt: Date.now(), synced: 0 };
    await idb.put('users', u);
  }
  localStorage.setItem('sales-archive-session', uid);
  return u;
}

/* =========================================================
   معالجة الصور: تصغير وضغط (سرعة + مساحة أقل) مع بقاء الكتابة واضحة
   ========================================================= */
async function loadImage(file) {
  if ('createImageBitmap' in window) {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { /* fallback */ }
  }
  const url = URL.createObjectURL(file);
  try {
    return await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
  } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
}
function encode(src, max, q) {
  const w = src.width, h = src.height, s = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * s); c.height = Math.round(h * s);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return new Promise(r => c.toBlob(r, 'image/jpeg', q));
}
async function processImage(file) {
  const img = await loadImage(file);
  let max = 2000, q = 0.75;
  let full = await encode(img, max, q);
  // حد Firestore للمستند الواحد 1MB، فنبقي الصورة تحت ~680KB
  while (full.size > 680_000 && max > 1000) {
    if (q > 0.55) q -= 0.08; else max -= 250;
    full = await encode(img, max, q);
  }
  const thumb = await encode(img, 360, 0.6);
  img.close?.();
  return { full, thumb };
}

/* =========================================================
   الصور
   ========================================================= */
async function addPhotos(files, date) {
  if (!files.length) return;
  const n = files.length;
  toast(n > 1 ? `جاري حفظ ${n} صور…` : 'جاري الحفظ…', 60000);
  let base = Date.now();
  for (const f of files) {
    try {
      const { full, thumb } = await processImage(f);
      await idb.put('photos', {
        id: newId(), uid: user.uid, date, ym: date.slice(0, 7),
        createdAt: base++, note: '', full, thumb, pending: 1, deleted: 0,
      });
    } catch (e) {
      console.error(e);
      toast('تعذر قراءة إحدى الصور');
    }
  }
  toast(n > 1 ? `تم حفظ ${n} صور بتاريخ ${fmtDate(date)}` : `تم الحفظ بتاريخ ${fmtDate(date)}`);
  state.year = +date.slice(0, 4);
  state.month = +date.slice(5, 7);
  state.day = null;
  await render();
  sync();
}

async function photosOfMonth(year, month) {
  const all = await idb.byIndex('photos', 'ym', [user.uid, `${year}-${pad(month)}`]);
  return all.filter(p => !p.deleted);
}
async function yearCounts(year) {
  const all = await idb.byIndex('photos', 'ym',
    IDBKeyRange.bound([user.uid, `${year}-01`], [user.uid, `${year}-12`]));
  const c = Array(13).fill(0);
  for (const p of all) if (!p.deleted) c[+p.ym.slice(5, 7)]++;
  return c;
}

/* دمج ما في السحابة لشهر معيّن مع الهاتف (مرة واحدة لكل شهر في كل تشغيل) */
const pulled = new Set();
async function pullMonth(ym, force = false) {
  if (!cloudEnabled || (!force && pulled.has(ym))) return false;
  const c = await initCloud(); if (!c) return false;
  let remote;
  try { remote = await cloudApi.listMonth(user.uid, ym); } catch (e) { console.warn(e); return false; }
  pulled.add(ym);
  return mergeRemote(remote, ym);
}
async function mergeRemote(remote, ym) {
  const local = ym
    ? await idb.byIndex('photos', 'ym', [user.uid, ym])
    : await idb.byIndex('photos', 'ym', IDBKeyRange.bound([user.uid, ''], [user.uid, '\uffff']));
  const localById = new Map(local.map(p => [p.id, p]));
  const remoteIds = new Set();
  const toPut = [];
  for (const r of remote) {
    remoteIds.add(r.id);
    const l = localById.get(r.id);
    if (l && l.pending) continue;                       // تعديل محلي لم يُرفع بعد — المحلي أحدث
    if (l && l.date === r.date) continue;               // موجود ومطابق
    toPut.push({
      id: r.id, uid: user.uid, date: r.date, ym: r.ym, createdAt: r.createdAt, note: r.note || '',
      thumb: await dataURLToBlob(r.thumb), full: l ? l.full : null, pending: 0, deleted: 0,
    });
  }
  if (toPut.length) await idb.put('photos', ...toPut);
  // حُذفت من جهاز آخر
  let removed = 0;
  for (const l of local) {
    if (!l.pending && !remoteIds.has(l.id)) { await idb.del('photos', l.id); removed++; }
  }
  return toPut.length > 0 || removed > 0;
}

async function getFull(p) {
  if (p.full) return p.full;
  const c = await initCloud(); if (!c) return null;
  const full = await cloudApi.getFull(p.uid, p.id);
  if (full) {
    const fresh = await idb.get('photos', p.id);
    if (fresh) { fresh.full = full; await idb.put('photos', fresh); }
    p.full = full;
  }
  return full;
}

/* =========================================================
   المزامنة: رفع كل ما لم يُرفع بعد
   ========================================================= */
let syncing = false, syncAgain = false, syncError = false;
async function sync() {
  if (!user) return;
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  try {
    if (!cloudEnabled || !navigator.onLine) return;
    const c = await initCloud();
    if (!c) { syncError = true; return; }
    syncError = false;
    if (!user.synced) {
      await cloudApi.putUser(user);
      user.synced = 1; await idb.put('users', user);
    }
    const pend = await idb.byIndex('photos', 'pending', [user.uid, 1]);
    pend.sort((a, b) => a.createdAt - b.createdAt);
    for (const p of pend) {
      updateStatus(pend.length);
      try {
        if (p.deleted) { await cloudApi.deletePhoto(p); await idb.del('photos', p.id); }
        else {
          await cloudApi.putPhoto(p);
          const fresh = await idb.get('photos', p.id);
          // لا نلغي علامة الرفع إذا تغيّرت الصورة أثناء الرفع
          if (fresh && fresh.date === p.date && !fresh.deleted) { fresh.pending = 0; await idb.put('photos', fresh); }
        }
      } catch (e) { console.warn('sync item failed', e); syncError = true; break; }
    }
    if (!syncError) refreshPendingBadges();
  } catch (e) {
    console.warn(e); syncError = true;
  } finally {
    syncing = false;
    updateStatus();
    if (syncAgain) { syncAgain = false; sync(); }
  }
}

async function pendingCount() {
  if (!user) return 0;
  return (await idb.byIndex('photos', 'pending', [user.uid, 1])).length;
}
async function updateStatus(n) {
  const el = $('#syncStatus');
  if (n === undefined) n = await pendingCount();
  el.className = 'sync';
  if (!cloudEnabled) { el.textContent = 'محفوظ على الهاتف'; el.classList.add('off'); return; }
  if (!navigator.onLine) { el.textContent = n ? `بدون إنترنت • ${n} بانتظار الرفع` : 'بدون إنترنت • محفوظ على الهاتف'; el.classList.add('off'); return; }
  if (syncing && n) { el.textContent = `جاري الرفع… (${n})`; el.classList.add('pending'); return; }
  if (syncError) { el.textContent = n ? `تعذّر الرفع • ${n} محفوظة على الهاتف` : 'تعذّر الاتصال بالسحابة'; el.classList.add('err'); return; }
  if (n) { el.textContent = `${n} بانتظار الرفع`; el.classList.add('pending'); return; }
  el.textContent = 'محفوظ على الهاتف والسحابة';
}
function refreshPendingBadges() {
  // إزالة نقطة "بانتظار الرفع" من الصور المعروضة بدون إعادة رسم كاملة
  idb.byIndex('photos', 'pending', [user.uid, 1]).then(list => {
    const ids = new Set(list.map(p => p.id));
    document.querySelectorAll('.thumb.pending').forEach(t => { if (!ids.has(t.dataset.id)) t.classList.remove('pending'); });
  });
}

/* =========================================================
   الواجهة
   ========================================================= */
const state = { year: new Date().getFullYear(), month: new Date().getMonth() + 1, day: null, items: [] };
let objectURLs = [];

function show(screen) {
  $('#login').hidden = screen !== 'login';
  $('#app').hidden = screen !== 'app';
}

async function render() {
  $('#yearLabel').textContent = state.year;
  await renderMonths();
  await renderList();
}

async function renderMonths() {
  const counts = await yearCounts(state.year);
  const now = new Date();
  const frag = document.createDocumentFragment();
  for (let m = 1; m <= 12; m++) {
    const b = document.createElement('button');
    b.className = 'month';
    if (m === state.month) b.classList.add('active');
    if (state.year === now.getFullYear() && m === now.getMonth() + 1) b.classList.add('now');
    b.innerHTML = `<b>${m}</b><small>${MONTHS[m - 1]}</small>${counts[m] ? `<span class="count">${counts[m]}</span>` : ''}`;
    b.onclick = () => { state.month = m; state.day = null; renderMonthsActive(); renderList(); };
    frag.append(b);
  }
  $('#months').replaceChildren(frag);
}
function renderMonthsActive() {
  [...$('#months').children].forEach((b, i) => b.classList.toggle('active', i + 1 === state.month));
}

let renderSeq = 0;
async function renderList({ skipPull = false } = {}) {
  const seq = ++renderSeq;
  const { year, month, day } = state;
  const ym = `${year}-${pad(month)}`;
  $('#viewTitle').textContent = day ? `قوائم يوم ${fmtDate(day)}` : `${MONTHS[month - 1]} ${year}`;
  $('#showMonthBtn').hidden = !day;

  let items = await photosOfMonth(year, month);
  if (day) items = items.filter(p => p.date === day);
  if (seq !== renderSeq) return;
  drawList(items);

  // بعد الرسم السريع من الهاتف: نجلب أي صور من السحابة (مثلاً عند الدخول من جهاز جديد)
  if (!skipPull) {
    pullMonth(ym).then(changed => {
      if (changed && seq === renderSeq) { renderMonths(); renderList({ skipPull: true }); }
    });
  }
}

function drawList(items) {
  objectURLs.forEach(u => URL.revokeObjectURL(u)); objectURLs = [];
  state.items = items.slice().sort((a, b) => (b.date.localeCompare(a.date)) || (a.createdAt - b.createdAt));
  const list = $('#list');
  if (!state.items.length) {
    list.innerHTML = `<div class="empty">
      <svg viewBox="0 0 24 24"><path d="M6 3h9l4 4v14H6z"/><path d="M15 3v4h4M9 12h7M9 16h5"/></svg>
      <p>${state.day ? 'لا توجد قوائم بهذا التاريخ' : 'لا توجد قوائم في هذا الشهر'}</p></div>`;
    return;
  }
  const groups = new Map();
  state.items.forEach((p, idx) => {
    if (!groups.has(p.date)) groups.set(p.date, []);
    groups.get(p.date).push([p, idx]);
  });
  const frag = document.createDocumentFragment();
  for (const [date, arr] of groups) {
    const sec = document.createElement('section');
    sec.className = 'day';
    sec.innerHTML = `<div class="day-head"><b>${weekday(date)} ${fmtDate(date)}</b><span>${arr.length} ${arr.length === 1 ? 'قائمة' : arr.length === 2 ? 'قائمتان' : 'قوائم'}</span></div>`;
    const grid = document.createElement('div');
    grid.className = 'thumbs';
    arr.forEach(([p, idx], i) => {
      const b = document.createElement('button');
      b.className = 'thumb' + (p.pending && cloudEnabled ? ' pending' : '');
      b.dataset.id = p.id;
      const url = URL.createObjectURL(p.thumb); objectURLs.push(url);
      b.innerHTML = `<img loading="lazy" decoding="async" alt="قائمة ${i + 1}" src="${url}"><span class="badge">${i + 1}</span>`;
      b.onclick = () => openViewer(idx);
      grid.append(b);
    });
    sec.append(grid);
    frag.append(sec);
  }
  list.replaceChildren(frag);
}

/* ---------- البحث بالتاريخ ---------- */
function goToDate(iso) {
  state.year = +iso.slice(0, 4);
  state.month = +iso.slice(5, 7);
  state.day = iso;
  render();
}

/* ---------- سجل الرجوع: زر الرجوع في أندرويد يغلق النوافذ أولاً ---------- */
let overlayDepth = 0, ignorePops = 0;
function pushOverlay() { overlayDepth++; history.pushState({ overlay: overlayDepth }, ''); }
function popOverlays(n) {
  n = Math.min(n, overlayDepth);
  if (n <= 0) return;
  overlayDepth -= n; ignorePops++;
  history.go(-n);
}
window.addEventListener('popstate', () => {
  if (ignorePops) { ignorePops--; return; }
  overlayDepth = Math.max(0, overlayDepth - 1);
  if (!$('#sheet').hidden) closeSheet(true);
  else if (!$('#viewer').hidden) closeViewer(true);
});

/* ---------- النافذة السفلية ---------- */
function openSheet(html, bind) {
  $('#sheetBody').innerHTML = html;
  if ($('#sheet').hidden) { $('#sheet').hidden = false; pushOverlay(); }
  bind?.($('#sheetBody'));
}
function closeSheet(noHistory = false) {
  if ($('#sheet').hidden) return;
  $('#sheet').hidden = true;
  if (!noHistory) popOverlays(1);
}
$('#sheet').addEventListener('click', e => { if (e.target.id === 'sheet') closeSheet(); });

function confirmSheet(title, text, okLabel, danger = false) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    openSheet(`<h3>${title}</h3><p class="muted">${text}</p>
      <div class="row"><button class="btn" data-no>إلغاء</button><button class="btn ${danger ? 'danger' : 'primary'}" data-ok>${okLabel}</button></div>`,
      body => {
        body.querySelector('[data-no]').onclick = () => { closeSheet(); finish(false); };
        body.querySelector('[data-ok]').onclick = () => { closeSheet(); finish(true); };
      });
    const obs = new MutationObserver(() => { if ($('#sheet').hidden) { obs.disconnect(); finish(false); } });
    obs.observe($('#sheet'), { attributes: true, attributeFilter: ['hidden'] });
  });
}

let addDate = null;
function openAddSheet() {
  openSheet(`<h3>إضافة قوائم</h3>
    <label>تاريخ القوائم<input type="date" id="addDate" value="${todayISO()}"></label>
    <div class="row">
      <button class="btn primary" data-cam>التقاط صورة</button>
      <button class="btn" data-gal>من المعرض</button>
    </div>`, body => {
    const d = body.querySelector('#addDate');
    body.querySelector('[data-cam]').onclick = () => { addDate = d.value || todayISO(); closeSheet(); $('#camInput').click(); };
    body.querySelector('[data-gal]').onclick = () => { addDate = d.value || todayISO(); closeSheet(); $('#galInput').click(); };
  });
}

function openMenu() {
  const item = (key, icon, label, sub = '', cls = '') =>
    `<button class="menu-item ${cls}" data-k="${key}"><svg viewBox="0 0 24 24">${icon}</svg><span>${label}${sub ? `<small>${sub}</small>` : ''}</span></button>`;
  openSheet(`<h3>${user.name}</h3><p class="muted small" dir="ltr" style="text-align:right;margin-top:-8px">${user.email} • ${user.phone}</p>
    ${cloudEnabled ? item('sync', '<path d="M4 12a8 8 0 0 1 14-5l2 2M20 12a8 8 0 0 1-14 5l-2-2M20 4v5h-5M4 20v-5h5"/>', 'مزامنة كاملة الآن', 'رفع المحفوظ وجلب كل القوائم من السحابة') : ''}
    ${item('export', '<path d="M12 3v12M7 10l5 5 5-5M4 19h16"/>', 'حفظ نسخة احتياطية', 'ملف فيه كل القوائم يمكن الاحتفاظ به')}
    ${item('import', '<path d="M12 15V3M7 8l5-5 5 5M4 19h16"/>', 'استرجاع نسخة احتياطية')}
    ${item('logout', '<path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10"/>', 'تسجيل الخروج', 'قوائمك تبقى محفوظة وترجع لها بنفس البيانات', 'danger')}
    <div class="progress" id="menuProg" hidden><i></i></div>`, body => {
    body.querySelectorAll('[data-k]').forEach(b => b.onclick = () => menuAction(b.dataset.k, body));
  });
}

async function menuAction(k, body) {
  if (k === 'logout') {
    const n = await pendingCount();
    const ok = await confirmSheet('تسجيل الخروج',
      n && cloudEnabled ? `هناك ${n} صور لم تُرفع للسحابة بعد، لكنها محفوظة على هذا الهاتف وستُرفع عند دخولك مرة أخرى.` : 'قوائمك تبقى محفوظة. للرجوع إليها سجّل بنفس الاسم والإيميل والرقم.',
      'خروج');
    if (!ok) return;
    localStorage.removeItem('sales-archive-session');
    user = null; pulled.clear();
    $('#loginForm').reset();
    show('login');
    return;
  }
  if (k === 'sync') {
    if (!navigator.onLine) return toast('لا يوجد اتصال بالإنترنت');
    closeSheet(); toast('جاري المزامنة…', 60000);
    await sync();
    const c = await initCloud();
    if (!c) return toast('تعذّر الاتصال بالسحابة');
    try {
      await mergeRemote(await cloudApi.listAll(user.uid), null);
      pulled.clear();
      await render();
      toast(syncError ? 'تمت المزامنة جزئياً، حاول مرة أخرى' : 'تمت المزامنة');
    } catch (e) { console.warn(e); toast('تعذّرت المزامنة'); }
    return;
  }
  if (k === 'export') return exportBackup(body);
  if (k === 'import') { closeSheet(); $('#importInput').click(); }
}

/* ---------- النسخ الاحتياطي ---------- */
async function exportBackup(body) {
  const prog = body.querySelector('#menuProg'); prog.hidden = false;
  const bar = prog.firstElementChild;
  const all = (await idb.byIndex('photos', 'ym', IDBKeyRange.bound([user.uid, ''], [user.uid, '\uffff']))).filter(p => !p.deleted);
  if (!all.length) { prog.hidden = true; return toast('لا توجد قوائم لحفظها'); }
  const parts = [`{"app":"sales-archive","version":1,"user":${JSON.stringify({ name: user.name, email: user.email, phone: user.phone })},"photos":[`];
  let missing = 0;
  for (let i = 0; i < all.length; i++) {
    const p = all[i];
    let full = p.full;
    if (!full) { try { full = await getFull(p); } catch { full = null; } }
    if (!full) missing++;
    parts.push((i ? ',' : '') + JSON.stringify({
      id: p.id, date: p.date, createdAt: p.createdAt, note: p.note,
      thumb: await blobToDataURL(p.thumb), full: full ? await blobToDataURL(full) : null,
    }));
    bar.style.width = `${Math.round((i + 1) / all.length * 100)}%`;
  }
  parts.push(']}');
  const blob = new Blob(parts, { type: 'application/json' });
  const name = `نسخة-القوائم-${todayISO()}.json`;
  const file = new File([blob], name, { type: 'application/json' });
  closeSheet();
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  toast(missing ? `تم الحفظ (${missing} صور بدقة مصغرة فقط)` : `تم حفظ ${all.length} قائمة`);
}

async function importBackup(file) {
  toast('جاري الاسترجاع…', 60000);
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'sales-archive' || !Array.isArray(data.photos)) throw new Error('bad file');
    let added = 0;
    for (const r of data.photos) {
      if (!r.date || !r.thumb) continue;
      if (await idb.get('photos', r.id)) continue;
      const thumb = await dataURLToBlob(r.thumb);
      await idb.put('photos', {
        id: r.id || newId(), uid: user.uid, date: r.date, ym: r.date.slice(0, 7),
        createdAt: r.createdAt || Date.now(), note: r.note || '',
        thumb, full: r.full ? await dataURLToBlob(r.full) : thumb, pending: 1, deleted: 0,
      });
      added++;
    }
    toast(added ? `تم استرجاع ${added} قائمة` : 'كل القوائم موجودة مسبقاً');
    await render(); sync();
  } catch (e) {
    console.warn(e); toast('الملف غير صالح');
  }
}

/* ---------- عارض الصور ---------- */
let vIndex = 0, vURL = null, vSeq = 0;
function openViewer(idx) {
  vIndex = idx;
  $('#viewer').hidden = false;
  pushOverlay();
  showViewerItem();
}
function closeViewer(noHistory = false) {
  if ($('#viewer').hidden) return;
  $('#viewer').hidden = true;
  if (vURL) { URL.revokeObjectURL(vURL); vURL = null; }
  $('#vImg').removeAttribute('src');
  if (!noHistory) popOverlays(1);
}
async function showViewerItem() {
  const seq = ++vSeq;
  const p = state.items[vIndex];
  if (!p) return closeViewer();
  const stage = $('#vStage'); stage.classList.remove('zoomed');
  const sameDay = state.items.filter(x => x.date === p.date);
  $('#vInfo').textContent = `${fmtDate(p.date)} • ${sameDay.indexOf(p) + 1} من ${sameDay.length}`;
  $('#vPrev').disabled = vIndex <= 0;
  $('#vNext').disabled = vIndex >= state.items.length - 1;
  const setImg = blob => {
    if (vURL) URL.revokeObjectURL(vURL);
    vURL = URL.createObjectURL(blob); $('#vImg').src = vURL;
  };
  if (p.full) { $('#vLoading').hidden = true; setImg(p.full); return; }
  setImg(p.thumb);
  $('#vLoading').hidden = false;
  try {
    const full = await getFull(p);
    if (seq !== vSeq) return;
    if (full) setImg(full);
    else if (!navigator.onLine) toast('الصورة الكاملة تحتاج إنترنت (المعروض نسخة مصغرة)');
  } catch (e) { console.warn(e); }
  if (seq === vSeq) $('#vLoading').hidden = true;
}
$('#vClose').onclick = () => closeViewer();
$('#vPrev').onclick = () => { if (vIndex > 0) { vIndex--; showViewerItem(); } };
$('#vNext').onclick = () => { if (vIndex < state.items.length - 1) { vIndex++; showViewerItem(); } };
$('#vImg').addEventListener('dblclick', () => $('#vStage').classList.toggle('zoomed'));
{
  let sx = 0, sy = 0, t0 = 0;
  const st = $('#vStage');
  st.addEventListener('touchstart', e => { if (e.touches.length === 1) { sx = e.touches[0].clientX; sy = e.touches[0].clientY; t0 = Date.now(); } }, { passive: true });
  st.addEventListener('touchend', e => {
    if (st.classList.contains('zoomed') || e.changedTouches.length !== 1) return;
    const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && Date.now() - t0 < 600) {
      // في الواجهة العربية: السحب لليسار = التالية
      if (dx < 0) $('#vNext').click(); else $('#vPrev').click();
    }
  }, { passive: true });
}
$('#vShare').onclick = async () => {
  const p = state.items[vIndex]; if (!p) return;
  const blob = p.full || (await getFull(p).catch(() => null)) || p.thumb;
  const file = new File([blob], `قائمة-${p.date}.jpg`, { type: 'image/jpeg' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: `قائمة ${fmtDate(p.date)}` }); } catch { /* أُلغيت */ }
  } else {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = file.name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }
};
$('#vDelete').onclick = async () => {
  const p = state.items[vIndex]; if (!p) return;
  const ok = await confirmSheet('حذف القائمة؟', `سيتم حذف هذه الصورة من تاريخ ${fmtDate(p.date)} نهائياً من الهاتف والسحابة.`, 'حذف', true);
  if (!ok) return;
  const fresh = await idb.get('photos', p.id);
  if (fresh) {
    if (!cloudEnabled) await idb.del('photos', p.id);
    else { fresh.deleted = 1; fresh.pending = 1; fresh.full = null; await idb.put('photos', fresh); }
  }
  state.items.splice(vIndex, 1);
  toast('تم الحذف');
  if (!state.items.length) closeViewer(); else { vIndex = Math.min(vIndex, state.items.length - 1); showViewerItem(); }
  renderMonths(); renderList({ skipPull: true }); sync();
};
$('#vMove').onclick = () => {
  const p = state.items[vIndex]; if (!p) return;
  openSheet(`<h3>تغيير تاريخ القائمة</h3>
    <label>التاريخ الصحيح<input type="date" id="mvDate" value="${p.date}"></label>
    <div class="row"><button class="btn" data-no>إلغاء</button><button class="btn primary" data-ok>حفظ</button></div>`, body => {
    body.querySelector('[data-no]').onclick = () => closeSheet();
    body.querySelector('[data-ok]').onclick = async () => {
      const d = body.querySelector('#mvDate').value;
      if (!d || d === p.date) return closeSheet();
      closeSheet(true); closeViewer(true); popOverlays(2);
      const fresh = await idb.get('photos', p.id);
      if (!fresh) return;
      if (!fresh.full) fresh.full = await getFull(fresh).catch(() => null);
      fresh.date = d; fresh.ym = d.slice(0, 7); fresh.pending = 1;
      await idb.put('photos', fresh);
      toast(`نُقلت إلى ${fmtDate(d)}`);
      goToDate(d);
      sync();
    };
  });
};

/* =========================================================
   ربط الأحداث
   ========================================================= */
$('#loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  const name = $('#inName').value, email = $('#inEmail').value, phone = $('#inPhone').value;
  const err = $('#loginErr'); err.hidden = true;
  const fail = m => { err.textContent = m; err.hidden = false; };
  if (normName(name).length < 2) return fail('اكتب الاسم');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normEmail(email))) return fail('الإيميل غير صحيح');
  if (phoneKey(phone).length < 7) return fail('رقم الموبايل غير صحيح');
  const btn = $('#loginBtn'); btn.disabled = true; btn.textContent = 'جاري الدخول…';
  try {
    user = await login(name, email, phone);
    await startApp();
  } catch (ex) {
    fail(ex.message || 'حدث خطأ، حاول مرة أخرى');
  } finally { btn.disabled = false; btn.textContent = 'دخول'; }
});

$('#cameraBtn').onclick = () => { addDate = todayISO(); $('#camInput').click(); };
$('#moreAddBtn').onclick = openAddSheet;
for (const id of ['#camInput', '#galInput']) {
  $(id).addEventListener('change', e => {
    const files = [...e.target.files]; e.target.value = '';
    addPhotos(files, addDate || todayISO());
  });
}
$('#importInput').addEventListener('change', e => {
  const f = e.target.files[0]; e.target.value = '';
  if (f) importBackup(f);
});
$('#menuBtn').onclick = openMenu;
$('#yearPrev').onclick = () => { state.year--; state.day = null; render(); };
$('#yearNext').onclick = () => { state.year++; state.day = null; render(); };
$('#yearLabel').onclick = () => {
  const n = new Date(); state.year = n.getFullYear(); state.month = n.getMonth() + 1; state.day = null; render();
};
$('#showMonthBtn').onclick = () => { state.day = null; $('#searchText').value = ''; renderList(); };
$('#searchForm').addEventListener('submit', e => {
  e.preventDefault();
  const iso = parseUserDate($('#searchText').value);
  if (!iso) return toast('اكتب التاريخ هكذا: يوم/شهر/سنة مثل 1/1/2027');
  $('#searchText').blur();
  goToDate(iso);
});
$('#pickDateBtn').onclick = () => {
  const d = $('#searchDate');
  d.value = state.day || todayISO();
  try { d.showPicker(); } catch { d.focus(); d.click(); }
};
$('#searchDate').addEventListener('change', e => {
  if (!e.target.value) return;
  $('#searchText').value = fmtDate(e.target.value);
  goToDate(e.target.value);
});

window.addEventListener('online', () => { updateStatus(); sync(); });
window.addEventListener('offline', () => updateStatus());
document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
setInterval(() => sync(), 60_000);

/* =========================================================
   البدء
   ========================================================= */
async function startApp() {
  $('#userName').textContent = user.name;
  const n = new Date();
  state.year = n.getFullYear(); state.month = n.getMonth() + 1; state.day = null;
  show('app');
  await render();
  updateStatus();
  sync();
}

(async function boot() {
  // نطلب من المتصفح ألا يمسح بيانات التطبيق أبداً
  navigator.storage?.persist?.().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  const uid = localStorage.getItem('sales-archive-session');
  if (uid) {
    user = await idb.get('users', uid);
    if (user) { await startApp(); return; }
  }
  show('login');
})();
