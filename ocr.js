// قراءة القائمة بالذكاء الاصطناعي (Claude) — يستخرج اسم المذخر ورقم القائمة والمواد والكميات
const SDK_URL = 'https://esm.sh/@anthropic-ai/sdk@1.22.0';
const MODEL = 'claude-opus-5-5';

const SYSTEM = `You read photographed purchase invoices for a pharmacy in Iraq. The invoices come from drug warehouses / distributors (in Arabic: مذخر, plural مذاخر). They may be printed or handwritten, in Arabic, English, or both. Drug and product names are usually written in English.

Extract:
- supplier: the name of the warehouse/company that issued the invoice (the seller, usually in the header or stamp). Not the pharmacy that bought.
- invoice_number: the invoice number exactly as printed (digits/letters only, no label).
- invoice_date: the date printed on the invoice as written (empty string if none).
- items: every product row, top to bottom, with name (as written, keep strength/form such as "500mg tab"), quantity, bonus/free quantity (بونص / مجاني / هدية, empty if none), unit price, and expiry if printed. Use western digits. Empty string for a field that is not on the invoice.
- total: the invoice total as printed, or empty string.

Set readable=false when you cannot confidently read the supplier, the invoice number, or the name or quantity of any item row because the photo is blurry, cut off, too dark, has glare, or is at too steep an angle. Then explain in "problem" in short, simple Iraqi-friendly Arabic what is wrong and how to retake the photo (for example: "الصورة مهزوزة، ثبّت الهاتف وصوّر مرة أخرى" or "الجزء الأسفل من القائمة مقطوع"). Still fill in everything you could read.
If the page is a continuation page of a multi-page invoice (no header), leave supplier and invoice_number empty and do not mark it unreadable only for that reason.
Set is_invoice=false if the image is not a purchase invoice/list at all, and explain in "problem" in Arabic.
When everything is clear, readable=true and problem is an empty string. Never guess a value you cannot read.`;

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['is_invoice', 'readable', 'problem', 'supplier', 'invoice_number', 'invoice_date', 'total', 'items'],
  properties: {
    is_invoice: { type: 'boolean' },
    readable: { type: 'boolean' },
    problem: { type: 'string' },
    supplier: { type: 'string' },
    invoice_number: { type: 'string' },
    invoice_date: { type: 'string' },
    total: { type: 'string' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'quantity', 'bonus', 'price', 'expiry'],
        properties: {
          name: { type: 'string' },
          quantity: { type: 'string' },
          bonus: { type: 'string' },
          price: { type: 'string' },
          expiry: { type: 'string' },
        },
      },
    },
  },
};

export class OcrError extends Error {
  constructor(code, message) { super(message); this.code = code; }   // code: auth | network | refusal | other
}

let sdkPromise = null;
let client = null, clientKey = null;
async function getClient(apiKey) {
  if (!sdkPromise) sdkPromise = import(SDK_URL).catch(e => { sdkPromise = null; throw e; });
  const mod = await sdkPromise;
  if (!client || clientKey !== apiKey) {
    client = new mod.default({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 2, timeout: 180_000 });
    clientKey = apiKey;
  }
  return { client, Anthropic: mod.default };
}

const blobToBase64 = b => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result).split(',')[1]);
  r.onerror = () => rej(r.error);
  r.readAsDataURL(b);
});

export async function readInvoice(apiKey, imageBlob) {
  let sdk;
  try { sdk = await getClient(apiKey); } catch { throw new OcrError('network', 'تعذّر تحميل أداة القراءة'); }
  const { client, Anthropic } = sdk;
  const data = await blobToBase64(imageBlob);
  let res;
  try {
    res = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: SYSTEM,
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } },
          { type: 'text', text: 'Read this invoice.' },
        ],
      }],
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) throw new OcrError('auth', 'مفتاح القراءة غير صحيح');
    if (e instanceof Anthropic.RateLimitError) throw new OcrError('network', 'ضغط على الخدمة، ستتم المحاولة لاحقاً');
    if (e instanceof Anthropic.APIConnectionError) throw new OcrError('network', 'لا يوجد اتصال');
    if (e instanceof Anthropic.APIError && e.status === 400 && /credit|billing|balance/i.test(e.message)) throw new OcrError('auth', 'رصيد حساب القراءة منتهٍ');
    throw new OcrError('other', e?.message || 'خطأ في القراءة');
  }
  if (res.stop_reason === 'refusal') throw new OcrError('refusal', 'تعذّرت قراءة هذه الصورة');
  if (res.stop_reason === 'max_tokens') throw new OcrError('other', 'القائمة طويلة جداً');
  const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('');
  try { return JSON.parse(text); } catch { throw new OcrError('other', 'رد غير مفهوم'); }
}
