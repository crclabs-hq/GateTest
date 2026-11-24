'use strict';
/**
 * Error capture for the scan worker paths (supervisor, engine thread, tick and running routes).
 *
 * One Sentry setup (website/sentry.server.config.ts, scrubbed by lib/sentry-scrubber.js). DSN-gated: with
 * SENTRY_DSN unset this does nothing and says so ({ state: 'not_checked' }), never a silent "sent".
 * Supervisor and engine thread are not the Next server, so no client exists there; the helper starts the
 * same SDK with the same scrubber, no PII and no local variables.
 *
 * What leaves the process is a FRESH error of fixed text: an allow-listed class, an allow-listed code and the
 * place. NEVER the message (it can quote file content, a customer regex, owner/repo or a path), the stack or the cause.
 */

const { scrubEvent, scrubBreadcrumb } = require('./sentry-scrubber');

// Only these leave the process about an error. The free-text message never does: it can quote a file's
// content, a customer's regex, an owner/repo or a relative path, and no redactor can know which words are private.
const NAMES = new Set(['Error', 'TypeError', 'SyntaxError', 'RangeError', 'ReferenceError', 'URIError', 'EvalError', 'AggregateError', 'DataCloneError', 'AbortError', 'TimeoutError']);
const CODE = /^(?:E[A-Z0-9]{2,20}|ERR_[A-Z0-9_]{1,60})$/;

/** The error class, from the allow-list; anything else is just "Error". */
function safeName(err) {
  return err && typeof err.name === 'string' && NAMES.has(err.name) ? err.name : 'Error';
}

/** The error code (ENOENT, ETIMEDOUT, ERR_*) when it has that exact shape, else null. */
function safeCode(err) {
  return err && typeof err.code === 'string' && CODE.test(err.code) ? err.code : null;
}

function safeWhere(where) {
  return String(where).replace(/[^\w:.-]/g, '').slice(0, 60);
}

/** The fixed-text Error sent in place of the original: class, code and place only. No message, no stack, no cause. */
function sanitisedError(err, where) {
  const name = safeName(err);
  const code = safeCode(err);
  const out = new Error(`worker failure: ${name}${code ? ` ${code}` : ''} in ${safeWhere(where)}`);
  out.name = name;
  out.stack = `${name}: ${out.message}`;
  return out;
}

function sdk() {
  return require('@sentry/nextjs');
}

function ensureClient(Sentry, env) {
  if (Sentry.getClient && Sentry.getClient()) return;
  Sentry.init({
    dsn: env.SENTRY_DSN,
    sendDefaultPii: false,
    includeLocalVariables: false,
    tracesSampleRate: 0,
    beforeSend: (event) => { try { return scrubEvent(event); } catch { return null; } },
    beforeBreadcrumb: (bc) => { try { return scrubBreadcrumb(bc); } catch { return null; } },
  });
}

/**
 * Report a caught failure. Never throws and never blocks the caller.
 * @returns {{state:'sent'|'not_checked', reason?:string}}
 */
function captureWorkerError(err, where, deps = {}) {
  const env = deps.env || process.env;
  if (!env.SENTRY_DSN) return { state: 'not_checked', reason: 'SENTRY_DSN is not set' };
  try {
    const Sentry = deps.sentry || sdk();
    if (!deps.sentry) ensureClient(Sentry, env);
    const e = sanitisedError(err, where);
    Sentry.captureException(e, { tags: { where: safeWhere(where) }, fingerprint: ['scan-worker', safeWhere(where), e.name, safeCode(err) || 'nocode'] });
    return { state: 'sent' };
  } catch (e) { // error-ok — capture is best effort and must never fail the worker path it reports on
    return { state: 'not_checked', reason: `capture failed: ${e && e.name ? e.name : 'Error'}` };
  }
}

module.exports = { captureWorkerError, sanitisedError };
