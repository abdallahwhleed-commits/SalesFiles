import { sha256hex } from './sha256.js';
import { idb, savePhoto, removePhoto, getMeta, setMeta, matKey } from './db.js';
import { cloudEnabled, initCloud, cloudApi, dataURLToBlob } from './cloud.js';
import { readInvoice } from './ocr.js';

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
const nItems = n => plural(n, ['مادة واحدة', 'مادتان', 'مواد', 'مادة']);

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
async function scanLocal(blob, opts) {
  localScanner ||= await import('./scanner.js');
  return localScanner.processCapture(blob, opts);
}
function scanImage(blob, opts = {}) {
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
          for (const [id, j] of wJobs) { wJobs.delete(id); scanLocal(j.blob, j.opts).then(j.res, j.rej); }
        };
      } catch { worker = false; }
    }
  }
  if (worker) return new Promise((res, rej) => {
    const id = ++wSeq; wJobs.set(id, { res, rej, blob, opts }); worker.postMessage({ id, blob, opts });
  });
  return scanLocal(blob, opts);
}

/* حفظ أي تعديل محلي: يرفع رقم المراجعة ويعلّمه للرفع */
async function commit(rec) {
  rec.rev = (rec.rev || 0) + 1;
  rec.pending = 1;
  await savePhoto(rec);
  matCache = null;
}

let scanChain = Promise.resolve();
const processingByDate = new Map();
function enqueueCapture(blob, date, replaceId = null, capturedAt = Date.now()) {
  processingByDate.set(date, (processingByDate.get(date) || 0) + 1);
  refreshPage();
  scanChain = scanChain.then(async () => {
    try {
      const r = await scanImage(blob, {});
      let rec = replaceId ? await idb.get('photos', replaceId) : null;
      if (!rec || rec.deleted) rec = { id: newId(), uid: user.uid, date, ym: date.slice(0, 7), createdAt: capturedAt, deleted: 0 };
      Object.assign(rec, {
        full: r.full, thumb: r.thumb, orig: r.orig, quad: r.quad, rot: r.rot,
        ver: (rec.ver || 0) + 1, fullDirty: 1,
        ocr: 'queued', ocrNote: '', supplier: '', invoiceNo: '', invoiceDate: '', total: '', items: [],
      });
      await commit(rec);
    } catch (e) {
      console.error(e);
      toast('تعذّرت معالجة إحدى الصور');
    } finally {
      const n = (processingByDate.get(date) || 1) - 1;
      n ? processingByDate.set(date, n) : processingByDate.delete(date);
      refreshPage();
      ocrLoop(); sync();
    }
  });
  return scanChain;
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
   قراءة القوائم (الذكاء الاصطناعي)
   ========================================================= */
const reading = new Set();
let ocrActive = 0, ocrBlocked = null, ocrPausedUntil = 0;
const getApiKey = () => getMeta('apiKey', '');

async function ocrLoop() {
  if (!user || ocrBlocked || Date.now() < ocrPausedUntil || !navigator.onLine) return;
  const mock = window.__sfMockOcr;
  const key = mock ? 'mock' : await getApiKey();
  if (!key) return;
  while (ocrActive < 2) {
    const q = (await idb.byIndex('photos', 'ocr', [user.uid, 'queued']))
      .filter(p => !p.deleted && !reading.has(p.id)).sort((a, b) => a.createdAt - b.createdAt);
    if (!q.length || ocrActive >= 2) break;
    const p = q[0];
    reading.add(p.id); ocrActive++;
    refreshPage();
    readOne(p, key, mock).finally(() => { reading.delete(p.id); ocrActive--; refreshPage(); ocrLoop(); });
  }
}

async function readOne(p, key, mock) {
  let res;
  try {
    const full = p.full || await getFull(p);
    if (!full) { ocrPausedUntil = Date.now() + 30_000; return; }
    res = mock ? await mock(p) : await readInvoice(key, full);
  } catch (e) {
    console.warn('ocr failed', e);
    if (e.code === 'auth') { ocrBlocked = e.message; toast(e.message, 4000); return; }
    if (e.code === 'network') { ocrPausedUntil = Date.now() + 30_000; return; }
    const fresh = await idb.get('photos', p.id);
    if (!fresh || fresh.deleted || fresh.ver !== p.ver) return;
    fresh.ocr = 'error'; fresh.ocrNote = e.message || 'تعذّرت القراءة';
    await commit(fresh); sync();
    return;
  }
  const fresh = await idb.get('photos', p.id);
  if (!fresh || fresh.deleted || fresh.ver !== p.ver || fresh.ocr !== 'queued') return;
  const clean = s => String(s ?? '').trim();
  fresh.supplier = clean(res.supplier);
  fresh.invoiceNo = toLatinDigits(clean(res.invoice_number));
  fresh.invoiceDate = clean(res.invoice_date);
  fresh.total = clean(res.total);
  fresh.items = (res.items || []).filter(i => clean(i.name)).map(i => ({
    name: clean(i.name), quantity: toLatinDigits(clean(i.quantity)), bonus: toLatinDigits(clean(i.bonus)),
    price: toLatinDigits(clean(i.price)), expiry: clean(i.expiry),
  }));
  if (!res.is_invoice) { fresh.ocr = 'unclear'; fresh.ocrNote = clean(res.problem) || 'الصورة لا تبدو قائمة مشتريات'; }
  else if (!res.readable) { fresh.ocr = 'unclear'; fresh.ocrNote = clean(res.problem) || 'بعض البيانات غير واضحة، صوّر القائمة مرة أخرى'; }
  else { fresh.ocr = 'done'; fresh.ocrNote = ''; }
  // صفحة ثانية من نفس القائمة: تأخذ اسم المذخر والرقم من الصفحة السابقة
  if (fresh.ocr !== 'unclear' && !fresh.supplier && !fresh.invoiceNo) {
    const day = await photosOfDay(fresh.date);
    const prev = day.filter(x => x.createdAt < fresh.createdAt && (x.supplier || x.invoiceNo)).pop();
    if (prev && fresh.createdAt - prev.createdAt < 20 * 60_000) {
      fresh.supplier = prev.supplier; fresh.invoiceNo = prev.invoiceNo; fresh.ocrNote = 'تكملة للقائمة السابقة';
    }
  }
  await commit(fresh);
  sync();
  if (fresh.ocr === 'unclear') notifyUnclear(fresh);
}

// القوائم غير الواضحة التي لم نُنبّه عليها بعد (مثلاً كانت الكاميرا مفتوحة)
const unclearQueue = new Set();
async function maybePromptUnclear() {
  if (!unclearQueue.size || overlayOpen()) return;
  const top = topPage();
  for (const id of unclearQueue) {
    const p = await idb.get('photos', id);
    if (!p || p.deleted || p.ocr !== 'unclear') { unclearQueue.delete(id); continue; }
    if (top?.type === 'day' && top.date === p.date) { unclearQueue.delete(id); return notifyUnclear(p); }
  }
}
async function notifyUnclear(p) {
  const top = topPage();
  const day = await photosOfDay(p.date);
  const n = day.findIndex(x => x.id === p.id) + 1;
  if (top?.type === 'day' && top.date === p.date && !overlayOpen()) {
    unclearQueue.delete(p.id);
    openSheet(`<h3>القائمة ${n} غير واضحة</h3>
      <div class="vnote bad">${esc(p.ocrNote)}</div>
      <div class="row"><button class="btn" data-no>لاحقاً</button><button class="btn primary" data-retake>إعادة التصوير</button></div>`, b => {
      b.querySelector('[data-no]').onclick = () => closeSheet();
      b.querySelector('[data-retake]').onclick = () => openScanner(p.date, p.id);
    });
  } else {
    unclearQueue.add(p.id);
    if (topEntry()?.type !== 'scanner') toast(`القائمة ${n} بتاريخ ${fmtDate(p.date)} غير واضحة — أعد تصويرها`, 4000);
  }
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
        await cloudApi.putPhoto(p, !!p.fullDirty);
        const fresh = await idb.get('photos', p.id);
        if (!fresh) continue;
        if (fresh.ver === p.ver) fresh.fullDirty = 0;
        if (fresh.rev === p.rev) fresh.pending = 0;
        await savePhoto(fresh);
      } catch (e) { console.warn('sync item failed', e); syncError = true; break; }
    }
    if (await pullChanges()) refreshPage();
  } catch (e) {
    console.warn(e); syncError = true;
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
      thumb: await dataURLToBlob(d.thumb), full: sameImage ? l.full : null, orig: sameImage ? l.orig : null,
      quad: sameImage ? l.quad : null, rot: sameImage ? l.rot : 0,
      ver: d.ver || 0, rev: d.rev || 0, pending: 0, fullDirty: 0,
      ocr: d.ocr || 'done', ocrNote: d.ocrNote || '', supplier: d.supplier || '', invoiceNo: d.invoiceNo || '',
      invoiceDate: d.invoiceDate || '', total: d.total || '', items: d.items || [],
    });
    changed = true;
  }
  if (max > since) await setMeta(ck, max);
  if (changed) matCache = null;
  return changed;
}

let statusText = '', statusClass = '';
async function updateStatus(n) {
  if (!user) return;
  if (n === undefined) n = (await idb.byIndex('photos', 'pending', [user.uid, 1])).length;
  let t, c;
  if (!cloudEnabled) { t = 'محفوظ على الهاتف'; c = 'off'; }
  else if (!navigator.onLine) { t = n ? `بدون إنترنت • ${n} بانتظار الرفع` : 'بدون إنترنت • محفوظ على الهاتف'; c = 'off'; }
  else if (syncing && n) { t = `جاري الرفع… (${n})`; c = 'pending'; }
  else if (syncError) { t = n ? `تعذّر الرفع • ${n} محفوظة على الهاتف` : 'تعذّر الاتصال بالسحابة'; c = 'err'; }
  else if (n) { t = `${n} بانتظار الرفع`; c = 'pending'; }
  else { t = 'محفوظ على الهاتف والسحابة'; c = ''; }
  statusText = t; statusClass = c;
  if (stack.length === 1) setSub(t, 'dot ' + c);
}

/* =========================================================
   التنقل بين الصفحات (زر الرجوع في أندرويد يعمل طبيعياً)
   ========================================================= */
const PAGES = { home: 'pHome', materials: 'pMaterials', month: 'pMonth', day: 'pDay', mat: 'pMatDetail' };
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
  setTimeout(maybePromptUnclear, 300);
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
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === e.type));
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
  if (e.type === 'materials') return renderMaterials();
  if (e.type === 'mat') return renderMatDetail(e);
}
let refreshTimer;
function refreshPage() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    if (!user) return;
    const p = topPage();
    if (p) await renderPage(p);
    if (topEntry()?.type === 'viewer') refreshViewerData();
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
    const suppliers = [...new Set(ps.map(p => p.supplier).filter(Boolean))];
    const unclear = ps.filter(p => p.ocr === 'unclear').length;
    const b = document.createElement('button');
    b.className = 'drow' + (ps.length ? '' : ' none') + (iso === today ? ' today' : '') + (iso > today ? ' future' : '') + (dayOfWeek(iso) === 5 ? ' friday' : '');
    let sub = ps.length ? (suppliers.join('، ') || nLists(ps.length)) : 'لا توجد قوائم';
    if (unclear) sub = `⚠ ${unclear} غير واضحة • ` + sub;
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
  // تنبيهات
  const banners = [];
  const proc = processingByDate.get(date) || 0;
  if (proc) banners.push(`<div class="banner info"><span class="spin"></span>جاري تحسين ${proc === 1 ? 'صورة' : proc + ' صور'}…</div>`);
  const queued = items.filter(p => p.ocr === 'queued');
  if (queued.length) {
    const key = window.__sfMockOcr ? 'mock' : await getApiKey();
    if (!key) banners.push(`<div class="banner warn">لقراءة المواد تلقائياً أضف مفتاح القراءة الذكية<button class="btn" data-act="key">إضافة</button></div>`);
    else if (ocrBlocked) banners.push(`<div class="banner bad">${esc(ocrBlocked)}<button class="btn" data-act="key">تعديل</button></div>`);
    else if (!navigator.onLine) banners.push(`<div class="banner warn">${queued.length} بانتظار الإنترنت لقراءة المواد</div>`);
    else banners.push(`<div class="banner info"><span class="spin"></span>جاري قراءة ${queued.length === 1 ? 'قائمة' : nLists(queued.length)}…</div>`);
  }
  const unclear = items.filter(p => p.ocr === 'unclear');
  if (unclear.length) banners.push(`<div class="banner bad">${unclear.length === 1 ? 'قائمة غير واضحة' : unclear.length + ' قوائم غير واضحة'} — اضغط عليها وأعد تصويرها</div>`);
  $('#dayBanner').innerHTML = banners.join('');
  $('#dayBanner').querySelectorAll('[data-act=key]').forEach(b => b.onclick = openKeySheet);

  dayURLs.forEach(u => URL.revokeObjectURL(u)); dayURLs = [];
  const grid = $('#invGrid');
  if (!items.length && !proc) {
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
    const url = URL.createObjectURL(p.thumb); dayURLs.push(url);
    let st = '';
    if (reading.has(p.id)) st = '<span class="st reading"><span class="spin"></span>جاري القراءة</span>';
    else if (p.ocr === 'queued') st = '<span class="st queued">بانتظار القراءة</span>';
    else if (p.ocr === 'unclear') st = '<span class="st unclear">غير واضحة</span>';
    else if (p.ocr === 'error') st = '<span class="st error">تعذّرت القراءة</span>';
    const lines = [];
    if (p.invoiceNo) lines.push(`رقم ${esc(p.invoiceNo)}`);
    if (p.items?.length) lines.push(nItems(p.items.length));
    b.innerHTML = `<div class="ith"><img loading="lazy" decoding="async" alt="" src="${url}"><span class="inum">${i + 1}</span>${st}</div>
      <div class="iinfo"><b>${esc(p.supplier || `قائمة ${i + 1}`)}</b><span>${lines.join(' • ') || '&nbsp;'}</span></div>`;
    b.onclick = () => openViewer(items, i);
    frag.append(b);
  });
  for (let k = 0; k < proc; k++) {
    const ph = document.createElement('div');
    ph.className = 'inv ph';
    ph.innerHTML = `<div class="ith"><span class="spin"></span></div><div class="iinfo"><b>جاري التحسين…</b><span>&nbsp;</span></div>`;
    frag.append(ph);
  }
  grid.replaceChildren(frag);
}

/* ---------- المواد ---------- */
let matCache = null;
async function loadItems() {
  if (!matCache) matCache = await idb.byIndex('items', 'uid', user.uid);
  return matCache;
}
function fillMatFilters(items) {
  const ySel = $('#matYear'), mSel = $('#matMonth');
  const years = [...new Set(items.map(i => i.date.slice(0, 4)))].sort().reverse();
  const cy = ySel.value;
  ySel.innerHTML = `<option value="">كل السنوات</option>` + years.map(y => `<option>${y}</option>`).join('');
  if (years.includes(cy)) ySel.value = cy;
  if (!mSel.options.length) mSel.innerHTML = `<option value="">كل الأشهر</option>` + MONTHS.map((n, i) => `<option value="${pad(i + 1)}">${i + 1} - ${n}</option>`).join('');
}
function groupItems(items) {
  const groups = new Map();
  for (const it of items) {
    let g = groups.get(it.key);
    if (!g) groups.set(it.key, g = { key: it.key, names: new Map(), rows: [], last: '' });
    g.names.set(it.name, (g.names.get(it.name) || 0) + 1);
    g.rows.push(it);
    if (it.date > g.last) g.last = it.date;
  }
  for (const g of groups.values()) g.name = [...g.names.entries()].sort((a, b) => b[1] - a[1])[0][0];
  return [...groups.values()];
}
async function renderMaterials() {
  setTitle('المواد'); setSub('ابحث عن مادة لتعرف متى ومن أين اشتريتها');
  const all = await loadItems();
  fillMatFilters(all);
  const y = $('#matYear').value, m = $('#matMonth').value;
  const q = matKey($('#matQuery').value);
  const rows = all.filter(it => (!y || it.date.startsWith(y)) && (!m || it.date.slice(5, 7) === m) && (!q || it.key.includes(q)));
  let groups = groupItems(rows);
  if (q) groups.sort((a, b) => (b.key.startsWith(q) - a.key.startsWith(q)) || (b.rows.length - a.rows.length));
  else groups.sort((a, b) => b.last.localeCompare(a.last) || b.rows.length - a.rows.length);
  $('#matInfo').textContent = all.length
    ? `${groups.length} مادة • ${rows.length} عملية شراء`
    : '';
  const list = $('#matList');
  if (!all.length) {
    list.innerHTML = `<div class="empty"><svg viewBox="0 0 24 24"><path d="M10.5 3.5l-7 7a4.2 4.2 0 0 0 6 6l7-7a4.2 4.2 0 0 0-6-6zM7 7l6 6"/></svg>
      <p>لا توجد مواد بعد.<br>عند تصوير القوائم تُقرأ المواد تلقائياً وتظهر هنا.</p></div>`;
    return;
  }
  if (!groups.length) { list.innerHTML = `<div class="empty"><p>لا توجد مادة بهذا الاسم</p></div>`; return; }
  const frag = document.createDocumentFragment();
  for (const g of groups.slice(0, 250)) {
    const b = document.createElement('button');
    b.className = 'mrow';
    const sup = [...new Set(g.rows.map(r => r.supplier).filter(Boolean))];
    b.innerHTML = `<div class="mm"><b>${esc(g.name)}</b><span>آخر شراء ${fmtDate(g.last)}${sup.length ? ' • ' + esc(sup.slice(0, 2).join('، ')) + (sup.length > 2 ? '…' : '') : ''}</span></div>
      <span class="mc">${g.rows.length}</span>`;
    b.onclick = () => push({ type: 'mat', key: g.key, name: g.name });
    frag.append(b);
  }
  list.replaceChildren(frag);
}
async function renderMatDetail(e) {
  const rows = (await loadItems()).filter(i => i.key === e.key).sort((a, b) => b.date.localeCompare(a.date));
  setTitle(e.name); setSub(rows.length ? `${rows.length} عملية شراء` : '');
  const sup = new Set(rows.map(r => r.supplier).filter(Boolean));
  const qtySum = rows.reduce((s, r) => s + (parseFloat(r.qty) || 0), 0);
  $('#matSummary').innerHTML = `<h2>${esc(e.name)}</h2>
    <p>اشتريتها ${rows.length === 1 ? 'مرة واحدة' : rows.length === 2 ? 'مرتين' : rows.length + ' مرات'}${sup.size ? ` من ${sup.size === 1 ? 'مذخر واحد' : sup.size + ' مذاخر'}` : ''}${qtySum ? ` • مجموع الكمية ${qtySum}` : ''}</p>`;
  const frag = document.createDocumentFragment();
  for (const r of rows) {
    const b = document.createElement('button');
    b.className = 'prow';
    b.innerHTML = `<span class="pd">${weekday(r.date)} ${fmtDate(r.date)}</span>
      <span class="pq">${esc(r.qty || '—')}${r.bonus ? `<small>+${esc(r.bonus)} بونص</small>` : ''}</span>
      <span class="ps">مذخر: <b>${esc(r.supplier || 'غير معروف')}</b>${r.invoiceNo ? ` • قائمة رقم <b>${esc(r.invoiceNo)}</b>` : ''}${r.price ? ` • السعر ${esc(r.price)}` : ''}</span>`;
    b.onclick = async () => {
      const p = await idb.get('photos', r.photoId);
      if (p && !p.deleted) openViewer([p], 0, r.name);
    };
    frag.append(b);
  }
  $('#matRows').replaceChildren(frag);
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

function openKeySheet() {
  getApiKey().then(key => openSheet(`<h3>القراءة الذكية للقوائم</h3>
    <p class="muted small">البرنامج يقرأ المواد والكميات واسم المذخر ورقم القائمة باستخدام الذكاء الاصطناعي Claude.
    يحتاج مفتاح API من <b dir="ltr">platform.claude.com</b> (تكلفة تقريبية: بضعة سنتات لكل قائمة). المفتاح يُحفظ على هذا الهاتف فقط.</p>
    <label>المفتاح<input id="apiKeyIn" type="password" dir="ltr" placeholder="sk-ant-…" value="${esc(key)}" autocomplete="off"></label>
    <div class="row"><button class="btn" data-no>إلغاء</button><button class="btn primary" data-ok>حفظ</button></div>`, b => {
    b.querySelector('[data-no]').onclick = () => closeSheet();
    b.querySelector('[data-ok]').onclick = async () => {
      const v = b.querySelector('#apiKeyIn').value.trim();
      await setMeta('apiKey', v);
      ocrBlocked = null; ocrPausedUntil = 0;
      closeSheet(() => { toast(v ? 'تم حفظ المفتاح' : 'تم حذف المفتاح'); refreshPage(); ocrLoop(); });
    };
  }));
}

function openMenu() {
  const item = (key, icon, label, sub = '', cls = '') =>
    `<button class="menu-item ${cls}" data-k="${key}"><svg viewBox="0 0 24 24">${icon}</svg><span>${label}${sub ? `<small>${sub}</small>` : ''}</span></button>`;
  openSheet(`<h3>${esc(user.name)}</h3><p class="muted small" dir="ltr" style="text-align:right;margin-top:-8px">${esc(user.email)} • ${esc(user.phone)}</p>
    ${item('key', '<path d="M21 2l-2 2m-7.6 7.6a5.5 5.5 0 1 1-7.8 7.8 5.5 5.5 0 0 1 7.8-7.8zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/>', 'القراءة الذكية للقوائم', 'مفتاح قراءة المواد تلقائياً')}
    ${cloudEnabled ? item('sync', '<path d="M4 12a8 8 0 0 1 14-5l2 2M20 12a8 8 0 0 1-14 5l-2-2M20 4v5h-5M4 20v-5h5"/>', 'مزامنة كاملة الآن', 'رفع المحفوظ وجلب كل القوائم من السحابة') : ''}
    ${item('export', '<path d="M12 3v12M7 10l5 5 5-5M4 19h16"/>', 'حفظ نسخة احتياطية', 'ملف فيه كل القوائم وبياناتها')}
    ${item('import', '<path d="M12 15V3M7 8l5-5 5 5M4 19h16"/>', 'استرجاع نسخة احتياطية')}
    ${item('logout', '<path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10"/>', 'تسجيل الخروج', 'قوائمك تبقى محفوظة وترجع لها بنفس البيانات', 'danger')}
    <div class="progress" id="menuProg" hidden><i></i></div>`, body => {
    body.querySelectorAll('[data-k]').forEach(b => b.onclick = () => menuAction(b.dataset.k, body));
  });
}

async function menuAction(k, body) {
  if (k === 'key') return openKeySheet();
  if (k === 'logout') {
    const n = (await idb.byIndex('photos', 'pending', [user.uid, 1])).length;
    const ok = await confirmSheet('تسجيل الخروج',
      n && cloudEnabled ? `هناك ${n} لم تُرفع للسحابة بعد، لكنها محفوظة على هذا الهاتف وستُرفع عند دخولك مرة أخرى.` : 'قوائمك تبقى محفوظة. للرجوع إليها سجّل بنفس الاسم والإيميل والرقم.',
      'خروج');
    if (!ok) return;
    localStorage.removeItem('sales-archive-session');
    while (stack.length) leave(stack.pop());
    user = null; matCache = null;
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
  if (k === 'export') return exportBackup(body);
  if (k === 'import') closeSheet(() => $('#importInput').click());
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
      id: p.id, date: p.date, createdAt: p.createdAt, ocr: p.ocr, ocrNote: p.ocrNote,
      supplier: p.supplier, invoiceNo: p.invoiceNo, invoiceDate: p.invoiceDate, total: p.total, items: p.items || [],
      thumb: await blobToDataURL(p.thumb), full: full ? await blobToDataURL(full) : null,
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
      if (!r.date || !r.thumb) continue;
      if (r.id && await idb.get('photos', r.id)) continue;
      const thumb = await dataURLToBlob(r.thumb);
      await commit({
        id: r.id || newId(), uid: user.uid, date: r.date, ym: r.date.slice(0, 7), createdAt: r.createdAt || Date.now(),
        thumb, full: r.full ? await dataURLToBlob(r.full) : thumb, orig: null, ver: 1, fullDirty: 1, deleted: 0,
        ocr: r.ocr || (r.items?.length ? 'done' : 'queued'), ocrNote: r.ocrNote || '',
        supplier: r.supplier || '', invoiceNo: r.invoiceNo || '', invoiceDate: r.invoiceDate || '', total: r.total || '', items: r.items || [],
      });
      added++;
    }
    toast(added ? `تم استرجاع ${added} قائمة` : 'كل القوائم موجودة مسبقاً');
    refreshPage(); sync(); ocrLoop();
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
  return new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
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
   عارض الصور + بيانات القائمة
   ========================================================= */
let vItems = [], vIndex = 0, vURL = null, vSeq = 0, vDataOpen = false, vHighlight = '';
function openViewer(items, idx, highlight = '') {
  vItems = items; vIndex = idx; vHighlight = highlight;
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
  renderVData(p);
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
async function refreshViewerData() {
  const cur = vItems[vIndex]; if (!cur) return;
  const p = await idb.get('photos', cur.id);
  if (!p) return;
  const imgChanged = p.ver !== cur.ver;
  vItems[vIndex] = p;
  if (imgChanged) showViewerItem(); else renderVData(p);
}

function renderVData(p) {
  const el = $('#vData');
  el.classList.toggle('open', vDataOpen);
  const n = p.items?.length || 0;
  let title, sub;
  if (reading.has(p.id) || p.ocr === 'queued') { title = 'جاري قراءة القائمة…'; sub = 'تظهر المواد هنا بعد القراءة'; }
  else if (p.ocr === 'unclear') { title = '⚠ القائمة غير واضحة'; sub = 'اضغط لمعرفة السبب'; }
  else if (p.ocr === 'error') { title = 'تعذّرت القراءة'; sub = 'اضغط لإعادة المحاولة'; }
  else { title = p.supplier || 'بيانات القائمة'; sub = [p.invoiceNo && `رقم ${p.invoiceNo}`, n && nItems(n)].filter(Boolean).join(' • ') || 'لا توجد بيانات'; }
  const notes = [];
  if (p.ocr === 'unclear') notes.push(`<div class="vnote bad">${esc(p.ocrNote)}<button class="btn primary" data-v="retake">إعادة التصوير</button></div>`);
  if (p.ocr === 'error') notes.push(`<div class="vnote warn">${esc(p.ocrNote)}</div>`);
  if (p.ocr === 'done' && p.ocrNote) notes.push(`<div class="vnote warn">${esc(p.ocrNote)}</div>`);
  const meta = [
    ['المذخر', p.supplier], ['رقم القائمة', p.invoiceNo], ['تاريخ القائمة', p.invoiceDate], ['المجموع', p.total],
  ].filter(([, v]) => v).map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');
  const hl = vHighlight ? matKey(vHighlight) : '';
  const rows = (p.items || []).map(it => `<tr${hl && matKey(it.name) === hl ? ' style="background:#fbead8"' : ''}><td class="n">${esc(it.name)}</td><td class="q">${esc(it.quantity)}</td><td>${esc(it.bonus)}</td></tr>`).join('');
  el.innerHTML = `<button class="vsum" data-v="toggle"><div class="vs"><b>${esc(title)}</b><span>${esc(sub)}</span></div>
      <svg viewBox="0 0 24 24"><path d="M6 15l6-6 6 6"/></svg></button>
    <div class="vbody">
      ${notes.join('')}
      ${meta ? `<dl class="vmeta">${meta}</dl>` : ''}
      ${rows ? `<table class="vitems"><thead><tr><th>المادة</th><th>الكمية</th><th>بونص</th></tr></thead><tbody>${rows}</tbody></table>` : ''}
      <div class="vact"><button class="btn" data-v="edit">تعديل البيانات</button><button class="btn" data-v="reread">إعادة القراءة</button></div>
    </div>`;
  el.querySelectorAll('[data-v]').forEach(b => b.onclick = () => vAction(b.dataset.v, p));
}

async function vAction(a, p) {
  if (a === 'toggle') { vDataOpen = !vDataOpen; $('#vData').classList.toggle('open', vDataOpen); return; }
  if (a === 'retake') return openScanner(p.date, p.id);
  if (a === 'edit') return openEditSheet(p);
  if (a === 'reread') {
    const fresh = await idb.get('photos', p.id); if (!fresh) return;
    fresh.ocr = 'queued'; fresh.ocrNote = '';
    await commit(fresh);
    ocrBlocked = null; ocrPausedUntil = 0;
    const key = window.__sfMockOcr ? 'mock' : await getApiKey();
    if (!key) openKeySheet(); else toast('ستتم قراءة القائمة من جديد');
    refreshViewerData(); refreshPage(); ocrLoop(); sync();
  }
}

function openEditSheet(p) {
  const rowHTML = (it = {}) => `<div class="eitem"><input class="nm" placeholder="اسم المادة" value="${esc(it.name)}">
    <input inputmode="decimal" placeholder="الكمية" value="${esc(it.quantity)}"><input inputmode="decimal" placeholder="بونص" value="${esc(it.bonus)}">
    <button class="x" type="button" aria-label="حذف">×</button></div>`;
  openSheet(`<h3>تعديل بيانات القائمة</h3>
    <label>اسم المذخر<input id="edSup" value="${esc(p.supplier)}"></label>
    <div class="row" style="margin-top:0">
      <label>رقم القائمة<input id="edNo" dir="ltr" value="${esc(p.invoiceNo)}"></label>
      <label>تاريخ القائمة<input id="edDate" dir="ltr" value="${esc(p.invoiceDate)}"></label>
    </div>
    <div class="ehead"><span>المادة</span><span>الكمية</span><span>بونص</span><span></span></div>
    <div class="edit-items" id="edItems">${(p.items || []).map(rowHTML).join('')}</div>
    <button class="btn" id="edAdd" style="margin-top:8px;width:100%">+ إضافة مادة</button>
    <div class="row"><button class="btn" data-no>إلغاء</button><button class="btn primary" data-ok>حفظ</button></div>`, b => {
    const box = b.querySelector('#edItems');
    box.addEventListener('click', e => { if (e.target.classList.contains('x')) e.target.parentElement.remove(); });
    b.querySelector('#edAdd').onclick = () => { box.insertAdjacentHTML('beforeend', rowHTML()); box.lastElementChild.querySelector('input').focus(); };
    b.querySelector('[data-no]').onclick = () => closeSheet();
    b.querySelector('[data-ok]').onclick = async () => {
      const fresh = await idb.get('photos', p.id); if (!fresh) return closeSheet();
      const old = new Map((fresh.items || []).map(i => [i.name, i]));
      fresh.supplier = b.querySelector('#edSup').value.trim();
      fresh.invoiceNo = toLatinDigits(b.querySelector('#edNo').value.trim());
      fresh.invoiceDate = b.querySelector('#edDate').value.trim();
      fresh.items = [...box.children].map(r => {
        const [n, q, bo] = r.querySelectorAll('input');
        const name = n.value.trim();
        return { ...(old.get(name) || { price: '', expiry: '' }), name, quantity: toLatinDigits(q.value.trim()), bonus: toLatinDigits(bo.value.trim()) };
      }).filter(i => i.name);
      fresh.ocr = 'done'; fresh.ocrNote = '';
      await commit(fresh);
      closeSheet(() => { toast('تم حفظ البيانات'); refreshViewerData(); refreshPage(); sync(); });
    };
  });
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
    else { Object.assign(fresh, { deleted: 1, full: null, orig: null, items: [] }); await commit(fresh); }
  }
  matCache = null;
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
  if (!rec?.orig) return toast('الصورة الأصلية غير موجودة على هذا الهاتف، يمكنك إعادة التصوير');
  crop.rec = rec; crop.rot = rec.rot || 0;
  crop.url = URL.createObjectURL(rec.orig);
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
    const r = await scanImage(crop.rec.orig, { quad, rot: crop.rot, keepOrig: false });
    const fresh = await idb.get('photos', crop.rec.id);
    if (fresh) {
      Object.assign(fresh, { full: r.full, thumb: r.thumb, quad: r.quad, rot: r.rot, ver: (fresh.ver || 0) + 1, fullDirty: 1 });
      if (fresh.ocr === 'unclear' || fresh.ocr === 'error') { fresh.ocr = 'queued'; fresh.ocrNote = ''; }
      await commit(fresh);
    }
    back(1, () => { toast('تم تعديل الصورة'); showViewerItem(); refreshPage(); ocrLoop(); sync(); });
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
document.querySelectorAll('.tab').forEach(t => t.onclick = () => setRoot(t.dataset.tab));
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

let matTimer;
$('#matQuery').addEventListener('input', () => { clearTimeout(matTimer); matTimer = setTimeout(renderMaterials, 120); });
$('#matYear').addEventListener('change', renderMaterials);
$('#matMonth').addEventListener('change', renderMaterials);

window.addEventListener('online', () => { ocrPausedUntil = 0; updateStatus(); sync(); ocrLoop(); refreshPage(); });
window.addEventListener('offline', () => { updateStatus(); refreshPage(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) { sync(); ocrLoop(); } });
setInterval(() => { sync(); ocrLoop(); }, 45_000);

/* =========================================================
   البدء
   ========================================================= */
async function startApp() {
  state.year = new Date().getFullYear();
  show('app');
  setRoot('home');
  updateStatus();
  sync();
  ocrLoop();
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
