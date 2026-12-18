import { sha256hex } from './sha256.js';
import { idb, savePhoto, removePhoto, getMeta, setMeta } from './db.js';
import { cloudEnabled, initCloud, cloudApi, dataURLToBlob, cloudSetupHint, noteCloudError } from './cloud.js';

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
const dayOfWeek = iso => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d).getDay(); };
const weekday = iso => WEEKDAYS[dayOfWeek(iso)];
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plural = (n, [one, two, few, many]) => n === 1 ? `${one}` : n === 2 ? two : `${n} ${n <= 10 ? few : many}`;
const nLists = n => plural(n, ['قائمة واحدة', 'قائمتان', 'قوائم', 'قائمة']);
const fmtTime = t => { const d = new Date(t); return `${d.getHours() % 12 || 12}:${pad(d.getMinutes())} ${d.getHours() < 12 ? 'ص' : 'م'}`; };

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
function toast(msg, ms = 2400) {
  const el = $('#toast');
  el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}
const blobToDataURL = b => new Promise((res, rej) => {
  const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(b);
});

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
  if (!u && cloudEnabled && await initCloud()) {
    const remote = await cloudApi.getUser(uid).catch(() => null);
    if (remote) u = { uid, ...remote, synced: 1 };
  }
  if (u) {
    if (normName(u.name) !== normName(name)) throw new Error('الاسم لا يطابق الاسم المسجّل بهذا الإيميل والرقم.');
  } else {
    u = { uid, name: name.trim(), email: normEmail(email), phone: toLatinDigits(phone).trim(), createdAt: Date.now(), synced: 0 };
  }
  await idb.put('users', u);
  localStorage.setItem('sales-archive-session', uid);
  return u;
}

/* =========================================================
   معالجة الصور (ماسح القوائم) في الخلفية
   ========================================================= */
let worker = null, wSeq = 0, localScanner = null;
const wJobs = new Map();
async function scanLocal(op, blob, opts) {
  localScanner ||= await import('./scanner.js');
  return op === 'straighten' ? localScanner.straighten(blob, opts)
    : op === 'cloud' ? localScanner.compressForCloud(blob)
    : localScanner.makeVariants(blob);
}
/* op: 'variants' (صورة مصغرة) أو 'straighten' (تقويم يدوي) أو 'cloud' (نسخة مضغوطة للسحابة) */
function scanImage(op, blob, opts = {}) {
  if (worker === null) {
    worker = false;
    if (typeof OffscreenCanvas !== 'undefined' && 'Worker' in window) {
      try {
        worker = new Worker('scan-worker.js', { type: 'module' });
        worker.onmessage = e => {
          const j = wJobs.get(e.data.id); if (!j) return;
          wJobs.delete(e.data.id);
          e.data.ok ? j.res(e.data.result) : j.rej(new Error(e.data.error));
        };
        worker.onerror = e => {
          console.warn('scan worker failed, using main thread', e);
          worker = false;
          for (const [id, j] of wJobs) { wJobs.delete(id); scanLocal(j.op, j.blob, j.opts).then(j.res, j.rej); }
        };
      } catch { worker = false; }
    }
  }
  if (worker) return new Promise((res, rej) => {
    const id = ++wSeq; wJobs.set(id, { res, rej, op, blob, opts }); worker.postMessage({ id, op, blob, opts });
  });
  return scanLocal(op, blob, opts);
}

/* حفظ أي تعديل محلي: يرفع رقم المراجعة ويعلّمه للرفع */
async function commit(rec) {
  rec.rev = (rec.rev || 0) + 1;
  rec.pending = 1;
  await savePhoto(rec);
}

/* حفظ الصورة الأصلية فوراً كما هي (بدون ضغط أو تعديل) وعرضها،
   ثم تجهيز صورة مصغرة للعرض السريع في الخلفية */
let variantChain = Promise.resolve();
let saveChain = Promise.resolve();
function enqueueCapture(blob, date, replaceId = null, capturedAt = Date.now()) {
  saveChain = saveChain.then(async () => {
    let rec = replaceId ? await idb.get('photos', replaceId) : null;
    if (!rec || rec.deleted) rec = { id: newId(), uid: user.uid, date, ym: date.slice(0, 7), createdAt: capturedAt, deleted: 0 };
    Object.assign(rec, {
      full: blob, orig: null, thumb: null, quad: null, rot: 0,
      ver: (rec.ver || 0) + 1, fullDirty: 1,
    });
    await commit(rec);
    refreshPage();
    prepareVariants(rec.id, rec.ver, blob);
  }).catch(e => { console.error(e); toast('تعذّر حفظ إحدى الصور'); });
  return saveChain;
}
function prepareVariants(id, ver, blob) {
  variantChain = variantChain.then(async () => {
    try {
      const v = await scanImage('variants', blob);
      const fresh = await idb.get('photos', id);
      if (!fresh || fresh.deleted || fresh.ver !== ver) return;
      fresh.thumb = v.thumb;
      await commit(fresh);
    } catch (e) { console.error('thumb failed', e); }
    refreshPage(); sync();
  });
}

/* =========================================================
   الصور من قاعدة البيانات
   ========================================================= */
async function photosOfMonth(year, month) {
  return (await idb.byIndex('photos', 'ym', [user.uid, `${year}-${pad(month)}`])).filter(p => !p.deleted);
}
async function photosOfDay(date) {
  return (await idb.byIndex('photos', 'date', [user.uid, date])).filter(p => !p.deleted).sort((a, b) => a.createdAt - b.createdAt);
}
async function yearCounts(year) {
  const all = await idb.byIndex('photos', 'ym', IDBKeyRange.bound([user.uid, `${year}-01`], [user.uid, `${year}-12`]));
  const c = Array(13).fill(0);
  for (const p of all) if (!p.deleted) c[+p.ym.slice(5, 7)]++;
  return c;
}
async function allPhotos() {
  return (await idb.byIndex('photos', 'ym', IDBKeyRange.bound([user.uid, ''], [user.uid, '\uffff']))).filter(p => !p.deleted);
}
async function getFull(p) {
  if (p.full) return p.full;
  if (!(await initCloud())) return null;
  const full = await cloudApi.getFull(p.uid, p.id);
  if (full) {
    const fresh = await idb.get('photos', p.id);
    if (fresh && fresh.ver === p.ver) { fresh.full = full; await savePhoto(fresh); }
    p.full = full;
  }
  return full;
}

/* =========================================================
   المزامنة مع السحابة
   ========================================================= */
let syncing = false, syncAgain = false, syncError = false;
async function sync() {
  if (!user) return;
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  try {
    if (!cloudEnabled || !navigator.onLine) return;
    if (!(await initCloud())) { syncError = true; return; }
    syncError = false;
    if (!user.synced) { await cloudApi.putUser(user); user.synced = 1; await idb.put('users', user); }
    const pend = (await idb.byIndex('photos', 'pending', [user.uid, 1])).sort((a, b) => a.createdAt - b.createdAt);
    for (const p of pend) {
      updateStatus(pend.length);
      try {
        if (p.deleted) { await cloudApi.deletePhoto(p); await removePhoto(p.id); continue; }
        // السحابة تأخذ نسخة مضغوطة (أقل من 900 كيلوبايت) والأصل يبقى على الهاتف
        const img = p.fullDirty && p.full ? await scanImage('cloud', p.full) : null;
        await cloudApi.putPhoto(p, img);
        const fresh = await idb.get('photos', p.id);
        if (!fresh) continue;
        if (fresh.ver === p.ver) fresh.fullDirty = 0;
        if (fresh.rev === p.rev) fresh.pending = 0;
        await savePhoto(fresh);
      } catch (e) { console.warn('sync item failed', e); noteCloudError(e); syncError = true; break; }
    }
    if (await pullChanges()) refreshPage();
  } catch (e) {
    console.warn(e); noteCloudError(e); syncError = true;
  } finally {
    syncing = false;
    updateStatus();
    if (syncAgain) { syncAgain = false; sync(); }
  }
}

/* جلب ما تغيّر في السحابة منذ آخر مرة (من الأجهزة الأخرى) */
async function pullChanges() {
  const ck = 'cursor:' + user.uid;
  const since = await getMeta(ck, 0);
  const { docs, max } = await cloudApi.changesSince(user.uid, since);
  let changed = false;
  for (const d of docs) {
    const l = await idb.get('photos', d.id);
    if (l && l.pending) continue;
    if (d.deleted) { if (l) { await removePhoto(d.id); changed = true; } continue; }
    if (l && l.rev === d.rev && l.ver === d.ver) continue;     // نسختنا نفسها
    const sameImage = l && l.ver === d.ver;
    await savePhoto({
      id: d.id, uid: user.uid, date: d.date, ym: d.ym, createdAt: d.createdAt, deleted: 0,
      thumb: d.thumb ? await dataURLToBlob(d.thumb) : (sameImage ? l.thumb : null),
      full: sameImage ? l.full : null, orig: sameImage ? l.orig : null,
      quad: sameImage ? l.quad : null, rot: sameImage ? l.rot : 0,
      ver: d.ver || 0, rev: d.rev || 0, pending: 0, fullDirty: 0,
    });
    changed = true;
  }
  if (max > since) await setMeta(ck, max);
  return changed;
}

let statusText = '', statusClass = '';
async function updateStatus(n) {
  if (!user) return;
  if (n === undefined) n = (await idb.byIndex('photos', 'pending', [user.uid, 1])).length;
  let t, c;
  if (!cloudEnabled) { t = 'محفوظ على الهاتف'; c = 'off'; }
  else if (!navigator.onLine) { t = n ? `بدون إنترنت • ${n} بانتظار الرفع` : 'بدون إنترنت • محفوظ على الهاتف'; c = 'off'; }
  else if (syncing && n) { t = `جاري المزامنة… (${n})`; c = 'pending'; }
  else if (syncError) {
    const hint = cloudSetupHint();
    t = hint ? `السحابة غير جاهزة: ${hint}` : n ? `تعذّر الرفع • ${n} محفوظة على الهاتف` : 'تعذّر الاتصال بالسحابة';
    c = 'err';
  }
  else if (n) { t = `${n} بانتظار المزامنة`; c = 'pending'; }
  else { t = 'محفوظ على الهاتف والسحابة'; c = ''; }
  statusText = t; statusClass = c;
  if (stack.length === 1) setSub(t, 'dot ' + c);
}

/* =========================================================
   التنقل بين الصفحات (زر الرجوع في أندرويد يعمل طبيعياً)
   ========================================================= */
const PAGES = { home: 'pHome', month: 'pMonth', day: 'pDay' };
const OVERLAYS = new Set(['sheet', 'viewer', 'scanner', 'crop']);
const stack = [];
let afterPop = null;
const isOverlay = e => OVERLAYS.has(e.type);
const topPage = () => { for (let i = stack.length - 1; i >= 0; i--) if (!isOverlay(stack[i])) return stack[i]; return null; };
const topEntry = () => stack[stack.length - 1];
const overlayOpen = () => stack.some(isOverlay);

function push(entry) {
  const tp = topPage(); if (tp) tp.scroll = $('#pages').scrollTop;
  stack.push(entry);
  history.pushState({ d: stack.length - 1 }, '');
  if (!isOverlay(entry)) showPage(entry);
}
function replaceTop(entry) {
  leave(stack.pop());
  stack.push(entry);
  history.replaceState({ d: stack.length - 1 }, '');
  if (!isOverlay(entry)) showPage(entry);
}
function back(n = 1, then) { if (then) afterPop = then; history.go(-n); }
function setRoot(type) {
  while (stack.length) leave(stack.pop());
  stack.push({ type });
  history.replaceState({ d: 0 }, '');
  showPage(stack[0]);
}
window.addEventListener('popstate', e => {
  if (!user) return;
  const d = e.state?.d ?? 0;
  while (stack.length - 1 > d) leave(stack.pop());
  const top = topEntry();
  if (top && !isOverlay(top)) showPage(top);
  else if (top?.type === 'viewer') showViewerItem();
  const f = afterPop; afterPop = null; f?.();
});
function leave(e) {
  if (!e) return;
  if (e.type === 'sheet') $('#sheet').hidden = true;
  else if (e.type === 'viewer') hideViewer();
  else if (e.type === 'scanner') stopScanner();
  else if (e.type === 'crop') hideCrop();
}

function setTitle(t) { $('#tbTitle').textContent = t; }
function setSub(t, cls = '') { const s = $('#tbSub'); s.textContent = t; s.className = 'sync ' + cls; }

async function showPage(e) {
  for (const [k, id] of Object.entries(PAGES)) $('#' + id).hidden = k !== e.type;
  const root = stack[0] === e;
  $('#backBtn').hidden = root;
  $('#tabbar').hidden = !root;
  $('#dayFab').hidden = e.type !== 'day';
  await renderPage(e);
  if (topPage() === e) $('#pages').scrollTop = e.scroll || 0;
  if (e.type === 'month' && e.scroll === undefined) {
    const t = document.querySelector('.drow.today');
    if (t) t.scrollIntoView({ block: 'center' });
  }
}
function renderPage(e) {
  if (e.type === 'home') return renderHome();
  if (e.type === 'month') return renderMonth(e);
  if (e.type === 'day') return renderDay(e);
}
let refreshTimer;
function refreshPage() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    if (!user) return;
    const p = topPage();
    if (p) await renderPage(p);
    if (topEntry()?.type === 'viewer') refreshViewer();
  }, 120);
}

function openDay(date) {
  const y = +date.slice(0, 4), m = +date.slice(5, 7);
  const tp = topPage();
  if (tp?.type === 'day' && tp.date === date) return;
  let me = null;
  if (!(tp?.type === 'month' && tp.year === y && tp.month === m)) push(me = { type: 'month', year: y, month: m });
  push({ type: 'day', date });
  if (me) delete me.scroll;
}
function openMonth(y, m) {
  const me = { type: 'month', year: y, month: m };
  push(me);
  const t = new Date();
  if (y === t.getFullYear() && m === t.getMonth() + 1) {
    push({ type: 'day', date: todayISO() });
    delete me.scroll;   // عند الرجوع تظهر قائمة الأيام على اليوم الحالي
  }
}

/* =========================================================
   الصفحات
   ========================================================= */
const state = { year: new Date().getFullYear() };

async function renderHome() {
  setTitle(user.name); setSub(statusText, 'dot ' + statusClass);
  $('#yearLabel').textContent = state.year;
  const counts = await yearCounts(state.year);
  const now = new Date();
  const frag = document.createDocumentFragment();
  for (let m = 1; m <= 12; m++) {
    const b = document.createElement('button');
    b.className = 'month' + (counts[m] ? ' has' : '') + (state.year === now.getFullYear() && m === now.getMonth() + 1 ? ' now' : '');
    b.innerHTML = `<b>${m}</b><span class="mname">${MONTHS[m - 1]}</span><span class="mcount">${counts[m] ? nLists(counts[m]) : '—'}</span>`;
    b.onclick = () => openMonth(state.year, m);
    frag.append(b);
  }
  $('#monthGrid').replaceChildren(frag);
}

async function renderMonth(e) {
  const { year, month } = e;
  setTitle(`${MONTHS[month - 1]} ${year}`);
  const list = await photosOfMonth(year, month);
  setSub(list.length ? nLists(list.length) : 'لا توجد قوائم');
  const byDay = new Map();
  for (const p of list) {
    if (!byDay.has(p.date)) byDay.set(p.date, []);
    byDay.get(p.date).push(p);
  }
  const days = new Date(year, month, 0).getDate();
  const today = todayISO();
  const frag = document.createDocumentFragment();
  for (let d = 1; d <= days; d++) {
    const iso = `${year}-${pad(month)}-${pad(d)}`;
    const ps = byDay.get(iso) || [];
    const b = document.createElement('button');
    b.className = 'drow' + (ps.length ? '' : ' none') + (iso === today ? ' today' : '') + (iso > today ? ' future' : '') + (dayOfWeek(iso) === 5 ? ' friday' : '');
    const sub = ps.length ? nLists(ps.length) : 'لا توجد قوائم';
    b.innerHTML = `<span class="dnum">${d}</span>
      <span class="dmain"><b>${weekday(iso)}${iso === today ? ' <span class="chip">اليوم</span>' : ''}</b><span>${esc(sub)}</span></span>
      <span class="dcount">${ps.length}</span>`;
    b.onclick = () => push({ type: 'day', date: iso });
    frag.append(b);
  }
  $('#dayList').replaceChildren(frag);
}

let dayURLs = [];
async function renderDay(e) {
  const { date } = e;
  setTitle(`${weekday(date)} ${fmtDate(date)}`);
  const items = await photosOfDay(date);
  setSub(items.length ? nLists(items.length) : (date === todayISO() ? 'صوّر قوائم اليوم' : 'لا توجد قوائم'));
  dayURLs.forEach(u => URL.revokeObjectURL(u)); dayURLs = [];
  const grid = $('#invGrid');
  if (!items.length) {
    grid.innerHTML = `<div class="empty" style="grid-column:1/-1">
      <svg viewBox="0 0 24 24"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg>
      <p>لا توجد قوائم بهذا اليوم</p>
      <button class="btn primary big" data-cam>📷 التقط صور القوائم</button></div>`;
    grid.querySelector('[data-cam]').onclick = () => openScanner(date);
    return;
  }
  const frag = document.createDocumentFragment();
  items.forEach((p, i) => {
    const b = document.createElement('button');
    b.className = 'inv';
    // قبل جاهزية المصغرة تُعرض الصورة الأصلية مباشرة
    const src = p.thumb || p.full;
    const url = src ? URL.createObjectURL(src) : ''; if (url) dayURLs.push(url);
    b.innerHTML = `<div class="ith">${url ? `<img loading="lazy" decoding="async" alt="" src="${url}">` : ''}<span class="inum">${i + 1}</span></div>
      <div class="iinfo"><b>قائمة ${i + 1}</b><span>${fmtTime(p.createdAt)}</span></div>`;
    b.onclick = () => openViewer(items, i);
    frag.append(b);
  });
  grid.replaceChildren(frag);
}

/* =========================================================
   النافذة السفلية
   ========================================================= */
function openSheet(html, bind) {
  $('#sheetBody').innerHTML = html;
  $('#sheet').hidden = false;
  if (topEntry()?.type !== 'sheet') push({ type: 'sheet' });
  bind?.($('#sheetBody'));
}
function closeSheet(then) {
  if (topEntry()?.type === 'sheet') back(1, then); else then?.();
}
$('#sheet').addEventListener('click', e => { if (e.target.id === 'sheet') closeSheet(); });

function confirmSheet(title, text, okLabel, danger = false) {
  return new Promise(resolve => {
    openSheet(`<h3>${title}</h3><p class="muted">${text}</p>
      <div class="row"><button class="btn" data-no>إلغاء</button><button class="btn ${danger ? 'danger' : 'primary'}" data-ok>${okLabel}</button></div>`,
      b => {
        b.querySelector('[data-no]').onclick = () => closeSheet(() => resolve(false));
        b.querySelector('[data-ok]').onclick = () => closeSheet(() => resolve(true));
      });
  });
}

function openMenu() {
  const item = (key, icon, label, sub = '', cls = '') =>
    `<button class="menu-item ${cls}" data-k="${key}"><svg viewBox="0 0 24 24">${icon}</svg><span>${label}${sub ? `<small>${sub}</small>` : ''}</span></button>`;
  openSheet(`<h3>${esc(user.name)}</h3><p class="muted small" dir="ltr" style="text-align:right;margin-top:-8px">${esc(user.email)} • ${esc(user.phone)}</p>
    ${cloudEnabled ? item('sync', '<path d="M4 12a8 8 0 0 1 14-5l2 2M20 12a8 8 0 0 1-14 5l-2-2M20 4v5h-5M4 20v-5h5"/>', 'مزامنة كاملة الآن', 'رفع المحفوظ وجلب كل القوائم من السحابة') : ''}
    ${item('export', '<path d="M12 3v12M7 10l5 5 5-5M4 19h16"/>', 'حفظ نسخة احتياطية', 'ملف فيه كل صور القوائم')}
    ${item('import', '<path d="M12 15V3M7 8l5-5 5 5M4 19h16"/>', 'استرجاع نسخة احتياطية')}
    ${item('wipe', '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/>', 'مسح قوائم شهر كامل', 'لتفريغ مساحة السحابة — الحذف نهائي', 'danger')}
    ${item('logout', '<path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10"/>', 'تسجيل الخروج', 'قوائمك تبقى محفوظة وترجع لها بنفس البيانات', 'danger')}
    <div class="progress" id="menuProg" hidden><i></i></div>`, body => {
    body.querySelectorAll('[data-k]').forEach(b => b.onclick = () => menuAction(b.dataset.k, body));
  });
}

async function menuAction(k, body) {
  if (k === 'logout') {
    const n = (await idb.byIndex('photos', 'pending', [user.uid, 1])).length;
    const ok = await confirmSheet('تسجيل الخروج',
      n && cloudEnabled ? `هناك ${n} لم تُرفع للسحابة بعد، لكنها محفوظة على هذا الهاتف وستُرفع عند دخولك مرة أخرى.` : 'قوائمك تبقى محفوظة. للرجوع إليها سجّل بنفس الاسم والإيميل والرقم.',
      'خروج');
    if (!ok) return;
    localStorage.removeItem('sales-archive-session');
    while (stack.length) leave(stack.pop());
    user = null;
    $('#loginForm').reset();
    show('login');
    return;
  }
  if (k === 'sync') {
    if (!navigator.onLine) return toast('لا يوجد اتصال بالإنترنت');
    closeSheet(async () => {
      toast('جاري المزامنة…', 60000);
      await setMeta('cursor:' + user.uid, 0);
      await sync();
      toast(syncError ? 'تعذّرت المزامنة، حاول مرة أخرى' : 'تمت المزامنة');
      refreshPage();
    });
    return;
  }
  if (k === 'wipe') return openWipeSheet();
  if (k === 'export') return exportBackup(body);
  if (k === 'import') closeSheet(() => $('#importInput').click());
}

/* ---------- مسح قوائم شهر كامل (من الهاتف والسحابة) ---------- */
const WIPE_WORD = 'مسح';
async function openWipeSheet() {
  const tp = topPage(), now = new Date();
  let y = tp?.type === 'month' ? tp.year : state.year;
  let m = tp?.type === 'month' ? tp.month : (y === now.getFullYear() ? now.getMonth() + 1 : 1);
  const years = [];
  for (let k = now.getFullYear() + 1; k >= now.getFullYear() - 6; k--) years.push(k);
  if (!years.includes(y)) years.push(y);

  // الخطوة 1: اختيار الشهر
  const step1 = async () => {
    const counts = await yearCounts(y);
    openSheet(`<h3>مسح قوائم شهر كامل</h3>
      <p class="muted small">اختر الشهر. ستُحذف كل صور قوائمه من هذا الهاتف ومن السحابة.</p>
      <div class="row" style="margin-top:0">
        <label>السنة<select id="wpYear">${years.map(k => `<option value="${k}"${k === y ? ' selected' : ''}>${k}</option>`).join('')}</select></label>
        <label>الشهر<select id="wpMonth">${MONTHS.map((n, i) => `<option value="${i + 1}"${i + 1 === m ? ' selected' : ''}>${i + 1} - ${n} (${counts[i + 1]})</option>`).join('')}</select></label>
      </div>
      <p class="wipe-count" id="wpCount">${counts[m] ? `في هذا الشهر ${nLists(counts[m])}` : 'لا توجد قوائم في هذا الشهر'}</p>
      <div class="row"><button class="btn" data-no>إلغاء</button><button class="btn danger" data-next ${counts[m] ? '' : 'disabled'}>متابعة</button></div>`, b => {
      b.querySelector('#wpYear').onchange = e => { y = +e.target.value; step1(); };
      b.querySelector('#wpMonth').onchange = e => { m = +e.target.value; step1(); };
      b.querySelector('[data-no]').onclick = () => closeSheet();
      b.querySelector('[data-next]').onclick = () => step2(counts[m]);
    });
  };
  // الخطوة 2: تأكيد إجباري بكتابة كلمة «مسح»
  const step2 = n => {
    openSheet(`<h3 class="danger-text">تأكيد المسح النهائي</h3>
      <div class="wipe-warn">سيتم حذف <b>${nLists(n)}</b> من شهر <b>${MONTHS[m - 1]} ${y}</b> نهائياً من الهاتف ومن السحابة.<br><b>لا يمكن استرجاعها بعد المسح.</b></div>
      <p class="muted small">إذا أردت الاحتفاظ بها، احفظ نسخة احتياطية أولاً من القائمة ☰.</p>
      <label>للتأكيد اكتب كلمة «${WIPE_WORD}»<input id="wpWord" autocomplete="off"></label>
      <div class="row"><button class="btn" data-no>إلغاء</button><button class="btn danger" data-ok disabled>مسح نهائي</button></div>`, b => {
      const okBtn = b.querySelector('[data-ok]');
      b.querySelector('#wpWord').oninput = e => { okBtn.disabled = e.target.value.trim() !== WIPE_WORD; };
      b.querySelector('[data-no]').onclick = () => closeSheet();
      okBtn.onclick = async () => {
        if (b.querySelector('#wpWord').value.trim() !== WIPE_WORD) return;
        okBtn.disabled = true; okBtn.textContent = 'جاري المسح…';
        const done = await wipeMonth(y, m);
        closeSheet(() => { toast(`تم مسح ${nLists(done)} من ${MONTHS[m - 1]} ${y}`, 3500); refreshPage(); updateStatus(); });
      };
    });
  };
  await step1();
}

async function wipeMonth(year, month) {
  // نجلب آخر التغييرات أولاً حتى لا تبقى قوائم رُفعت من هاتف آخر
  if (cloudEnabled && navigator.onLine) await sync().catch(() => {});
  const list = await photosOfMonth(year, month);
  for (const p of list) {
    const fresh = await idb.get('photos', p.id);
    if (!fresh) continue;
    if (!cloudEnabled) await removePhoto(p.id);
    else { Object.assign(fresh, { deleted: 1, full: null, orig: null, thumb: null }); await commit(fresh); }
  }
  sync();   // يحذفها من Firestore (وإن لم يوجد إنترنت فعند رجوعه)
  return list.length;
}

/* ---------- النسخ الاحتياطي ---------- */
async function exportBackup(body) {
  const prog = body.querySelector('#menuProg'); prog.hidden = false;
  const bar = prog.firstElementChild;
  const all = await allPhotos();
  if (!all.length) { prog.hidden = true; return toast('لا توجد قوائم لحفظها'); }
  const parts = [`{"app":"sales-archive","version":2,"user":${JSON.stringify({ name: user.name, email: user.email, phone: user.phone })},"photos":[`];
  let missing = 0;
  for (let i = 0; i < all.length; i++) {
    const p = all[i];
    let full = p.full;
    if (!full) { try { full = await getFull(p); } catch { full = null; } }
    if (!full) missing++;
    parts.push((i ? ',' : '') + JSON.stringify({
      id: p.id, date: p.date, createdAt: p.createdAt,
      thumb: p.thumb ? await blobToDataURL(p.thumb) : null, full: full ? await blobToDataURL(full) : null,
    }));
    bar.style.width = `${Math.round((i + 1) / all.length * 100)}%`;
  }
  parts.push(']}');
  const blob = new Blob(parts, { type: 'application/json' });
  const name = `نسخة-القوائم-${todayISO()}.json`;
  const file = new File([blob], name, { type: 'application/json' });
  closeSheet(async () => {
    if (navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    toast(missing ? `تم الحفظ (${missing} بدقة مصغرة فقط)` : `تم حفظ ${all.length} قائمة`);
  });
}

async function importBackup(file) {
  toast('جاري الاسترجاع…', 60000);
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'sales-archive' || !Array.isArray(data.photos)) throw new Error('bad file');
    let added = 0;
    for (const r of data.photos) {
      if (!r.date || !(r.thumb || r.full)) continue;
      if (r.id && await idb.get('photos', r.id)) continue;
      const full = r.full ? await dataURLToBlob(r.full) : await dataURLToBlob(r.thumb);
      const rec = {
        id: r.id || newId(), uid: user.uid, date: r.date, ym: r.date.slice(0, 7), createdAt: r.createdAt || Date.now(),
        thumb: r.thumb ? await dataURLToBlob(r.thumb) : null, full, orig: null, ver: 1, fullDirty: 1, deleted: 0,
      };
      await commit(rec);
      if (!rec.thumb) prepareVariants(rec.id, rec.ver, full);
      added++;
    }
    toast(added ? `تم استرجاع ${added} قائمة` : 'كل القوائم موجودة مسبقاً');
    refreshPage(); sync();
  } catch (e) {
    console.warn(e); toast('الملف غير صالح');
  }
}

/* =========================================================
   الكاميرا (ماسح القوائم): التقاط عدة صور متتالية
   ========================================================= */
const scan = { stream: null, date: null, replaceId: null, count: 0, track: null, cap: null, torch: false, urls: [] };
let fallbackTarget = null;

function fallbackCapture(date, replaceId) {
  fallbackTarget = { date, replaceId };
  $('#camInput').click();
}

async function openScanner(date, replaceId = null) {
  if (!navigator.mediaDevices?.getUserMedia) return closeSheet(() => fallbackCapture(date, replaceId));
  Object.assign(scan, { date, replaceId, count: 0, torch: false });
  $('#scanStrip').innerHTML = '';
  $('#scanTitle').textContent = replaceId ? `إعادة تصوير • ${fmtDate(date)}` : `${weekday(date)} ${fmtDate(date)}`;
  $('#scanDone').textContent = 'تم';
  $('#scanHint').textContent = 'ضع القائمة كاملة داخل الإطار وثبّت الهاتف';
  $('#scanTorch').hidden = true; $('#scanTorch').classList.remove('on');
  $('#scanGallery').hidden = !!replaceId;
  const entry = { type: 'scanner' };
  if (topEntry()?.type === 'sheet') replaceTop(entry); else push(entry);
  $('#scanner').hidden = false;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } },
    });
  } catch (e) {
    console.warn(e);
    if (stack.includes(entry)) back(1, () => fallbackCapture(date, replaceId));
    toast('تعذّر فتح الكاميرا داخل البرنامج، سيتم استخدام كاميرا الهاتف');
    return;
  }
  if (!stack.includes(entry)) { stream.getTracks().forEach(t => t.stop()); return; }   // أُغلقت قبل أن تفتح
  scan.stream = stream;
  scan.track = stream.getVideoTracks()[0];
  $('#scanVideo').srcObject = stream;
  try { scan.cap = 'ImageCapture' in window ? new ImageCapture(scan.track) : null; } catch { scan.cap = null; }
  try {
    const caps = scan.track.getCapabilities?.() || {};
    if (caps.torch) $('#scanTorch').hidden = false;
    if (caps.focusMode?.includes('continuous')) await scan.track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
  } catch { /* ليس مهماً */ }
}

function stopScanner() {
  $('#scanner').hidden = true;
  scan.stream?.getTracks().forEach(t => t.stop());
  scan.stream = null; scan.track = null; scan.cap = null;
  $('#scanVideo').srcObject = null;
  scan.urls.forEach(u => URL.revokeObjectURL(u)); scan.urls = [];
}

async function grabFrame() {
  if (scan.cap) {
    try { return await scan.cap.takePhoto(); } catch (e) { console.warn('takePhoto failed', e); }
  }
  const v = $('#scanVideo');
  if (!v.videoWidth) return null;
  const c = document.createElement('canvas');
  c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  return new Promise(r => c.toBlob(r, 'image/jpeg', 0.97));   // فقط إذا لم يدعم الهاتف التقاط الصورة الأصلية
}

let shooting = false;
async function shutter() {
  if (!scan.stream || shooting) return;
  shooting = true;
  const fl = $('#scanFlash'); fl.classList.add('on'); setTimeout(() => fl.classList.remove('on'), 60);
  navigator.vibrate?.(30);
  try {
    const blob = await grabFrame();
    if (!blob) return;
    scan.count++;
    const u = URL.createObjectURL(blob); scan.urls.push(u);
    const img = document.createElement('img'); img.src = u;
    $('#scanStrip').append(img); img.scrollIntoView({ inline: 'end' });
    $('#scanDone').textContent = `تم (${scan.count})`;
    $('#scanHint').textContent = 'التقط القائمة التالية، أو اضغط «تم»';
    enqueueCapture(blob, scan.date, scan.replaceId);
    if (scan.replaceId) back(1, () => toast('تم التقاط الصورة الجديدة'));
  } finally { shooting = false; }
}

/* =========================================================
   عارض الصور (صور اليوم فقط)
   ========================================================= */
let vItems = [], vIndex = 0, vURL = null, vSeq = 0;
function openViewer(items, idx) {
  vItems = items; vIndex = idx;
  $('#viewer').hidden = false;
  push({ type: 'viewer' });
  showViewerItem();
}
function hideViewer() {
  $('#viewer').hidden = true;
  if (vURL) { URL.revokeObjectURL(vURL); vURL = null; }
  $('#vImg').removeAttribute('src');
}
async function showViewerItem() {
  const seq = ++vSeq;
  const cur = vItems[vIndex];
  if (!cur) return;
  const p = (await idb.get('photos', cur.id)) || cur;
  if (seq !== vSeq) return;
  vItems[vIndex] = p;
  if (p.deleted) return;
  $('#vStage').classList.remove('zoomed');
  $('#vInfo').textContent = vItems.length > 1 ? `${fmtDate(p.date)} • ${vIndex + 1} من ${vItems.length}` : fmtDate(p.date);
  $('#vPrev').hidden = $('#vNext').hidden = vItems.length < 2;
  $('#vPrev').disabled = vIndex <= 0;
  $('#vNext').disabled = vIndex >= vItems.length - 1;
  const setImg = blob => {
    if (vURL) URL.revokeObjectURL(vURL);
    vURL = URL.createObjectURL(blob); $('#vImg').src = vURL;
  };
  if (p.full) { $('#vLoading').hidden = true; setImg(p.full); return; }
  if (p.thumb) setImg(p.thumb); else $('#vImg').removeAttribute('src');
  $('#vLoading').hidden = false;
  try {
    const full = await getFull(p);
    if (seq !== vSeq) return;
    if (full) setImg(full);
    else if (!navigator.onLine) toast('الصورة الكاملة تحتاج إنترنت (المعروض نسخة مصغرة)');
  } catch (e) { console.warn(e); }
  if (seq === vSeq) $('#vLoading').hidden = true;
}
async function refreshViewer() {
  const cur = vItems[vIndex]; if (!cur) return;
  const p = await idb.get('photos', cur.id);
  if (p && p.ver !== cur.ver) showViewerItem();
}

$('#vClose').onclick = () => back(1);
$('#vPrev').onclick = () => { if (vIndex > 0) { vIndex--; showViewerItem(); } };
$('#vNext').onclick = () => { if (vIndex < vItems.length - 1) { vIndex++; showViewerItem(); } };
$('#vImg').addEventListener('dblclick', () => $('#vStage').classList.toggle('zoomed'));
{
  let sx = 0, sy = 0, t0 = 0;
  const st = $('#vStage');
  st.addEventListener('touchstart', e => { if (e.touches.length === 1) { sx = e.touches[0].clientX; sy = e.touches[0].clientY; t0 = Date.now(); } }, { passive: true });
  st.addEventListener('touchend', e => {
    if (st.classList.contains('zoomed') || e.changedTouches.length !== 1) return;
    const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && Date.now() - t0 < 600) {
      if (dx < 0) $('#vNext').click(); else $('#vPrev').click();   // في العربية: السحب لليسار = التالية
    }
  }, { passive: true });
}
$('#vShare').onclick = async () => {
  const p = vItems[vIndex]; if (!p) return;
  const blob = p.full || (await getFull(p).catch(() => null)) || p.thumb;
  if (!blob) return;
  const file = new File([blob], `قائمة-${p.date}.jpg`, { type: 'image/jpeg' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: `قائمة ${fmtDate(p.date)}` }); } catch { /* أُلغيت */ }
  } else {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = file.name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }
};
$('#vDelete').onclick = async () => {
  const p = vItems[vIndex]; if (!p) return;
  const ok = await confirmSheet('حذف القائمة؟', `سيتم حذف هذه الصورة وبياناتها من تاريخ ${fmtDate(p.date)} نهائياً من الهاتف والسحابة.`, 'حذف', true);
  if (!ok) return;
  const fresh = await idb.get('photos', p.id);
  if (fresh) {
    if (!cloudEnabled) await removePhoto(p.id);
    else { Object.assign(fresh, { deleted: 1, full: null, orig: null, thumb: null }); await commit(fresh); }
  }
  vItems.splice(vIndex, 1);
  toast('تم الحذف');
  if (!vItems.length) back(1); else { vIndex = Math.min(vIndex, vItems.length - 1); showViewerItem(); }
  refreshPage(); sync();
};
$('#vMove').onclick = () => {
  const p = vItems[vIndex]; if (!p) return;
  openSheet(`<h3>تغيير تاريخ القائمة</h3>
    <label>التاريخ الصحيح<input type="date" id="mvDate" value="${p.date}"></label>
    <div class="row"><button class="btn" data-no>إلغاء</button><button class="btn primary" data-ok>حفظ</button></div>`, body => {
    body.querySelector('[data-no]').onclick = () => closeSheet();
    body.querySelector('[data-ok]').onclick = async () => {
      const d = body.querySelector('#mvDate').value;
      if (!d || d === p.date) return closeSheet();
      const fresh = await idb.get('photos', p.id);
      if (!fresh) return closeSheet();
      if (!fresh.full) fresh.full = await getFull(fresh).catch(() => null);
      fresh.date = d; fresh.ym = d.slice(0, 7);
      await commit(fresh);
      sync();
      back(2, () => {
        toast(`نُقلت إلى ${fmtDate(d)}`);
        const tp = topPage();
        if (tp?.type === 'day') replaceTop({ type: 'day', date: d }); else openDay(d);
      });
    };
  });
};
$('#vCrop').onclick = () => { const p = vItems[vIndex]; if (p) openCrop(p); };

/* =========================================================
   تعديل حواف الورقة يدوياً
   ========================================================= */
const crop = { rec: null, quad: null, rot: 0, url: null, w: 0, h: 0, handles: [] };
async function openCrop(p) {
  const rec = await idb.get('photos', p.id);
  if (!rec) return;
  // المصدر دائماً الصورة الأصلية (إذا عُدّلت سابقاً نبدأ من الأصل لا من النسخة المعدلة)
  const source = rec.orig || rec.full || await getFull(rec).catch(() => null);
  if (!source) return toast('الصورة الكاملة تحتاج إنترنت لتحميلها أولاً');
  crop.rec = rec; crop.src = source; crop.rot = rec.rot || 0;
  crop.url = URL.createObjectURL(source);
  const img = $('#cropImg');
  img.src = crop.url;
  await img.decode().catch(() => {});
  crop.w = img.naturalWidth; crop.h = img.naturalHeight;
  crop.quad = rec.quad ? rec.quad.map(q => ({ ...q })) : fullQuad();
  $('#cropSvg').setAttribute('viewBox', `0 0 ${crop.w} ${crop.h}`);
  $('#cropSvg').setAttribute('preserveAspectRatio', 'none');
  if (!crop.handles.length) {
    for (let i = 0; i < 4; i++) {
      const h = document.createElement('div'); h.className = 'handle';
      h.addEventListener('pointerdown', ev => { h.setPointerCapture(ev.pointerId); h.dataset.drag = '1'; });
      h.addEventListener('pointermove', ev => {
        if (!h.dataset.drag) return;
        const r = $('#cropBox').getBoundingClientRect();
        crop.quad[i] = {
          x: Math.max(0, Math.min(crop.w, (ev.clientX - r.left) / r.width * crop.w)),
          y: Math.max(0, Math.min(crop.h, (ev.clientY - r.top) / r.height * crop.h)),
        };
        drawCrop();
      });
      const end = () => { delete h.dataset.drag; };
      h.addEventListener('pointerup', end); h.addEventListener('pointercancel', end);
      $('#cropBox').append(h); crop.handles.push(h);
    }
  }
  $('#crop').hidden = false;
  push({ type: 'crop' });
  drawCrop();
}
const fullQuad = () => [{ x: 0, y: 0 }, { x: crop.w, y: 0 }, { x: crop.w, y: crop.h }, { x: 0, y: crop.h }];
function drawCrop() {
  $('#cropPoly').setAttribute('points', crop.quad.map(p => `${p.x},${p.y}`).join(' '));
  crop.handles.forEach((h, i) => { h.style.left = `${crop.quad[i].x / crop.w * 100}%`; h.style.top = `${crop.quad[i].y / crop.h * 100}%`; });
  $('#cropRotLabel').textContent = crop.rot ? `${crop.rot}°` : '';
}
function hideCrop() {
  $('#crop').hidden = true;
  if (crop.url) { URL.revokeObjectURL(crop.url); crop.url = null; }
}
function orderQuad(q) {
  const cx = q.reduce((s, p) => s + p.x, 0) / 4, cy = q.reduce((s, p) => s + p.y, 0) / 4;
  const s = q.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  let k = 0; s.forEach((p, i) => { if (p.x + p.y < s[k].x + s[k].y) k = i; });
  return s.slice(k).concat(s.slice(0, k));
}
$('#cropCancel').onclick = () => back(1);
$('#cropReset').onclick = () => { crop.quad = fullQuad(); drawCrop(); };
$('#cropRotate').onclick = () => { crop.rot = (crop.rot + 90) % 360; drawCrop(); };
$('#cropApply').onclick = async () => {
  const btn = $('#cropApply'); btn.disabled = true; btn.textContent = 'جاري…';
  try {
    const quad = orderQuad(crop.quad);
    const isFull = !crop.rot && quad.every((q, i) => Math.hypot(q.x - fullQuad()[i].x, q.y - fullQuad()[i].y) < 2);
    const fresh = await idb.get('photos', crop.rec.id);
    let msg = 'تم تعديل الصورة';
    if (fresh) {
      const original = fresh.orig || crop.src;
      if (isFull) {
        // رجوع للصورة الأصلية كما التُقطت
        Object.assign(fresh, { full: original, orig: null, quad: null, rot: 0, thumb: null });
        msg = 'رجعت الصورة الأصلية';
      } else {
        const r = await scanImage('straighten', original, { quad, rot: crop.rot });
        Object.assign(fresh, { full: r.full, orig: original, thumb: r.thumb, quad: r.quad, rot: r.rot });
      }
      Object.assign(fresh, { ver: (fresh.ver || 0) + 1, fullDirty: 1 });
      await commit(fresh);
      if (isFull) prepareVariants(fresh.id, fresh.ver, original);
    }
    back(1, () => { toast(msg); showViewerItem(); refreshPage(); sync(); });
  } catch (e) {
    console.error(e); toast('تعذّر تعديل الصورة');
  } finally { btn.disabled = false; btn.textContent = 'تطبيق'; }
};

/* =========================================================
   ربط الأحداث
   ========================================================= */
function show(screen) {
  $('#login').hidden = screen !== 'login';
  $('#app').hidden = screen !== 'app';
}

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

$('#backBtn').onclick = () => back(1);
$('#menuBtn').onclick = openMenu;
$('#tabCam').onclick = () => { const d = todayISO(); openDay(d); openScanner(d); };
$('#dayFab').onclick = () => { const tp = topPage(); if (tp?.type === 'day') openScanner(tp.date); };

$('#scanShutter').onclick = shutter;
$('#scanDone').onclick = () => back(1);
$('#scanClose').onclick = () => back(1);
$('#scanGallery').onclick = () => $('#galInput').click();
$('#scanTorch').onclick = async () => {
  scan.torch = !scan.torch;
  try { await scan.track.applyConstraints({ advanced: [{ torch: scan.torch }] }); } catch { scan.torch = false; }
  $('#scanTorch').classList.toggle('on', scan.torch);
};
$('#camInput').addEventListener('change', e => {
  const files = [...e.target.files]; e.target.value = '';
  const t = fallbackTarget || { date: todayISO(), replaceId: null }; fallbackTarget = null;
  files.forEach((f, i) => enqueueCapture(f, t.date, i === 0 ? t.replaceId : null, Date.now() + i));
});
$('#galInput').addEventListener('change', e => {
  const files = [...e.target.files]; e.target.value = '';
  const date = scan.date || todayISO();
  files.forEach((f, i) => enqueueCapture(f, date, null, Date.now() + i));
  if (files.length && topEntry()?.type === 'scanner') back(1, () => toast(`تمت إضافة ${files.length} من المعرض`));
});
$('#importInput').addEventListener('change', e => {
  const f = e.target.files[0]; e.target.value = '';
  if (f) importBackup(f);
});

$('#yearPrev').onclick = () => { state.year--; renderHome(); };
$('#yearNext').onclick = () => { state.year++; renderHome(); };
$('#yearLabel').onclick = () => { state.year = new Date().getFullYear(); renderHome(); };
$('#searchForm').addEventListener('submit', e => {
  e.preventDefault();
  const iso = parseUserDate($('#searchText').value);
  if (!iso) return toast('اكتب التاريخ هكذا: يوم/شهر/سنة مثل 1/1/2027');
  $('#searchText').blur();
  openDay(iso);
});
$('#pickDateBtn').onclick = () => {
  const d = $('#searchDate');
  d.value = todayISO();
  try { d.showPicker(); } catch { d.focus(); d.click(); }
};
$('#searchDate').addEventListener('change', e => {
  if (!e.target.value) return;
  $('#searchText').value = fmtDate(e.target.value);
  openDay(e.target.value);
});

window.addEventListener('online', () => { updateStatus(); sync(); refreshPage(); });
window.addEventListener('offline', () => { updateStatus(); refreshPage(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
setInterval(sync, 45_000);

/* =========================================================
   البدء
   ========================================================= */
async function startApp() {
  state.year = new Date().getFullYear();
  show('app');
  setRoot('home');
  updateStatus();
  sync();
}

(async function boot() {
  navigator.storage?.persist?.().catch(() => {});   // لا يمسح المتصفح بيانات البرنامج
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
