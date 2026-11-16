'use strict';

/**
 * The one way a route reads a JSON request body as a plain object, with a size bound.
 *
 * `await req.json()` happily returns `null`, an array, a number or a string, and
 * the next line (`body.url`) then throws a TypeError the framework turns into a
 * bare 500. It also buffers whatever the client sends. This reads at most
 * MAX_JSON_BODY_BYTES and answers one of three things:
 *
 *   const r = await readJsonBody(req);
 *   if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status }); // 400 or 413
 *   const body = r.body; // a plain object; its fields are still `unknown`
 *
 * 413 comes from the Content-Length header when it is present (nothing is read),
 * and from a capped read of the stream otherwise (a lying or absent header cannot
 * make the route buffer more than the cap). Callers today post URLs (about 2 KB)
 * and memory values (64 KB, customer-memory.ts); a route that really takes more
 * passes its own `maxBytes`.
 *
 * `readJsonObject` is the older shape (object or null) for callers that do not
 * need to tell 413 from 400.
 */

const MAX_JSON_BODY_BYTES = 1024 * 1024;

/** @param {unknown} value */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {any} req */
function declaredLength(req) {
  const h = req && req.headers && typeof req.headers.get === 'function' ? req.headers.get('content-length') : null;
  if (h === null || h === undefined || h === '') return null;
  const n = Number(h);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** The body text, at most `maxBytes` of it, or null when the stream is larger. */
async function readCapped(stream, maxBytes) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* error-ok: the stream may already be closed; the request is refused either way */ }
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.byteLength; }
  return new TextDecoder().decode(all);
}

/**
 * @param {any} req
 * @param {{ maxBytes?: number }} [opts]
 * @returns {Promise<{ ok: true, body: Record<string, unknown> } | { ok: false, status: 400 | 413, error: string }>}
 */
async function readJsonBody(req, { maxBytes = MAX_JSON_BODY_BYTES } = {}) {
  const tooLarge = { ok: false, status: 413, error: 'Request body too large' };
  const declared = declaredLength(req);
  if (declared !== null && declared > maxBytes) return tooLarge;

  let parsed;
  try {
    if (req && req.body && typeof req.body.getReader === 'function') {
      const text = await readCapped(req.body, maxBytes);
      if (text === null) return tooLarge;
      parsed = JSON.parse(text);
    } else {
      parsed = await req.json(); // a request with no stream (test doubles): nothing to cap
    }
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON body' }; // error-ok: unparseable input is the caller's 400
  }
  return isPlainObject(parsed) ? { ok: true, body: parsed } : { ok: false, status: 400, error: 'Invalid JSON body' };
}

/** @param {any} req
 *  @returns {Promise<Record<string, unknown> | null>} */
async function readJsonObject(req) {
  const r = await readJsonBody(req);
  return r.ok ? r.body : null;
}

module.exports = { readJsonBody, readJsonObject, isPlainObject, MAX_JSON_BODY_BYTES };
