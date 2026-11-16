'use strict';
/**
 * The free scanner's error vocabulary — the ONE definition (Doctrine #4) the
 * playground stream route and the /playground page both import.
 *
 * Onboarding audit 2026-10-08 (docs/onboarding-audit/05-synthesis.md §3
 * "Errors", §7 PR 3): every error is one sentence, one next step and its code
 * in small type. Raw JSON never reaches the visitor. Measured that day: every
 * SSE error rendered its raw payload, because consumeSseStream called the
 * page's handler inside its JSON.parse try, so the handler's own throw on an
 * `error` event was caught as a parse failure and the handler ran a second
 * time with the unparsed text — the visitor read `{"error":"Cannot access …"}`.
 *
 * So the visitor never reads a server string: the server sends a `code`, the
 * page renders that code's sentence from this table, and an unknown or
 * missing code renders `scan-failed`. The raw cause stays in the server log.
 *
 * No sentence claims that someone was paged or notified: nobody is.
 */

/** @typedef {'pass'|'blocking'|'high'|'medium'|'low'|'notChecked'|'failed'|'queued'|'unavailable'|'running'} Glyph */

/**
 * @typedef {object} ScanErrorSpec
 * @property {string} sentence  one sentence; `{retry}` is filled for rate-limit
 * @property {Glyph} glyph      `failed` when something broke, `notChecked` when nothing was read
 * @property {boolean} retry    a "Try again" button makes sense
 * @property {boolean} local    the next step is the local CLI command
 */

/** @type {Readonly<Record<string, ScanErrorSpec>>} */
const SCAN_ERRORS = Object.freeze({
  'bad-url': {
    sentence: 'Use a public github.com repository URL, like https://github.com/owner/repo.',
    glyph: 'notChecked', retry: false, local: false,
  },
  'private-or-missing': {
    sentence: 'This repository is private or does not exist; private repos need the GitHub App, or run it locally.',
    glyph: 'notChecked', retry: false, local: true,
  },
  'repo-not-found': {
    sentence: 'Repository not found (check the owner and name); if it is private, it needs the GitHub App, or run it locally.',
    glyph: 'notChecked', retry: false, local: true,
  },
  'host-credential': {
    sentence: 'Our git-host read failed, not your repository, so nothing was scored.',
    glyph: 'failed', retry: true, local: true,
  },
  'rate-limit': {
    sentence: 'The git host\'s read limit is used up, so nothing was scored; {retry}.',
    glyph: 'notChecked', retry: true, local: true,
  },
  timeout: {
    sentence: 'The scan ran out of time, so nothing was scored.',
    glyph: 'failed', retry: true, local: true,
  },
  'no-source': {
    sentence: 'This repository has no files the free suite reads, so nothing was scored.',
    glyph: 'notChecked', retry: false, local: true,
  },
  'stream-ended': {
    sentence: 'The scan stopped before a result arrived, so nothing was scored.',
    glyph: 'failed', retry: true, local: true,
  },
  network: {
    sentence: 'The connection to GateTest dropped, so nothing was scored.',
    glyph: 'failed', retry: true, local: true,
  },
  'scan-failed': {
    sentence: 'The scan failed before a result, so nothing was scored.',
    glyph: 'failed', retry: true, local: true,
  },
  'share-invalid': {
    sentence: 'This shared link has expired or is not valid; run a new scan above.',
    glyph: 'notChecked', retry: false, local: false,
  },
  'share-unverified': {
    sentence: 'We could not verify this shared link, so it is not shown; run a new scan above.',
    glyph: 'failed', retry: false, local: false,
  },
});

const FALLBACK_CODE = 'scan-failed';

/** @param {unknown} code */
function isScanErrorCode(code) {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(SCAN_ERRORS, code);
}

/**
 * "retry after 10:00 UTC" from an ISO time, or the honest "the host gave no
 * retry time" when none was given or it does not parse. Never a guess.
 * @param {unknown} retryAt
 */
function retryPhrase(retryAt) {
  const t = typeof retryAt === 'string' ? Date.parse(retryAt) : NaN;
  if (!Number.isFinite(t)) return 'the host gave no retry time';
  const d = new Date(t);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `retry after ${hh}:${mm} UTC`;
}

/**
 * What the visitor sees for an error: its code (known, or `scan-failed`),
 * the sentence, the glyph and the two next-step switches.
 * @param {unknown} code
 * @param {{ retryAt?: unknown }} [opts]
 * @returns {{ code: string, sentence: string, glyph: Glyph, retry: boolean, local: boolean }}
 */
function scanErrorView(code, opts = {}) {
  const known = isScanErrorCode(code) ? /** @type {string} */ (code) : FALLBACK_CODE;
  const spec = SCAN_ERRORS[known];
  return {
    code: known,
    sentence: spec.sentence.replace('{retry}', retryPhrase(opts.retryAt)),
    glyph: spec.glyph,
    retry: spec.retry,
    local: spec.local,
  };
}

/**
 * Read a server-sent `error` event. Only the `code` (and an ISO `retryAt`)
 * is trusted; the event's own text is never shown, so a legacy payload, a
 * proxy's HTML or a raw JSON string all render as `scan-failed`.
 * @param {unknown} data
 */
function scanErrorFromEvent(data) {
  const obj = data && typeof data === 'object' ? /** @type {Record<string, unknown>} */ (data) : {};
  return scanErrorView(obj.code, { retryAt: obj.retryAt });
}

/**
 * A non-200 answer to the stream request, before any event: the route's own
 * 400 is a bad URL, 429 a rate limit (with Retry-After when sent), 504 a
 * timeout at the proxy; anything else is `scan-failed`.
 * @param {number} status
 * @param {{ retryAfter?: string | null, now?: number }} [opts]
 */
function scanErrorFromHttp(status, opts = {}) {
  if (status === 400) return scanErrorView('bad-url');
  if (status === 504 || status === 408) return scanErrorView('timeout');
  if (status === 429) {
    // Retry-After in seconds; a missing header is "no retry time", never "now".
    const raw = typeof opts.retryAfter === 'string' ? opts.retryAfter.trim() : '';
    const secs = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const now = typeof opts.now === 'number' ? opts.now : Date.now();
    const retryAt = Number.isFinite(secs) && secs >= 0 ? new Date(now + secs * 1000).toISOString() : undefined;
    return scanErrorView('rate-limit', { retryAt });
  }
  return scanErrorView(FALLBACK_CODE);
}

/**
 * Which code a failed repository read is. `loadRepoFiles` throws one composed
 * message naming every rung it tried (credentialed GitHub, Gluecron, the
 * public archive, the anonymous tree API — lib/gluecron-client.ts
 * `treeUnreadable`), so the decisive answer is the ANONYMOUS one: a 404 or
 * "private" there means the repository is private or missing whatever our own
 * credential said; a rate limit there is a rate limit; anything else is our
 * read failing, never the visitor's repository.
 * @param {unknown} message
 */
function classifyRepoReadFailure(message) {
  const m = typeof message === 'string' ? message : '';
  // The typed not-found from lib/gluecron-client.ts `RepoNotFoundError` (GT-F.67).
  if (/^repository(?: or ref)? not found \(check the owner/i.test(m)) return 'repo-not-found';
  // The git host itself refused the tree read (gluecron-client.ts retried it): a
  // limit on OUR reads, whatever the GitHub archive rung said about a repo it
  // never had (every Gluecron-only repo 404s there).
  if (/git host returned HTTP 429/i.test(m)) return 'rate-limit';
  if (/public archive for \S+ not found \(404\)|repository is private|requires a credential to view|does not exist or is private|could not find the repository \(404\)/i.test(m)) {
    return 'private-or-missing';
  }
  if (/rate.?limit(?:ed)? .*anonymous|anonymous[^;]*rate.?limit|\(429\)|HTTP 429/i.test(m)) return 'rate-limit';
  if (/timed? ?out|ETIMEDOUT|AbortError|\baborted\b/i.test(m)) return 'timeout';
  return 'host-credential';
}

/**
 * The `error` event body the stream route sends: the code and its sentence
 * (so a client that predates the code still shows a sentence, never a raw
 * cause), plus `retryAt` when known.
 * @param {string} code
 * @param {{ retryAt?: string }} [opts]
 */
function scanErrorEvent(code, opts = {}) {
  const view = scanErrorView(code, opts);
  return opts.retryAt ? { code: view.code, error: view.sentence, retryAt: opts.retryAt } : { code: view.code, error: view.sentence };
}

module.exports = {
  SCAN_ERRORS,
  FALLBACK_CODE,
  isScanErrorCode,
  scanErrorView,
  scanErrorFromEvent,
  scanErrorFromHttp,
  classifyRepoReadFailure,
  scanErrorEvent,
};
