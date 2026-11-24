'use strict';
/**
 * Error capture for the scan worker paths (supervisor, engine thread, tick and running routes).
 *
 * One Sentry setup (website/sentry.server.config.ts, scrubbed by lib/sentry-scrubber.js). DSN-gated: with
 * SENTRY_DSN unset this does nothing and says so ({ state: 'not_checked' }), never a silent "sent".
 * Supervisor and engine thread are not the Next server, so no client exists there; the helper starts the
 * same SDK with the same scrubber, no PII and no local variables.
 *
 * What leaves the process is a FRESH error: a plain name, the message run through the shared redactor
 * (lib/feedback-redact.js) with paths and URLs replaced, no stack (a stack is file paths) and one tag.
 * Never the original error object, its cause, repo contents, tokens or paths.
 */

const { redactFeedbackText } = require('./feedback-redact');
const { scrubEvent, scrubBreadcrumb } = require('./sentry-scrubber');

const MAX_MESSAGE = 300;

/** The message an event may carry: redacted, paths and URLs removed, bounded. */
function safeMessage(err) {
  const raw = err && typeof err === 'object' && 'message' in err ? err.message : err;
  const text = String(raw == null ? '' : raw)
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
    .replace(/(?:[A-Za-z]:)?(?:[\\/][^\s\\/:'"]+){2,}/g, '[path]')
    .slice(0, 2000);
  return (redactFeedbackText(text) || '[unreadable]').slice(0, MAX_MESSAGE);
}

/** The sanitised Error that is sent in place of the original. */
function sanitisedError(err, where) {
  const name = err && typeof err.name === 'string' && /^[A-Za-z0-9_]{1,60}$/.test(err.name) ? err.name : 'Error';
  const out = new Error(safeMessage(err));
  out.name = name;
  out.stack = `${name}: ${out.message}\n    at ${String(where).replace(/[^\w:.-]/g, '').slice(0, 60)}`;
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
    Sentry.captureException(sanitisedError(err, where), { tags: { where: String(where).slice(0, 60) } });
    return { state: 'sent' };
  } catch (e) { // error-ok — capture is best effort and must never fail the worker path it reports on
    return { state: 'not_checked', reason: `capture failed: ${e && e.name ? e.name : 'Error'}` };
  }
}

module.exports = { captureWorkerError, sanitisedError, safeMessage };
