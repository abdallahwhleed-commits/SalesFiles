// معالجة صورة القائمة لتصبح مثل الماسح الضوئي:
// 1) اكتشاف حواف الورقة  2) تعديل المنظور (الورقة مستقيمة)  3) تبييض الخلفية وتوضيح الكتابة
// يعمل داخل Worker (OffscreenCanvas) أو في الصفحة مباشرة.

const ORIG_MAX = 2400;   // الصورة الأصلية المحفوظة على الهاتف (لإعادة القص لاحقاً)
const OUT_MAX = 2200;    // الصورة النهائية
const MAX_BYTES = 680_000;

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas'); c.width = w; c.height = h; return c;
}
const ctx2d = c => c.getContext('2d', { willReadFrequently: true });
function toBlob(c, q) {
  return c.convertToBlob ? c.convertToBlob({ type: 'image/jpeg', quality: q })
    : new Promise(r => c.toBlob(r, 'image/jpeg', q));
}
function drawScaled(src, max, quality = 'high') {
  const s = Math.min(1, max / Math.max(src.width, src.height));
  const c = makeCanvas(Math.max(1, Math.round(src.width * s)), Math.max(1, Math.round(src.height * s)));
  const x = ctx2d(c); x.imageSmoothingQuality = quality; x.drawImage(src, 0, 0, c.width, c.height);
  return c;
}

/* ---------------- اكتشاف الورقة ---------------- */
function boxBlur(a, w, h, r) {
  const tmp = new Float32Array(a.length);
  for (let y = 0; y < h; y++) {
    let s = 0, n = 0; const o = y * w;
    for (let x = -r; x < w; x++) {
      if (x + r < w) { s += a[o + x + r]; n++; }
      if (x - r - 1 >= 0) { s -= a[o + x - r - 1]; n--; }
      if (x >= 0) tmp[o + x] = s / n;
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let y = -r; y < h; y++) {
      if (y + r < h) { s += tmp[(y + r) * w + x]; n++; }
      if (y - r - 1 >= 0) { s -= tmp[(y - r - 1) * w + x]; n--; }
      if (y >= 0) a[y * w + x] = s / n;
    }
  }
}
function otsu(v) {
  const hist = new Float64Array(256);
  for (let i = 0; i < v.length; i++) hist[Math.max(0, Math.min(255, v[i] | 0))]++;
  let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sB = 0, wB = 0, best = 0, t = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i]; if (!wB) continue;
    const wF = v.length - wB; if (!wF) break;
    sB += i * hist[i];
    const mB = sB / wB, mF = (sum - sB) / wF, between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; t = i; }
  }
  return t;
}
function convexHull(pts) {
  pts.sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lo = [], up = [];
  for (const p of pts) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
  for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
  lo.pop(); up.pop();
  return lo.concat(up);
}
const polyArea = q => {
  let a = 0; for (let i = 0; i < q.length; i++) { const p = q[i], n = q[(i + 1) % q.length]; a += p.x * n.y - n.x * p.y; }
  return Math.abs(a) / 2;
};
export function orderQuad(q) {
  const cx = q.reduce((s, p) => s + p.x, 0) / 4, cy = q.reduce((s, p) => s + p.y, 0) / 4;
  const s = q.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  let k = 0; s.forEach((p, i) => { if (p.x + p.y < s[k].x + s[k].y) k = i; });
  return s.slice(k).concat(s.slice(0, k)); // أعلى يسار، أعلى يمين، أسفل يمين، أسفل يسار
}
function bestQuad(hull) {
  const pick = f => hull.reduce((b, p) => (f(p) > f(b) ? p : b), hull[0]);
  let q = [pick(p => -p.x - p.y), pick(p => p.x - p.y), pick(p => p.x + p.y), pick(p => p.y - p.x)];
  let area = polyArea(q);
  for (let it = 0; it < 8; it++) {
    let improved = false;
    for (let k = 0; k < 4; k++) {
      for (const p of hull) {
        const t = q.slice(); t[k] = p;
        const a = polyArea(t);
        if (a > area + 0.5) { q = t; area = a; improved = true; }
      }
    }
    if (!improved) break;
  }
  return orderQuad(q);
}

export function detectQuad(src) {
  const c = drawScaled(src, 420);
  const w = c.width, h = c.height;
  const d = ctx2d(c).getImageData(0, 0, w, h).data;
  const v = new Float32Array(w * h);
  for (let i = 0, j = 0; i < v.length; i++, j += 4) {
    const r = d[j], g = d[j + 1], b = d[j + 2];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    v[i] = 0.299 * r + 0.587 * g + 0.114 * b - 0.9 * (mx - mn);   // الورق: فاتح وقليل الألوان
  }
  boxBlur(v, w, h, 3);
  const t = otsu(v);
  // أكبر منطقة فاتحة متصلة
  const lab = new Int32Array(w * h).fill(-1);
  let bestId = -1, bestSize = 0, id = 0;
  const stack = new Int32Array(w * h);
  for (let i = 0; i < v.length; i++) {
    if (lab[i] !== -1 || v[i] <= t) continue;
    let sp = 0, size = 0; stack[sp++] = i; lab[i] = id;
    while (sp) {
      const k = stack[--sp]; size++;
      const x = k % w, y = (k / w) | 0;
      if (x > 0 && lab[k - 1] === -1 && v[k - 1] > t) { lab[k - 1] = id; stack[sp++] = k - 1; }
      if (x < w - 1 && lab[k + 1] === -1 && v[k + 1] > t) { lab[k + 1] = id; stack[sp++] = k + 1; }
      if (y > 0 && lab[k - w] === -1 && v[k - w] > t) { lab[k - w] = id; stack[sp++] = k - w; }
      if (y < h - 1 && lab[k + w] === -1 && v[k + w] > t) { lab[k + w] = id; stack[sp++] = k + w; }
    }
    if (size > bestSize) { bestSize = size; bestId = id; }
    id++;
  }
  if (bestSize < 0.12 * w * h) return null;
  const pts = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const k = y * w + x; if (lab[k] !== bestId) continue;
    if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || lab[k - 1] !== bestId || lab[k + 1] !== bestId || lab[k - w] !== bestId || lab[k + w] !== bestId) pts.push({ x, y });
  }
  const hull = convexHull(pts);
  if (hull.length < 4) return null;
  const q = bestQuad(hull);
  if (polyArea(q) < 0.15 * w * h) return null;
  const sx = src.width / w, sy = src.height / h;
  return q.map(p => ({ x: Math.min(src.width, Math.max(0, (p.x + 0.5) * sx)), y: Math.min(src.height, Math.max(0, (p.y + 0.5) * sy)) }));
}

/* ---------------- تعديل المنظور ---------------- */
function solve(A, b) {               // حذف غاوسي 8×8
  const n = b.length;
  for (let i = 0; i < n; i++) {
    let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]]; [b[i], b[p]] = [b[p], b[i]];
    for (let r = i + 1; r < n; r++) {
      const f = A[r][i] / A[i][i];
      for (let c = i; c < n; c++) A[r][c] -= f * A[i][c];
      b[r] -= f * b[i];
    }
  }
  const x = new Array(n);
  for (let i = n - 1; i >= 0; i--) { let s = b[i]; for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c]; x[i] = s / A[i][i]; }
  return x;
}
function homography(from, to) {        // يحوّل from → to
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = from[i], { x: u, y: v } = to[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  return solve(A, b);
}
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function warp(srcCanvas, quad) {
  const [tl, tr, br, bl] = quad;
  let W = Math.max(dist(tl, tr), dist(bl, br)), H = Math.max(dist(tl, bl), dist(tr, br));
  const s = Math.min(1, OUT_MAX / Math.max(W, H));
  W = Math.max(10, Math.round(W * s)); H = Math.max(10, Math.round(H * s));
  const sw = srcCanvas.width, sh = srcCanvas.height;
  const src = ctx2d(srcCanvas).getImageData(0, 0, sw, sh).data;
  const out = makeCanvas(W, H);
  const oc = ctx2d(out);
  const img = oc.createImageData(W, H), o = img.data;
  const h = homography([{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W, y: H }, { x: 0, y: H }], quad);
  let j = 0;
  for (let y = 0; y < H; y++) {
    const yy = y + 0.5;
    for (let x = 0; x < W; x++, j += 4) {
      const xx = x + 0.5;
      const den = h[6] * xx + h[7] * yy + 1;
      let fx = (h[0] * xx + h[1] * yy + h[2]) / den - 0.5, fy = (h[3] * xx + h[4] * yy + h[5]) / den - 0.5;
      if (fx < 0) fx = 0; else if (fx > sw - 1.001) fx = sw - 1.001;
      if (fy < 0) fy = 0; else if (fy > sh - 1.001) fy = sh - 1.001;
      const x0 = fx | 0, y0 = fy | 0, ax = fx - x0, ay = fy - y0;
      const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
      for (let c = 0; c < 3; c++) {
        const top = src[i00 + c] + (src[i10 + c] - src[i00 + c]) * ax;
        const bot = src[i01 + c] + (src[i11 + c] - src[i01 + c]) * ax;
        o[j + c] = top + (bot - top) * ay;
      }
      o[j + 3] = 255;
    }
  }
  oc.putImageData(img, 0, 0);
  return out;
}

function rotate(c, rot) {
  rot = ((rot % 360) + 360) % 360;
  if (!rot) return c;
  const r = makeCanvas(rot === 180 ? c.width : c.height, rot === 180 ? c.height : c.width);
  const x = ctx2d(r);
  x.translate(r.width / 2, r.height / 2); x.rotate(rot * Math.PI / 180);
  x.drawImage(c, -c.width / 2, -c.height / 2);
  return r;
}

/* ---------------- تبييض الورقة وتوضيح الكتابة ---------------- */
function enhance(c) {
  const W = c.width, H = c.height;
  // تقدير لون الورقة (الخلفية) في كل منطقة: تصغير ← أكبر قيمة (يمسح الكتابة) ← تنعيم ← تكبير
  const f = 12;
  const sw = Math.max(3, Math.round(W / f)), sh = Math.max(3, Math.round(H / f));
  const small = makeCanvas(sw, sh); const sx = ctx2d(small);
  sx.imageSmoothingQuality = 'high'; sx.drawImage(c, 0, 0, sw, sh);
  const sd = sx.getImageData(0, 0, sw, sh);
  const a = sd.data, m = new Uint8ClampedArray(a.length);
  const R = 2;
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    let r = 0, g = 0, b = 0;
    for (let dy = -R; dy <= R; dy++) {
      const yy = Math.min(sh - 1, Math.max(0, y + dy));
      for (let dx = -R; dx <= R; dx++) {
        const k = (yy * sw + Math.min(sw - 1, Math.max(0, x + dx))) * 4;
        if (a[k] > r) r = a[k]; if (a[k + 1] > g) g = a[k + 1]; if (a[k + 2] > b) b = a[k + 2];
      }
    }
    const k = (y * sw + x) * 4; m[k] = r; m[k + 1] = g; m[k + 2] = b; m[k + 3] = 255;
  }
  sd.data.set(m); sx.putImageData(sd, 0, 0);
  const bgC = makeCanvas(W, H); const bx = ctx2d(bgC);
  bx.filter = 'blur(6px)'; bx.imageSmoothingQuality = 'high';
  bx.drawImage(small, 0, 0, W, H);
  const bg = bx.getImageData(0, 0, W, H).data;
  const cx = ctx2d(c);
  const img = cx.getImageData(0, 0, W, H), p = img.data;
  const lut = new Uint8ClampedArray(1101);
  for (let i = 0; i <= 1100; i++) {
    const n = i / 1000;                          // نسبة البكسل إلى لون الورقة
    let t = (n - 0.32) / (0.90 - 0.32); t = t < 0 ? 0 : t > 1 ? 1 : t;
    lut[i] = Math.round(255 * Math.pow(t, 1.5));
  }
  for (let i = 0; i < p.length; i += 4) {
    for (let ch = 0; ch < 3; ch++) {
      const n = Math.min(1100, ((p[i + ch] * 1000) / Math.max(40, bg[i + ch])) | 0);
      p[i + ch] = lut[n];
    }
  }
  cx.putImageData(img, 0, 0);
  return c;
}

async function encodeFull(c) {
  let q = 0.8, cur = c, blob = await toBlob(cur, q);
  while (blob.size > MAX_BYTES && (q > 0.5 || cur.width > 1000)) {
    if (q > 0.55) q -= 0.08; else cur = drawScaled(cur, Math.max(cur.width, cur.height) * 0.85);
    blob = await toBlob(cur, q);
  }
  return blob;
}

/**
 * يعالج صورة كاملة.
 * opts.quad: زوايا الورقة بإحداثيات الصورة الأصلية المحفوظة (إذا لم تُعطَ تُكتشف تلقائياً)
 * opts.rot: تدوير 0/90/180/270
 */
export async function processCapture(blob, opts = {}) {
  const bmp = await createImageBitmap(blob);
  const base = drawScaled(bmp, ORIG_MAX);
  bmp.close?.();
  let quad = opts.quad || null, detected = false;
  if (!quad) { quad = detectQuad(base); detected = !!quad; }
  if (!quad) quad = [{ x: 0, y: 0 }, { x: base.width, y: 0 }, { x: base.width, y: base.height }, { x: 0, y: base.height }];
  const rot = opts.rot || 0;
  const doc = enhance(rotate(warp(base, quad), rot));
  const [full, thumb, orig] = await Promise.all([
    encodeFull(doc),
    toBlob(drawScaled(doc, 420), 0.7),
    opts.keepOrig === false ? null : toBlob(base, 0.85),
  ]);
  return { full, thumb, orig, quad, rot, detected, width: base.width, height: base.height };
}
