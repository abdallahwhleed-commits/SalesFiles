import { makeVariants, straighten, compressForCloud } from './scanner.js';

self.onmessage = async e => {
  const { id, op, blob, opts } = e.data;
  try {
    const result = op === 'straighten' ? await straighten(blob, opts)
      : op === 'cloud' ? await compressForCloud(blob)
      : await makeVariants(blob);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
};
