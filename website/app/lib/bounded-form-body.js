'use strict';

// Bounded FormData reader (GT-F.148): rejects oversized Content-Length or streamed bytes with HTTP 413.
const MAX_FORM_BODY_BYTES = 16 * 1024;
const getHeader = (req, name) => (req && req.headers && typeof req.headers.get === 'function' ? req.headers.get(name) : null);

function declaredLength(req) {
  const h = getHeader(req, 'content-length');
  const n = h === null || h === undefined || h === '' ? NaN : Number(h);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

async function readCappedBytes(stream, maxBytes) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const chunk = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value));
    total += chunk.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* error-ok: stream may already be closed; request is refused either way */ }
      return null;
    }
    chunks.push(chunk);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.byteLength; }
  return all;
}

/** @param {any} req @param {{ maxBytes?: number }} [opts] @returns {Promise<{ ok: true, formData: FormData } | { ok: false, status: 400 | 413, error: string }>} */
async function readBoundedFormData(req, { maxBytes = MAX_FORM_BODY_BYTES } = {}) {
  const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : MAX_FORM_BODY_BYTES;
  const tooLarge = { ok: false, status: 413, error: 'Request body too large' };
  const invalid = { ok: false, status: 400, error: 'Invalid form body' };
  const declared = declaredLength(req);
  if (declared !== null && declared > cap) return tooLarge;
  try {
    if (req && req.body && typeof req.body.getReader === 'function') {
      const bytes = await readCappedBytes(req.body, cap);
      if (bytes === null) return tooLarge;
      const ct = getHeader(req, 'content-type');
      return { ok: true, formData: await new Response(bytes, { headers: ct ? { 'content-type': ct } : {} }).formData() };
    }
    if (req && typeof req.formData === 'function') return { ok: true, formData: await req.formData() };
  } catch {
    return invalid; // error-ok: malformed form payload is the caller's 400
  }
  return invalid;
}

module.exports = { readBoundedFormData, MAX_FORM_BODY_BYTES };
