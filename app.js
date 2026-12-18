(() => {
'use strict';
// Classic script (not an ES module) so the app also opens by double-clicking index.html (file://).
// firebase-config.js may define either `window.firebaseConfig = {...}` or, pasted straight
// from the Firebase console, `const firebaseConfig = {...}` (a global lexical binding).
const FB_CONFIG = window.firebaseConfig ||
  (typeof firebaseConfig !== 'undefined' ? firebaseConfig : null); // eslint-disable-line no-undef
const SDK = 'https://www.gstatic.com/firebasejs/10.12.2/';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

// ------------------------------------------------------------------
//  Helpers
// ------------------------------------------------------------------
const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
function toLatinDigits(s) {
  return String(s ?? '').replace(/[٠-٩۰-۹]/g, d => {
    const i = AR_DIGITS.indexOf(d);
    return String(i >= 0 ? i : FA_DIGITS.indexOf(d));
  });
}
// Normalises Arabic text for search: hamza forms, taa marbuta, alef maqsura, diacritics.
function norm(s) {
  return toLatinDigits(s)
    .toLowerCase()
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim();
}
const digitsOnly = s => toLatinDigits(s).replace(/\D/g, '');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Stable colour (hue 0–359) per name, so each rep/company always keeps its own colour.
function hueOf(s) {
  let h = 0;
  for (const ch of norm(s)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h % 360;
}
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

function getCountryCode() { return localStorage.getItem('countryCode') || '964'; }

// Converts a stored number to international digits for WhatsApp (wa.me needs no + or leading 0).
function toIntl(phone) {
  const raw = toLatinDigits(phone).trim();
  let d = digitsOnly(raw);
  const cc = getCountryCode();
  if (raw.startsWith('+')) return d;
  if (d.startsWith('00')) return d.slice(2);
  if (d.startsWith(cc) && d.length > 10) return d;
  if (d.startsWith('0')) d = d.slice(1);
  return cc + d;
}
function cleanTel(phone) {
  const raw = toLatinDigits(phone).trim();
  return (raw.startsWith('+') ? '+' : '') + digitsOnly(raw);
}
function prettyPhone(phone) {
  const d = digitsOnly(phone);
  if (/^07\d{9}$/.test(d)) return `${d.slice(0, 4)} ${d.slice(4, 7)} ${d.slice(7)}`;
  return toLatinDigits(phone).trim();
}

let toastTimer;
function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

// ------------------------------------------------------------------
//  Storage: cloud (Firebase Firestore) or local (demo mode)
// ------------------------------------------------------------------
function createLocalStore(email) {
  const key = 'reps:' + email;
  let listener = null;
  const read = () => { try { return JSON.parse(localStorage.getItem(key)) || []; } catch { return []; } };
  const write = list => { localStorage.setItem(key, JSON.stringify(list)); listener?.(list); };
  return {
    mode: 'local',
    subscribe(cb) { listener = cb; cb(read()); return () => (listener = null); },
    async save(rep) { const list = read().filter(r => r.id !== rep.id); list.push(rep); write(list); },
    async remove(id) { write(read().filter(r => r.id !== id)); },
  };
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('failed to load ' + src));
    document.head.appendChild(s);
  });
}

async function createCloudStore(email, name) {
  // Firebase "compat" SDK as plain scripts: works from file://, http(s), iPhone and Android.
  await loadScript(SDK + 'firebase-app-compat.js');
  await loadScript(SDK + 'firebase-firestore-compat.js');
  const fb = window.firebase;
  if (!fb.apps.length) fb.initializeApp(FB_CONFIG);
  const db = fb.firestore();
  // Offline cache: the list opens instantly and works without internet.
  try { await db.enablePersistence({ synchronizeTabs: true }); } catch {}
  const userDoc = db.collection('users').doc(email);
  const col = userDoc.collection('reps');
  userDoc.set({ name, email, lastLogin: fb.firestore.FieldValue.serverTimestamp() }, { merge: true }).catch(() => {});
  return {
    mode: 'cloud',
    subscribe(cb, onErr) {
      return col.onSnapshot(snap => cb(snap.docs.map(d => ({ id: d.id, ...d.data() }))), onErr);
    },
    save(rep) { const { id, ...data } = rep; return col.doc(id).set(data); },
    remove(id) { return col.doc(id).delete(); },
  };
}

// ------------------------------------------------------------------
//  State
// ------------------------------------------------------------------
const state = { user: null, store: null, reps: [], tab: 'reps', query: '' };

function affiliations(rep) {
  return [
    ...(rep.companies || []).map(n => ({ name: n, kind: 'company' })),
    ...(rep.warehouses || []).map(n => ({ name: n, kind: 'warehouse' })),
  ];
}

// All companies/warehouses with how many reps cover each.
function allAffiliations() {
  const map = new Map();
  for (const rep of state.reps) {
    for (const a of affiliations(rep)) {
      const k = a.kind + '|' + norm(a.name);
      if (!map.has(k)) map.set(k, { name: a.name, kind: a.kind, reps: [] });
      map.get(k).reps.push(rep);
    }
  }
  return [...map.values()].sort((a, b) => b.reps.length - a.reps.length || a.name.localeCompare(b.name, 'ar'));
}

// ------------------------------------------------------------------
//  Rendering
// ------------------------------------------------------------------
const ICON_WA = '<svg viewBox="0 0 24 24"><path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2.05 22l5.25-1.38a9.9 9.9 0 0 0 4.74 1.21c5.46 0 9.91-4.45 9.91-9.91S17.5 2 12.04 2Zm5.8 14.13c-.25.7-1.43 1.33-1.99 1.41-.51.08-1.16.11-1.87-.12-.43-.14-.99-.32-1.7-.63-2.99-1.29-4.94-4.3-5.09-4.5-.15-.2-1.21-1.61-1.21-3.08s.77-2.18 1.04-2.48c.27-.3.6-.37.79-.37h.57c.18.01.43-.07.67.51.25.6.84 2.05.92 2.2.07.15.12.32.02.52-.1.2-.15.32-.3.5-.15.17-.31.38-.45.52-.15.15-.3.31-.13.6.17.3.77 1.27 1.65 2.06 1.13 1.01 2.09 1.32 2.38 1.47.3.15.47.12.64-.07.17-.2.74-.86.94-1.16.2-.3.4-.25.67-.15.27.1 1.73.82 2.02.96.3.15.5.22.57.35.08.12.08.71-.17 1.41Z"/></svg>';
const ICON_TEL = '<svg viewBox="0 0 24 24"><path d="M6.62 10.79a15.15 15.15 0 0 0 6.59 6.59l2.2-2.2a1 1 0 0 1 1.02-.24c1.12.37 2.33.57 3.57.57a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1.02l-2.2 2.2Z"/></svg>';
const ICON_EDIT = '<svg viewBox="0 0 24 24"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25ZM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83Z"/></svg>';

const ICON_DEL = '<svg viewBox="0 0 24 24"><path d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12ZM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4Z"/></svg>';

function repCard(rep, hits = []) {
  const affs = affiliations(rep);
  const hitKeys = new Set(hits.map(h => h.kind + '|' + norm(h.name)));
  let badge = '';
  if (hits.length) {
    const others = affs.length - hits.length;
    const what = hits[0].kind === 'warehouse' ? 'هذا المذخر' : 'هذه الشركة';
    badge = others <= 0
      ? `<span class="badge">مندوب على ${what} فقط</span>`
      : `<span class="badge multi">على ${what} + ${others} ${others === 1 ? 'جهة أخرى' : others === 2 ? 'جهتين أخريين' : 'جهات أخرى'}</span>`;
  }
  const chips = affs.map(a => {
    const hit = hitKeys.has(a.kind + '|' + norm(a.name)) ? ' hit' : '';
    return `<span class="chip${a.kind === 'warehouse' ? ' wh' : ''}${hit}" style="--h:${hueOf(a.name)}">${a.kind === 'warehouse' ? '🏬 ' : ''}${esc(a.name)}</span>`;
  }).join('');
  const initial = esc((rep.name || '?').trim().charAt(0));
  const id = esc(rep.id);
  return `
    <article class="card" style="--h:${hueOf(rep.name)}">
      <div class="card-top">
        <div class="avatar">${initial}</div>
        <div class="card-main">
          <div class="card-name">${esc(rep.name)}</div>
          ${badge}
        </div>
      </div>
      ${chips ? `<div class="chips">${chips}</div>` : ''}
      ${rep.notes ? `<div class="notes">${esc(rep.notes)}</div>` : ''}
      <button class="phone-btn${rep.noWhatsapp ? ' no-wa' : ''}" data-call="${id}">
        <span class="nums">
          <span class="num">${esc(prettyPhone(rep.phone))}</span>
          ${rep.waPhone && !rep.noWhatsapp ? `<span class="wa-sub">واتساب: <bdi dir="ltr">${esc(prettyPhone(rep.waPhone))}</bdi></span>` : ''}
        </span>
        <span class="icons">${rep.noWhatsapp ? '<span class="no-wa-pill">بدون واتساب</span>' : ICON_WA}${ICON_TEL}</span>
      </button>
      <div class="card-actions">
        <button class="act edit" data-edit="${id}">${ICON_EDIT} تعديل</button>
        <button class="act del" data-del="${id}">${ICON_DEL} حذف</button>
      </div>
    </article>`;
}

function emptyBox(icon, text) {
  return `<div class="empty"><div class="big">${icon}</div>${text}</div>`;
}

function render() {
  const list = $('#list');
  const q = norm(state.query);
  const sorted = [...state.reps].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'ar'));
  const affs = allAffiliations();

  $('#repsCount').textContent = state.reps.length ? `(${state.reps.length})` : '';
  $('#compCount').textContent = affs.length ? `(${affs.length})` : '';
  $$('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === state.tab));

  if (!state.reps.length) {
    list.innerHTML = emptyBox('📇', 'لا يوجد مندوبين بعد.<br>اضغط <b>إضافة مندوب</b> بالأسفل لإضافة أول مندوب.');
    return;
  }

  if (state.tab === 'companies') {
    const rows = affs.filter(a => !q || norm(a.name).includes(q));
    if (!rows.length) { list.innerHTML = emptyBox('🔍', 'لا توجد شركة أو مذخر بهذا الاسم'); return; }
    const row = a => `
      <div class="company-row" style="--h:${hueOf(a.name)}">
        <button class="company-open" data-company="${esc(a.name)}">
          <span class="kind-dot${a.kind === 'warehouse' ? ' wh' : ''}">${esc(a.name.trim().charAt(0))}</span>
          <span class="cname">${esc(a.name)}</span>
          <span class="count">${a.reps.length} ${a.reps.length === 1 ? 'مندوب' : 'مندوبين'}</span>
        </button>
        <button class="mini edit" data-rename="${esc(a.kind + '|' + a.name)}" aria-label="تعديل الاسم">${ICON_EDIT}</button>
        <button class="mini del" data-delcomp="${esc(a.kind + '|' + a.name)}" aria-label="حذف">${ICON_DEL}</button>
      </div>`;
    const comps = rows.filter(a => a.kind === 'company');
    const whs = rows.filter(a => a.kind === 'warehouse');
    list.innerHTML =
      (comps.length ? `<div class="section-label">الشركات</div><div class="company-group">${comps.map(row).join('')}</div>` : '') +
      (whs.length ? `<div class="section-label">المذاخر</div><div class="company-group">${whs.map(row).join('')}</div>` : '');
    return;
  }

  // Reps tab
  if (!q) { list.innerHTML = sorted.map(r => repCard(r)).join(''); return; }

  const qDigits = digitsOnly(state.query);
  const results = [];
  for (const rep of sorted) {
    const hits = affiliations(rep).filter(a => norm(a.name).includes(q));
    const other = norm(rep.name).includes(q) || norm(rep.notes || '').includes(q) ||
      (qDigits.length >= 3 && (digitsOnly(rep.phone).includes(qDigits) || digitsOnly(rep.waPhone || '').includes(qDigits)));
    if (hits.length || other) results.push({ rep, hits });
  }
  if (!results.length) { list.innerHTML = emptyBox('🔍', `لا توجد نتائج لـ "<b>${esc(state.query)}</b>"`); return; }

  const exclusive = results.filter(r => r.hits.length && r.hits.length === affiliations(r.rep).length);
  const shared = results.filter(r => r.hits.length && r.hits.length < affiliations(r.rep).length);
  const byName = results.filter(r => !r.hits.length);
  const section = (label, arr) => arr.length
    ? `<div class="section-label">${label} (${arr.length})</div>${arr.map(r => repCard(r.rep, r.hits)).join('')}` : '';
  list.innerHTML =
    section('مندوبين على هذه الجهة فقط', exclusive) +
    section('مندوبين على هذه الجهة وجهات أخرى', shared) +
    section('نتائج حسب الاسم أو الرقم', byName);
}

// ------------------------------------------------------------------
//  Chip input (companies / warehouses)
// ------------------------------------------------------------------
class ChipInput {
  constructor(root) {
    this.root = root;
    this.kind = root.dataset.kind === 'warehouses' ? 'warehouse' : 'company';
    this.values = [];
    this.input = $('input', root);
    this.chipsEl = $('.chips', root);
    this.suggestEl = $('.suggest', root);
    $('.chip-entry button', root).addEventListener('click', () => { this.addFromInput(); this.input.focus(); });
    this.input.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); this.addFromInput(); }
    });
    this.input.addEventListener('input', () => {
      if (/[,،]/.test(this.input.value)) {
        const parts = this.input.value.split(/[,،]/);
        this.input.value = parts.pop();
        parts.forEach(p => this.add(p));
      }
      this.renderSuggest();
    });
    this.chipsEl.addEventListener('click', e => {
      const i = e.target.closest('[data-rm]')?.dataset.rm;
      if (i != null) { this.values.splice(+i, 1); this.render(); }
    });
    this.suggestEl.addEventListener('click', e => {
      const v = e.target.closest('[data-sug]')?.dataset.sug;
      if (v) { this.add(v); this.input.value = ''; this.renderSuggest(); }
    });
  }
  set(values) { this.values = [...(values || [])]; this.input.value = ''; this.render(); }
  get() { this.addFromInput(); return [...this.values]; }
  addFromInput() { if (this.input.value.trim()) { this.add(this.input.value); this.input.value = ''; this.renderSuggest(); } }
  add(v) {
    v = v.trim().replace(/\s+/g, ' ');
    if (!v || this.values.some(x => norm(x) === norm(v))) return;
    // Reuse the existing spelling so the same company is never stored twice.
    const existing = allAffiliations().find(a => a.kind === this.kind && norm(a.name) === norm(v));
    this.values.push(existing ? existing.name : v);
    this.render();
  }
  render() {
    const wh = this.kind === 'warehouse' ? ' wh' : '';
    this.chipsEl.innerHTML = this.values
      .map((v, i) => `<span class="chip${wh}" style="--h:${hueOf(v)}">${esc(v)}<button type="button" data-rm="${i}" aria-label="حذف">×</button></span>`)
      .join('');
    this.renderSuggest();
  }
  renderSuggest() {
    const q = norm(this.input.value);
    const taken = new Set(this.values.map(norm));
    const sug = allAffiliations()
      .filter(a => a.kind === this.kind && !taken.has(norm(a.name)) && (!q || norm(a.name).includes(q)))
      .slice(0, 8);
    this.suggestEl.innerHTML = sug.map(a => `<button type="button" data-sug="${esc(a.name)}">+ ${esc(a.name)}</button>`).join('');
  }
}

// ------------------------------------------------------------------
//  Sheets
// ------------------------------------------------------------------
function openSheet(el) { $('#toast').hidden = true; el.hidden = false; document.body.style.overflow = 'hidden'; }
function closeSheet(el) { el.hidden = true; if (!$$('.sheet-wrap').some(s => !s.hidden)) document.body.style.overflow = ''; }
$$('.sheet-wrap').forEach(w => w.addEventListener('click', e => { if (e.target.closest('[data-close]')) closeSheet(w); }));
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') $$('.sheet-wrap').filter(s => !s.hidden).forEach(closeSheet);
});

const companiesInput = new ChipInput($('.chips-input[data-kind="companies"]'));
const warehousesInput = new ChipInput($('.chips-input[data-kind="warehouses"]'));
let editingId = null;

function openRepForm(rep = null) {
  editingId = rep?.id || null;
  $('#repSheetTitle').textContent = rep ? 'تعديل المندوب' : 'مندوب جديد';
  $('#fName').value = rep?.name || '';
  $('#fPhone').value = rep?.phone || '';
  $('#fNotes').value = rep?.notes || '';
  companiesInput.set(rep?.companies);
  warehousesInput.set(rep?.warehouses);
  $('#fWaPhone').value = rep?.waPhone || '';
  setWaMode(rep?.noWhatsapp ? 'none' : rep?.waPhone ? 'other' : 'same');
  $('#deleteRepBtn').hidden = !rep;
  updatePhoneHint();
  openSheet($('#repSheet'));
  if (!rep) setTimeout(() => $('#fName').focus(), 300);
}

function updatePhoneHint() {
  const d = digitsOnly($('#fPhone').value);
  const hint = $('#phoneHint');
  const tail = d.replace(/^0+/, '').slice(-9);
  const dup = tail.length >= 7 && state.reps.find(r => r.id !== editingId && digitsOnly(r.phone).endsWith(tail));
  if (dup) { hint.textContent = `⚠️ هذا الرقم مسجّل مسبقاً باسم: ${dup.name}`; hint.className = 'hint warn'; }
  else { hint.textContent = ''; hint.className = 'hint'; }
  updateWaHint();
}
$('#fPhone').addEventListener('input', updatePhoneHint);

// WhatsApp: same number / another number / no WhatsApp
let waMode = 'same';
function setWaMode(mode) {
  waMode = mode;
  $$('#waToggle button').forEach(b => b.classList.toggle('active', b.dataset.wa === mode));
  $('#fWaPhone').hidden = mode !== 'other';
  updateWaHint();
}
function updateWaHint() {
  const hint = $('#waHint');
  const src = waMode === 'other' ? $('#fWaPhone').value : $('#fPhone').value;
  if (waMode === 'none') hint.textContent = 'عند الضغط على رقمه ما يظهر زر الواتساب، ويظهر بدله زر دعوة برسالة SMS.';
  else if (digitsOnly(src).length >= 7) hint.innerHTML = `يفتح الواتساب على: <bdi dir="ltr">+${esc(toIntl(src))}</bdi>`;
  else hint.textContent = '';
}
$('#waToggle').addEventListener('click', e => {
  const b = e.target.closest('[data-wa]');
  if (!b) return;
  setWaMode(b.dataset.wa);
  if (waMode === 'other') $('#fWaPhone').focus();
});
$('#fWaPhone').addEventListener('input', updateWaHint);

$('#repForm').addEventListener('submit', e => {
  e.preventDefault();
  const name = $('#fName').value.trim();
  const phone = toLatinDigits($('#fPhone').value).trim();
  if (!name) { toast('اكتب اسم المندوب'); $('#fName').focus(); return; }
  if (digitsOnly(phone).length < 6) { toast('اكتب رقم موبايل صحيح'); $('#fPhone').focus(); return; }
  const waPhone = waMode === 'other' ? toLatinDigits($('#fWaPhone').value).trim() : '';
  if (waMode === 'other' && digitsOnly(waPhone).length < 6) { toast('اكتب رقم الواتساب'); $('#fWaPhone').focus(); return; }
  const existing = state.reps.find(r => r.id === editingId);
  const rep = {
    id: editingId || uid(),
    name,
    phone,
    waPhone,
    noWhatsapp: waMode === 'none',
    companies: companiesInput.get(),
    warehouses: warehousesInput.get(),
    notes: $('#fNotes').value.trim(),
    createdAt: existing?.createdAt || Date.now(),
    updatedAt: Date.now(),
  };
  // Not awaited: Firestore applies the change locally right away and syncs when online.
  state.store.save(rep).catch(err => toast('تعذّر الحفظ: ' + err.message, 4000));
  closeSheet($('#repSheet'));
  toast(editingId ? 'تم حفظ التعديل ✓' : 'تمت إضافة المندوب ✓');
});

function deleteRep(rep) {
  if (!rep || !confirm(`حذف المندوب "${rep.name}" نهائياً؟`)) return false;
  state.store.remove(rep.id).catch(err => toast('تعذّر الحذف: ' + err.message, 4000));
  toast('تم حذف المندوب');
  return true;
}
$('#deleteRepBtn').addEventListener('click', () => {
  if (deleteRep(state.reps.find(r => r.id === editingId))) closeSheet($('#repSheet'));
});

// Rename / delete a company or warehouse across every rep that has it.
const splitKey = k => { const i = k.indexOf('|'); return [k.slice(0, i), k.slice(i + 1)]; };
const fieldOf = kind => (kind === 'warehouse' ? 'warehouses' : 'companies');
function updateAffiliation(kind, name, mapFn) {
  const field = fieldOf(kind);
  for (const rep of state.reps) {
    const list = rep[field] || [];
    if (!list.some(x => norm(x) === norm(name))) continue;
    const next = [];
    for (const x of list) {
      const v = norm(x) === norm(name) ? mapFn(x) : x;
      if (v && !next.some(y => norm(y) === norm(v))) next.push(v);
    }
    state.store.save({ ...rep, [field]: next, updatedAt: Date.now() }).catch(err => toast('تعذّر الحفظ: ' + err.message, 4000));
  }
}
function renameAffiliation(kind, name) {
  const label = kind === 'warehouse' ? 'المذخر' : 'الشركة';
  const v = prompt(`الاسم الجديد لـ${label} "${name}":`, name);
  if (v == null || !v.trim() || v.trim() === name) return;
  updateAffiliation(kind, name, () => v.trim().replace(/\s+/g, ' '));
  toast(`تم تعديل اسم ${label} ✓`);
}
function deleteAffiliation(kind, name) {
  const label = kind === 'warehouse' ? 'المذخر' : 'الشركة';
  if (!confirm(`حذف ${label} "${name}" من كل المندوبين؟\n(المندوبين أنفسهم لا يُحذفون)`)) return;
  updateAffiliation(kind, name, () => null);
  toast(`تم حذف ${label}`);
}

// Call options
let callingRep = null;
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function smsHref(rep) {
  const body = `مرحباً ${rep.name}، حاولت أتواصل معك على الواتساب لكن رقمك ما عليه حساب واتساب. ` +
    `تقدر تحمّل الواتساب من هنا: https://www.whatsapp.com/download`;
  // iPhone uses "&body=", Android uses "?body="
  return `sms:${cleanTel(rep.phone)}${isIOS ? '&' : '?'}body=${encodeURIComponent(body)}`;
}
function openCall(rep) {
  callingRep = rep;
  const noWa = !!rep.noWhatsapp;
  $('#callTitle').innerHTML = `<b>${esc(rep.name)}</b><span dir="ltr">${esc(prettyPhone(rep.phone))}</span>`;
  $('#waLink').hidden = noWa;
  $('#noWaNote').hidden = !noWa;
  $('#smsLink').hidden = !noWa;
  if (noWa) $('#smsLink').href = smsHref(rep);
  else {
    $('#waLink').href = `https://wa.me/${toIntl(rep.waPhone || rep.phone)}`;
    $('#waLabel').innerHTML = rep.waPhone
      ? `واتساب <small dir="ltr">(${esc(prettyPhone(rep.waPhone))})</small>` : 'واتساب';
  }
  $('#telLink').href = `tel:${cleanTel(rep.phone)}`;
  $('#toggleWaBtn').textContent = noWa
    ? '✅ صار عنده واتساب؟ اضغط هنا لتفعيله'
    : 'الرقم ما عليه واتساب؟ اضغط هنا لتسجيله';
  openSheet($('#callSheet'));
}
$('#toggleWaBtn').addEventListener('click', () => {
  const rep = state.reps.find(r => r.id === callingRep.id) || callingRep;
  const updated = { ...rep, noWhatsapp: !rep.noWhatsapp, updatedAt: Date.now() };
  state.store.save(updated).catch(err => toast('تعذّر الحفظ: ' + err.message, 4000));
  openCall(updated);
  toast(updated.noWhatsapp ? 'تم تسجيله: بدون واتساب' : 'تم تفعيل الواتساب ✓');
});
['#waLink', '#telLink', '#smsLink'].forEach(s =>
  $(s).addEventListener('click', () => setTimeout(() => closeSheet($('#callSheet')), 300)));
$('#copyBtn').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(cleanTel(callingRep.phone)); toast('تم نسخ الرقم'); }
  catch { toast(cleanTel(callingRep.phone)); }
  closeSheet($('#callSheet'));
});

// ------------------------------------------------------------------
//  Main view events
// ------------------------------------------------------------------
$('#list').addEventListener('click', e => {
  const call = e.target.closest('[data-call]');
  if (call) return openCall(state.reps.find(r => r.id === call.dataset.call));
  const edit = e.target.closest('[data-edit]');
  if (edit) return openRepForm(state.reps.find(r => r.id === edit.dataset.edit));
  const del = e.target.closest('[data-del]');
  if (del) return deleteRep(state.reps.find(r => r.id === del.dataset.del));
  const ren = e.target.closest('[data-rename]');
  if (ren) return renameAffiliation(...splitKey(ren.dataset.rename));
  const dc = e.target.closest('[data-delcomp]');
  if (dc) return deleteAffiliation(...splitKey(dc.dataset.delcomp));
  const comp = e.target.closest('[data-company]');
  if (comp) { setQuery(comp.dataset.company); state.tab = 'reps'; render(); window.scrollTo(0, 0); }
});

function setQuery(q) {
  state.query = q;
  $('#searchInput').value = q;
  $('#clearSearch').hidden = !q;
}
$('#searchInput').addEventListener('input', e => { setQuery(e.target.value); render(); });
$('#searchInput').addEventListener('keydown', e => { if (e.key === 'Enter') e.target.blur(); });
$('#clearSearch').addEventListener('click', () => { setQuery(''); render(); $('#searchInput').focus(); });
$('#tabs').addEventListener('click', e => {
  const b = e.target.closest('[data-tab]');
  if (b) { state.tab = b.dataset.tab; render(); }
});
$('#addBtn').addEventListener('click', () => openRepForm());

// Settings
$('#settingsBtn').addEventListener('click', () => {
  $('#sName').textContent = state.user.name;
  $('#sEmail').textContent = state.user.email;
  $('#sMode').textContent = state.store.mode === 'cloud'
    ? '☁️ البيانات محفوظة سحابياً على إيميلك'
    : '⚠️ وضع تجريبي: البيانات على هذا الجهاز فقط (لم يتم ربط Firebase)';
  $('#countryCode').value = getCountryCode();
  openSheet($('#settingsSheet'));
});
$('#countryCode').addEventListener('change', e => {
  const v = digitsOnly(e.target.value);
  if (v) localStorage.setItem('countryCode', v);
  e.target.value = getCountryCode();
});
$('#logoutBtn').addEventListener('click', () => {
  if (!confirm('تسجيل الخروج؟ بياناتك تبقى محفوظة وترجع عند الدخول بنفس الإيميل.')) return;
  localStorage.removeItem('user');
  location.reload();
});
$('#exportBtn').addEventListener('click', async () => {
  const data = JSON.stringify({ exportedAt: new Date().toISOString(), reps: state.reps }, null, 2);
  const fileName = `mandoobeen-${new Date().toISOString().slice(0, 10)}.json`;
  const file = new File([data], fileName, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'نسخة احتياطية - المندوبين' }); } catch {}
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});
$('#importInput').addEventListener('change', async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const parsed = JSON.parse(await f.text());
    const reps = Array.isArray(parsed) ? parsed : parsed.reps;
    if (!Array.isArray(reps)) throw new Error('bad file');
    if (!confirm(`استيراد ${reps.length} مندوب؟ (المندوبين الحاليين يبقون كما هم)`)) return;
    for (const r of reps) {
      if (!r?.name || !r?.phone) continue;
      state.store.save({
        id: r.id || uid(), name: String(r.name), phone: String(r.phone),
        companies: r.companies || [], warehouses: r.warehouses || [], notes: r.notes || '',
        waPhone: r.waPhone || '', noWhatsapp: !!r.noWhatsapp,
        createdAt: r.createdAt || Date.now(), updatedAt: Date.now(),
      }).catch(() => {});
    }
    toast('تم الاستيراد ✓');
  } catch { toast('الملف غير صالح'); }
});

// ------------------------------------------------------------------
//  Login & startup
// ------------------------------------------------------------------
async function start(user) {
  state.user = user;
  $('#loginView').hidden = true;
  $('#mainView').hidden = false;
  $('#helloText').textContent = `أهلاً ${user.name} 👋`;
  $('#list').innerHTML = emptyBox('⏳', 'جاري التحميل…');
  try {
    state.store = FB_CONFIG ? await createCloudStore(user.email, user.name) : createLocalStore(user.email);
  } catch (err) {
    console.error(err);
    $('#list').innerHTML = emptyBox('📡', 'تعذّر الاتصال بقاعدة البيانات.<br>تأكد من الإنترنت ثم أعد فتح البرنامج.');
    return;
  }
  if (state.store.mode === 'cloud') migrateLocalToCloud(user.email);
  state.store.subscribe(
    reps => { state.reps = reps; render(); },
    err => {
      console.error(err);
      const msg = err.code === 'permission-denied'
        ? 'قاعدة البيانات رفضت الاتصال: تأكد من لصق قواعد firestore.rules في Firebase ← Firestore ← Rules'
        : err.code === 'not-found' || /database .* does not exist/i.test(err.message)
          ? 'لم يتم إنشاء Firestore Database بعد في مشروع Firebase'
          : 'خطأ في قاعدة البيانات: ' + err.message;
      $('#list').innerHTML = emptyBox('⚠️', esc(msg));
    }
  );
}

// Reps saved on this device before Firebase was connected are uploaded once, so nothing is lost.
function migrateLocalToCloud(email) {
  const key = 'reps:' + email;
  let local = [];
  try { local = JSON.parse(localStorage.getItem(key)) || []; } catch {}
  if (!local.length) return;
  Promise.all(local.map(r => state.store.save(r)))
    .then(() => { localStorage.removeItem(key); toast(`تم رفع ${local.length} مندوب من الجهاز إلى السحابة ☁️`, 3500); })
    .catch(err => console.error('migration failed', err));
}

$('#loginForm').addEventListener('submit', e => {
  e.preventDefault();
  const name = $('#loginName').value.trim();
  const email = $('#loginEmail').value.trim().toLowerCase();
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { toast('اكتب الاسم وإيميل صحيح'); return; }
  const user = { name, email };
  localStorage.setItem('user', JSON.stringify(user));
  start(user);
});

(function init() {
  let user = null;
  try { user = JSON.parse(localStorage.getItem('user')); } catch {}
  if (user?.email) start(user);
  else {
    $('#loginView').hidden = false;
    if (!FB_CONFIG) $('#modeNote').textContent = 'وضع تجريبي: البيانات تُحفظ على هذا الجهاز فقط حتى يتم ربط Firebase.';
  }
  // Service worker (offline + install) only works over http(s), not when opened as a file.
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
})();
