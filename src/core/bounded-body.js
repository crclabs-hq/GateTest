'use strict';

/**
 * One definition (Doctrine #4) of how a scanner reads the body of a response
 * from a site it does not control.
 *
 * The defect it closes (audit 2026-11-16, ADR-018 section 1): a fetch's abort
 * timer was cleared as soon as the HEADERS arrived, and the body was then read
 * with `await res.text()`. A hostile target that answers promptly and then
 * trickles, or streams without end, held the web process and its memory for as
 * long as it liked. Here the caller's abort signal stays armed until the body is
 * fully read, the byte cap is hit, or the deadline fires, and the stream is
 * cancelled on either of the last two.
 *
 * What an incomplete read means (the contract every caller follows):
 *   - reason 'complete'  the whole body, within the cap.
 *   - reason 'cap'       the first `maxBytes` bytes; the rest was never read.
 *                        Callers that only ever wanted a prefix (the wp probes
 *                        always sliced the head) keep it. A caller that needs the
 *                        whole document (fetchLivePage) treats it as NOT CHECKED.
 *   - reason 'deadline'  the signal fired mid-body: the text is partial.
 *   - reason 'error'     the stream failed mid-body: the text is partial.
 * A partial body is never a pass: `readBoundedText` throws BodyIncompleteError
 * for the last two, which every caller's existing error path already reports as
 * "not checked".
 */

const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024;

class BodyIncompleteError extends Error {
  constructor(reason, bytes) {
    super(reason === 'deadline'
      ? `response body not fully read before the deadline (${bytes} bytes received)`
      : `response body failed mid-read (${bytes} bytes received)`);
    this.name = 'BodyIncompleteError';
    this.reason = reason;
    this.bytes = bytes;
  }
}

function capOf(maxBytes) {
  return Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_MAX_BODY_BYTES;
}

/** Resolves with ABORTED when `signal` fires (immediately if it already has). */
const ABORTED = Symbol('aborted');
function abortPromise(signal) {
  if (!signal) return { promise: new Promise(() => {}), dispose() {} };
  if (signal.aborted) return { promise: Promise.resolve(ABORTED), dispose() {} };
  let onAbort;
  const promise = new Promise((resolve) => { onAbort = () => resolve(ABORTED); signal.addEventListener('abort', onAbort, { once: true }); });
  return { promise, dispose() { signal.removeEventListener('abort', onAbort); } };
}

function finish(chunks, total, cap, reason) {
  const buf = Buffer.concat(chunks, total);
  const kept = buf.length > cap ? buf.subarray(0, cap) : buf;
  return { text: kept.toString('utf8'), bytes: kept.length, complete: reason === 'complete' || reason === 'cap', reason };
}

/** A response without a stream (a test double that only has text()). */
async function readViaText(res, cap, abort) {
  if (!res || typeof res.text !== 'function') return { text: '', bytes: 0, complete: true, reason: 'complete' };
  const got = await Promise.race([res.text().catch(() => ABORTED), abort.promise]);
  if (got === ABORTED) return { text: '', bytes: 0, complete: false, reason: 'error' };
  const buf = Buffer.from(String(got), 'utf8');
  return buf.length > cap
    ? { text: buf.subarray(0, cap).toString('utf8'), bytes: cap, complete: true, reason: 'cap' }
    : { text: String(got), bytes: buf.length, complete: true, reason: 'complete' };
}

/**
 * Read a response body with a byte cap and an armed abort signal. Never throws.
 *
 * @param {{ body?: any, text?: () => Promise<string> }} res
 * @param {{ maxBytes?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<{ text: string, bytes: number, complete: boolean, reason: 'complete'|'cap'|'deadline'|'error' }>}
 */
async function readBounded(res, opts = {}) {
  const cap = capOf(opts.maxBytes);
  const abort = abortPromise(opts.signal);
  try {
    const body = res && res.body;
    if (!body || typeof body.getReader !== 'function') {
      const r = await readViaText(res, cap, abort);
      return opts.signal && opts.signal.aborted && !r.complete ? { ...r, reason: 'deadline' } : r;
    }
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    let reason = 'complete';
    try {
      for (;;) {
        // A failed read becomes the 'error' sentinel here, so one abandoned at the deadline can never be an unhandled rejection.
        const pending = reader.read().catch(() => 'error');
        const step = await Promise.race([pending, abort.promise]);
        if (step === ABORTED) { reason = 'deadline'; break; }
        if (step === 'error') { reason = opts.signal && opts.signal.aborted ? 'deadline' : 'error'; break; }
        if (step.done) break;
        chunks.push(Buffer.from(step.value.buffer, step.value.byteOffset, step.value.byteLength));
        total += step.value.byteLength;
        if (total >= cap) { reason = 'cap'; break; }
      }
    } finally {
      if (reason !== 'complete') void reader.cancel().catch(() => false); // stop the transfer; free the socket (a stream that will not cancel is already dead)
    }
    return finish(chunks, total, cap, reason);
  } finally {
    abort.dispose();
  }
}

/**
 * The text of the body, or a thrown BodyIncompleteError when the read did not
 * finish (deadline, mid-stream failure). A body cut at the byte cap is returned:
 * the caller asked for a prefix.
 *
 * @param {object} res
 * @param {{ maxBytes?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<string>}
 */
async function readBoundedText(res, opts = {}) {
  const r = await readBounded(res, opts);
  if (!r.complete) throw new BodyIncompleteError(r.reason, r.bytes);
  return r.text;
}

module.exports = { readBounded, readBoundedText, BodyIncompleteError, DEFAULT_MAX_BODY_BYTES };
