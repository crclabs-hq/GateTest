'use strict';

/**
 * Bounded FormData request body reader (GT-F.148).
 *
 * Enforces a hard byte cap before parsing `multipart/form-data` or
 * `application/x-www-form-urlencoded` bodies:
 *   - Rejects oversized declared `Content-Length` immediately (413) without reading.
 *   - Cancels chunked streams and streams with a lying small `Content-Length`
 *     as soon as accumulated bytes exceed `maxBytes` (413).
 *   - Parses the capped bytes via the Fetch API `Response#formData()` so
 *     multipart boundary extraction and URL-encoded parsing stay spec-compliant.
 *   - Falls back to `req.formData()` only for test doubles with no `body` stream.
 */

const MAX_FORM_BODY_BYTES = 16 * 1024;

/** @param {any} req */
function declaredLength(req) {
  const h = req && req.headers && typeof req.headers.get === 'function' ? req.headers.get('content-length') : null;
  if (h === null || h === undefined || h === '') return null;
  const n = Number(h);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** @param {ReadableStream} stream @param {number} maxBytes */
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

/**
 * @param {any} req
 * @param {{ maxBytes?: number }} [opts]
 * @returns {Promise<{ ok: true, formData: FormData } | { ok: false, status: 400 | 413, error: string }>}
 */
async function readBoundedFormData(req, { maxBytes = MAX_FORM_BODY_BYTES } = {}) {
  const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : MAX_FORM_BODY_BYTES;
  const tooLarge = { ok: false, status: 413, error: 'Request body too large' };
  const declared = declaredLength(req);
  if (declared !== null && declared > cap) return tooLarge;

  try {
    if (req && req.body && typeof req.body.getReader === 'function') {
      const bytes = await readCappedBytes(req.body, cap);
      if (bytes === null) return tooLarge;
      const ct = req.headers && typeof req.headers.get === 'function' ? req.headers.get('content-type') : null;
      const formData = await new Response(bytes, { headers: ct ? { 'content-type': ct } : {} }).formData();
      return { ok: true, formData };
    }
    if (req && typeof req.formData === 'function') {
      return { ok: true, formData: await req.formData() };
    }
  } catch {
    return { ok: false, status: 400, error: 'Invalid form body' }; // error-ok: malformed form payload is the caller's 400
  }
  return { ok: false, status: 400, error: 'Invalid form body' };
}

module.exports = { readBoundedFormData, MAX_FORM_BODY_BYTES };
