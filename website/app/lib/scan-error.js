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

const { SHARE_RETENTION } = require('./share-retention');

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
    sentence: 'That is not a public GitHub repository address; use the form https://github.com/owner/repo.',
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
    sentence: 'We could not read this repository just now, and the fault is on our side, so nothing was scored.',
    glyph: 'failed', retry: true, local: true,
  },
  'host-unreachable': {
    sentence: 'GitHub could not be reached just now, so nothing was scored.',
    glyph: 'failed', retry: true, local: true,
  },
  'too-large': {
    sentence: 'This repository is too large for the free scan, so nothing was scored; the local command reads all of it.',
    glyph: 'notChecked', retry: false, local: true,
  },
  // Two different causes, two codes: the git host limiting OUR reads, and OUR
  // per-visitor limiter (free-suite-limit.ts) answering HTTP 429. The first
  // sentence used to be said for both, which was false for the second.
  'rate-limit': {
    sentence: 'The git host is limiting how fast we can read repositories, so nothing was scored; {retry}.',
    glyph: 'notChecked', retry: true, local: true,
  },
  'visitor-limit': {
    sentence: 'You can run one free scan every {window}; {retry}.',
    glyph: 'notChecked', retry: true, local: true,
  },
  busy: {
    // The page adds the retry button and the local command (retry/local below); the sentence stays one sentence.
    sentence: 'Not checked: nothing was scanned because our scanners are busy, so try again in a minute.',
    glyph: 'notChecked', retry: true, local: true,
  },
  timeout: {
    sentence: 'The scan ran out of time before it finished, so nothing was scored.',
    glyph: 'failed', retry: true, local: true,
  },
  'no-source': {
    sentence: 'This repository has no files the free suite reads, so nothing was scored.',
    glyph: 'notChecked', retry: false, local: true,
  },
  'stream-ended': {
    sentence: 'The scan stopped before it finished, so nothing was scored.',
    glyph: 'failed', retry: true, local: true,
  },
  network: {
    sentence: 'Your connection to GateTest dropped, so nothing was scored.',
    glyph: 'failed', retry: true, local: true,
  },
  'scan-failed': {
    sentence: 'The scan could not finish, so nothing was scored.',
    glyph: 'failed', retry: true, local: true,
  },
  'share-expired': {
    sentence: `This shared result has expired, links stop opening after ${SHARE_RETENTION}; run a new scan above.`,
    glyph: 'notChecked', retry: false, local: false,
  },
  'share-invalid': {
    sentence: 'This link is not a result GateTest issued, so it is not shown; run a new scan above.',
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
 * When to try again, in the visitor's words: "try again in 30 seconds", "try
 * again in 5 minutes", a clock time past 90 minutes, "try again now" once the
 * time has passed. No time given (or one that does not parse) is the honest
 * "try again in a few minutes", never a guessed number.
 * @param {unknown} retryAt ISO time
 * @param {number} [now]
 */
function retryPhrase(retryAt, now = Date.now()) {
  const t = typeof retryAt === 'string' ? Date.parse(retryAt) : NaN;
  if (!Number.isFinite(t)) return 'try again in a few minutes';
  const secs = Math.ceil((t - now) / 1000);
  if (secs <= 0) return 'try again now';
  if (secs <= 90) return `try again in ${secs} second${secs === 1 ? '' : 's'}`;
  const mins = Math.ceil(secs / 60);
  if (mins <= 90) return `try again in ${mins} minutes`;
  const d = new Date(t);
  return `try again after ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
}

/**
 * The per-visitor window in words ("10 seconds"); no usable number is the
 * honest "few seconds", never a guessed one.
 * @param {unknown} seconds
 */
function windowPhrase(seconds) {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 1
    ? `${Math.round(seconds)} second${Math.round(seconds) === 1 ? '' : 's'}`
    : 'few seconds';
}

/**
 * What the visitor sees for an error: its code (known, or `scan-failed`),
 * the sentence, the glyph and the two next-step switches.
 * @param {unknown} code
 * @param {{ retryAt?: unknown, now?: number, windowSeconds?: unknown }} [opts]
 * @returns {{ code: string, sentence: string, glyph: Glyph, retry: boolean, local: boolean }}
 */
function scanErrorView(code, opts = {}) {
  const known = isScanErrorCode(code) ? /** @type {string} */ (code) : FALLBACK_CODE;
  const spec = SCAN_ERRORS[known];
  return {
    code: known,
    sentence: spec.sentence
      .replace('{window}', windowPhrase(opts.windowSeconds))
      .replace('{retry}', retryPhrase(opts.retryAt, opts.now)),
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
  return scanErrorView(obj.code, { retryAt: obj.retryAt, windowSeconds: obj.windowSeconds });
}

/**
 * A non-200 answer to the stream request, before any event: the route's own
 * 400 is a bad URL, 429 a rate limit (with Retry-After when sent), 504 a
 * timeout at the proxy; anything else is `scan-failed`. A 429 is told apart by
 * the closed `code` in its body (`free_scan_limited`: our per-IP limiter;
 * `rate-limit`: the host's); a 429 with neither code (a proxy's) is
 * `scan-failed`, because naming a cause nobody confirmed is the false sentence.
 * @param {number} status
 * @param {{ retryAfter?: string | null, now?: number, code?: unknown, windowSeconds?: unknown }} [opts]
 */
function scanErrorFromHttp(status, opts = {}) {
  if (status === 400) return scanErrorView('bad-url');
  if (status === 403) return scanErrorView('private-or-missing');
  if (status === 404) return scanErrorView('repo-not-found');
  if (status === 413) return scanErrorView('too-large');
  if (status === 504 || status === 408) return scanErrorView('timeout');
  if (status === 429) {
    // Retry-After in seconds; a missing header is "no retry time", never "now".
    const raw = typeof opts.retryAfter === 'string' ? opts.retryAfter.trim() : '';
    const secs = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const now = typeof opts.now === 'number' ? opts.now : Date.now();
    const retryAt = Number.isFinite(secs) && secs >= 0 ? new Date(now + secs * 1000).toISOString() : undefined;
    // The wire code for our per-IP limiter is the API's `free_scan_limited` (api-error.js, one code per meaning); its view here is `visitor-limit`.
    const view = opts.code === 'free_scan_limited' ? 'visitor-limit' : opts.code === 'rate-limit' ? 'rate-limit' : null;
    if (!view) return scanErrorView(FALLBACK_CODE);
    return scanErrorView(view, { retryAt, now, windowSeconds: opts.windowSeconds });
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
  if (/git host returned HTTP 429|Merjax is busy/i.test(m)) return 'rate-limit';
  // A public Merjax repository whose archive the host does not have: nothing to read, not a credential fault.
  if (/is public but the git host returned no archive/i.test(m)) return 'no-source';
  if (/public archive for \S+ not found \(404\)|repository is private|requires a credential to view|does not exist or is private|could not find the repository \(404\)/i.test(m)) {
    return 'private-or-missing';
  }
  if (/too large|too many files|exceeds? the (?:file|size) (?:cap|limit)/i.test(m)) return 'too-large';
  if (/rate.?limit(?:ed)? .*anonymous|anonymous[^;]*rate.?limit|\(429\)|HTTP 429/i.test(m)) return 'rate-limit';
  if (/timed? ?out|ETIMEDOUT|AbortError|\baborted\b/i.test(m)) return 'timeout';
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|\bunreachable\b/i.test(m)) return 'host-unreachable';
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
