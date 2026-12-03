'use strict';
// AUD-2: parses a large music request body and validates/decodes its base64 audio off the main thread,
// so a 9 MB upload never delays the 20 ms voice mixer clock. Runs only when music is enabled.
const { parentPort, workerData } = require('node:worker_threads');
const { uploadBytes } = require('./music-library');

try {
  const text = Buffer.from(workerData.buffer, 0, workerData.length).toString('utf8');
  let body;
  try { body = JSON.parse(text); } catch { body = null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw Object.assign(Error('Body must be a JSON object.'), { status: 400 });
  let bytes = null;
  if (body.action === 'upload') {
    const decoded = uploadBytes(body.base64);
    bytes = new Uint8Array(decoded.length);
    bytes.set(decoded);
    delete body.base64;
  }
  parentPort.postMessage({ body, bytes }, bytes ? [bytes.buffer] : []);
} catch (error) {
  parentPort.postMessage({ error: { status: error.status || 400, message: error.status ? error.message : 'Body must be a JSON object.' } });
}
