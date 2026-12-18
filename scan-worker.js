import { processCapture } from './scanner.js';

self.onmessage = async e => {
  const { id, blob, opts } = e.data;
  try {
    const r = await processCapture(blob, opts);
    self.postMessage({ id, ok: true, result: r });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
};
