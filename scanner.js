// معالجة الصور في الخلفية — الصورة الأصلية لا تُعدَّل أبداً.
// makeVariants: صورة مصغرة للعرض السريع في قائمة اليوم
// straighten: تقويم الورقة يدوياً (عند الطلب فقط) بدون أي تبييض أو فلاتر

const THUMB_MAX = 420;
const STRAIGHT_MAX = 3600;

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas'); c.width = w; c.height = h; return c;
}
const ctx2d = c => c.getContext('2d', { willReadFrequently: true });
function toBlob(c, q) {
  return c.convertToBlob ? c.convertToBlob({ type: 'image/jpeg', quality: q })
    : new Promise(r => c.toBlob(r, 'image/jpeg', q));
}
function drawAt(src, scale) {
  const c = makeCanvas(Math.max(1, Math.round(src.width * scale)), Math.max(1, Math.round(src.height * scale)));
  const x = ctx2d(c);
  x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
  x.drawImage(src, 0, 0, c.width, c.height);
  return c;
}

async function variantsOf(src) {
  const thumb = await toBlob(drawAt(src, Math.min(1, THUMB_MAX / Math.max(src.width, src.height))), 0.75);
  return { thumb, width: src.width, height: src.height };
}

/** صورة مصغرة للعرض. الأصل لا يُلمس. */
export async function makeVariants(blob) {
  const bmp = await createImageBitmap(blob);           // يحترم اتجاه الصورة (EXIF)
  try { return await variantsOf(bmp); } finally { bmp.close?.(); }
}

/**
 * نسخة مضغوطة للسحابة (Firestore): تُحفظ في مستند واحد، وحد المستند 1 ميغابايت.
 * نبدأ بأعلى جودة ونصغّر فقط إذا تجاوز الحجم الحد، حتى تبقى الكتابة واضحة.
 */
export const CLOUD_MAX_BYTES = 900_000;
const CLOUD_STEPS = [[2400, 0.82], [2000, 0.8], [1800, 0.75], [1600, 0.7], [1400, 0.65], [1200, 0.6]];
export async function compressForCloud(blob) {
  const bmp = await createImageBitmap(blob);
  try {
    let out = null;
    for (const [side, q] of CLOUD_STEPS) {
      const c = drawAt(bmp, Math.min(1, side / Math.max(bmp.width, bmp.height)));
      out = await toBlob(c, q);
      if (out.size <= CLOUD_MAX_BYTES) return out;
    }
    return out;   // نادر جداً: صورة صغيرة لكنها لا تنضغط
  } finally { bmp.close?.(); }
}

/* ---------------- تقويم المنظور (يدوي) ---------------- */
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
function homography(from, to) {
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
  W = Math.max(10, Math.round(W)); H = Math.max(10, Math.round(H));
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

/**
 * تقويم الورقة: quad بإحداثيات الصورة الأصلية (بعد تطبيق اتجاهها)، rot = 0/90/180/270.
 * بدون تبييض أو تغيير ألوان — فقط قص وتقويم وتدوير.
 */
export async function straighten(blob, { quad, rot = 0 }) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, STRAIGHT_MAX / Math.max(bmp.width, bmp.height));
  const base = drawAt(bmp, s);
  bmp.close?.();
  const q = quad.map(p => ({ x: p.x * s, y: p.y * s }));
  const out = rotate(warp(base, q), rot);
  const [full, v] = await Promise.all([toBlob(out, 0.93), variantsOf(out)]);
  return { full, thumb: v.thumb, quad, rot };
}
