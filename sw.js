// يجعل البرنامج يفتح فوراً وبدون إنترنت
const VERSION = 'v2';
const SHELL = [
  './', 'index.html', 'styles.css', 'app.js', 'sha256.js', 'db.js', 'cloud.js', 'ocr.js',
  'scanner.js', 'scan-worker.js', 'firebase-config.js',
  'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png',
];
const FB_HOST = 'www.gstatic.com';
const SDK_HOST = 'esm.sh';

self.addEventListener('install', e => {
  e.waitUntil(caches.open('shell-' + VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(k => k.startsWith('shell-') && k !== 'shell-' + VERSION).map(k => caches.delete(k))
  )).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // ملفات Firebase: من الذاكرة أولاً (لا تتغير لأنها مرقّمة بالإصدار)
  if ((url.host === FB_HOST && url.pathname.startsWith('/firebasejs/')) || url.host === SDK_HOST) {
    e.respondWith(caches.open('firebase-lib').then(async c => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) c.put(req, res.clone());
      return res;
    }));
    return;
  }

  // ملفات البرنامج: تُعرض فوراً من الذاكرة وتُحدَّث بالخلفية
  if (url.origin === self.location.origin) {
    e.respondWith(caches.open('shell-' + VERSION).then(async c => {
      const hit = await c.match(req, { ignoreSearch: true });
      const net = fetch(req).then(res => { if (res.ok) c.put(req, res.clone()); return res; }).catch(() => null);
      if (hit) { e.waitUntil(net); return hit; }
      return (await net) || (req.mode === 'navigate' ? c.match('index.html') : Response.error());
    }));
  }
});
