'use strict';

/**
 * The one definition of "a read from a git host that did not work" (Doctrine 1,
 * 4). A refused or failed read is NOT a missing file.
 *
 * Measured 2026-11-14: a hosted scan of a Gluecron repo read ~200 files one
 * request each; the host answered 71 of 202 requests with HTTP 429 (per-IP
 * limit, 1000/min) and every refusal was folded into "no content", so the scan
 * finished "complete" on roughly a third fewer files with no mention of it.
 *
 * Three outcomes, never two:
 *   ok         the host answered 2xx
 *   absent     the host answered 404 (the file is not there at that ref)
 *   unreadable 429 / 5xx / 408 / network error / timeout after the bounded
 *              retries, or any other refusal (401/403...): we do NOT know
 *
 * Pure apart from the injected `sleep` / `now`; no I/O of its own.
 */

/**
 * The bounds. Measured 2026-11-14: the host allows an authenticated caller 400
 * requests/min per client address on /api/v2 (100 anonymous), shared by ALL
 * GateTest activity from that address. So: 4 reads in flight but request
 * starts at least 400ms apart = 150/min for one scan; two queue-drain lanes
 * scanning at once use 300, leaving 100 for status posts and everything else.
 * 4 attempts per read (3 retries); a wait is the host's Retry-After, else 500ms
 * doubling, capped at 15s each and 30s in total per read, so a read that stays
 * refused ends as unreadable (the scan: not checked), never a hang. When
 * X-RateLimit-Remaining drops to 40 or less every worker pauses 1.5s. A
 * 200-file scan therefore takes ~80s rather than 4s; the scan's wall-clock
 * deadline still applies and what it leaves unread is reported.
 */
const READ_POLICY = Object.freeze({
  maxAttempts: 4,
  baseDelayMs: 500,
  maxWaitMs: 15000,
  maxTotalWaitMs: 30000,
  concurrency: 4,
  minIntervalMs: 400,
  lowRemaining: 40,
  lowRemainingHoldMs: 1500,
});

const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504]);

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Is this failure the host's capacity or the network (retry later), rather than a verdict on the repo? */
function isTransient(status) {
  return status === null || status === undefined || RETRYABLE.has(status);
}

/** A response header from a plain object, a Headers-like `{get}`, or nothing. */
function headerOf(res, name) {
  const h = res && res.headers;
  if (!h) return null;
  if (typeof h.get === 'function') return h.get(name);
  const key = Object.keys(h).find((k) => k.toLowerCase() === name);
  return key ? h[key] : null;
}

/**
 * Retry-After as milliseconds: delta-seconds or an HTTP date. Null when absent
 * or unparseable. Not capped here (the caller caps).
 */
function parseRetryAfter(value, nowMs) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(Array.isArray(value) ? value[0] : value).trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
  const when = Date.parse(text);
  return Number.isNaN(when) ? null : Math.max(0, when - nowMs);
}

/** Reject after `ms` (real timer) unless `promise` settles first; Infinity = no race. */
function withTimeout(promise, ms) {
  if (!Number.isFinite(ms)) return promise;
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('scan deadline reached')), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Read once with bounded retries.
 *
 * @param {() => Promise<{status:number, headers?:object}>} doRequest
 * @param {{deadlineMs?:number, policy?:object, sleep?:(ms:number)=>Promise<void>, now?:()=>number, onThrottle?:(ms:number)=>void}} [deps]
 * @returns {Promise<{kind:'ok'|'absent'|'unreadable', status:number|string|null, attempts:number, response:object|null, error?:string}>}
 */
async function readWithRetry(doRequest, deps = {}) {
  const policy = { ...READ_POLICY, ...(deps.policy || {}) };
  const sleep = deps.sleep || realSleep;
  const now = deps.now || Date.now;
  let last = { status: null, error: 'no attempt made' };
  let waited = 0;
  let attempts = 0;
  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    let res = null;
    // The scan's wall-clock deadline bounds every attempt: past it nothing more
    // is asked, and a request in flight is abandoned at it (a host that hangs
    // would otherwise cost the per-request timeout on every attempt).
    const remaining = deps.deadlineMs ? deps.deadlineMs - now() : Infinity;
    if (remaining <= 0) {
      return { kind: 'unreadable', status: 'deadline', attempts, response: null, error: 'scan deadline reached' };
    }
    try {
      res = await withTimeout(doRequest(), remaining);
    } catch (err) {
      last = { status: null, error: err && err.message ? String(err.message) : 'network error' };
    }
    if (res) {
      const status = Number(res.status) || 0;
      if (status >= 200 && status < 300) {
        const left = Number(headerOf(res, 'x-ratelimit-remaining'));
        if (headerOf(res, 'x-ratelimit-remaining') !== null && left <= policy.lowRemaining && deps.onThrottle) deps.onThrottle(policy.lowRemainingHoldMs);
        return { kind: 'ok', status, attempts: attempt, response: res };
      }
      if (status === 404) return { kind: 'absent', status, attempts: attempt, response: res };
      last = { status, error: `HTTP ${status}` };
      const retryAfter = parseRetryAfter(headerOf(res, 'retry-after'), now());
      // 403 is a refusal, not a rate limit, unless the host says when to come back.
      const retryable = RETRYABLE.has(status) || (status === 403 && retryAfter !== null);
      if (!retryable) return { kind: 'unreadable', status, attempts: attempt, response: res, error: last.error };
      if (attempt < policy.maxAttempts) {
        const wait = Math.min(retryAfter !== null ? retryAfter : policy.baseDelayMs * 2 ** (attempt - 1), policy.maxWaitMs);
        if (waited + wait > policy.maxTotalWaitMs) { attempts = attempt; break; }
        waited += wait;
        if (deps.onThrottle) deps.onThrottle(wait);
        await sleep(wait);
      }
    } else if (attempt < policy.maxAttempts) {
      const wait = Math.min(policy.baseDelayMs * 2 ** (attempt - 1), policy.maxWaitMs);
      if (waited + wait > policy.maxTotalWaitMs) { attempts = attempt; break; }
      waited += wait;
      await sleep(wait);
    }
    attempts = attempt;
  }
  return { kind: 'unreadable', status: last.status, attempts, response: null, error: last.error };
}

/**
 * A pacer: `acquire()` resolves when this caller may start a request, never
 * sooner than `minIntervalMs` after the previous start. `holdFor(ms)` pushes
 * every later start back (a 429 on one worker pauses all of them).
 */
function makePacer({ minIntervalMs = READ_POLICY.minIntervalMs, sleep = realSleep, now = Date.now } = {}) {
  let nextStart = 0;
  return {
    async acquire() {
      const t = now();
      const start = Math.max(t, nextStart);
      nextStart = start + minIntervalMs;
      if (start > t) await sleep(start - t);
    },
    holdFor(ms) {
      nextStart = Math.max(nextStart, now() + ms);
    },
  };
}

/** A read tally: which files could not be read, with the status codes. */
function makeCoverage() {
  const statuses = {};
  let intended = 0;
  let unread = 0;
  const unreadPaths = [];
  return {
    attempt() { intended++; },
    fail(path, status) {
      unread++;
      const key = status === null || status === undefined ? 'network' : String(status);
      statuses[key] = (statuses[key] || 0) + 1;
      if (unreadPaths.length < 20) unreadPaths.push(path);
    },
    /** Files the deadline stopped us before we tried: unread, status 'deadline'. */
    skipped(count) {
      if (count <= 0) return;
      intended += count;
      unread += count;
      statuses.deadline = (statuses.deadline || 0) + count;
    },
    result() { return { intended, unread, statuses: { ...statuses }, unreadPaths: [...unreadPaths] }; },
  };
}

const { createHash } = require('crypto');

/**
 * The text of a contents response, or null when the body is not usable content.
 * `content: ""` with base64 is a legitimate 0-byte file (returns ""), distinct
 * from a missing `content`, a non-string, or any other encoding (null).
 * `integrity` (the Gluecron branch) also checks the decoded bytes against the
 * response's own `size` and git blob `sha` when present.
 */
function usableContent(payload, integrity = false) {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload;
  if (typeof p.content !== 'string' || p.encoding !== 'base64') return null;
  // Strict standard base64: Buffer.from is lenient ("!!@@##" decodes to ""), so a
  // garbled body would read as an empty file. The Gluecron host's lead confirmed
  // (2026-11-14, from the code production runs and live responses): `content` is
  // Node Buffer.toString("base64"), standard alphabet, `=` padded, no line breaks,
  // and binary files have the same shape. GitHub documents the same alphabet with
  // a newline every 60 characters (whitespace is stripped). Padding is therefore
  // required; unpadded input and base64url (- _) are rejected.
  const compact = p.content.replace(/\s+/g, '');
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) return null;
  const bytes = Buffer.from(compact, 'base64');
  if (integrity) {
    // The tree listing's per-entry sha is not threaded to this read, so the
    // response's own sha is the check.
    if (typeof p.size === 'number' && bytes.length !== p.size) return null;
    if (typeof p.sha === 'string' && p.sha !== '') {
      const blobSha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'); // gluecron:allow-static-scan — git's own blob object id (sha1 by protocol), compared for integrity, never a security hash
      if (blobSha !== p.sha.toLowerCase()) return null;
    }
  }
  return bytes.toString('utf-8');
}

/** The Gluecron listing cap (entries) and the size past which a scoping hint is given. */
const GLUECRON_TREE_CAP = 50000;
const TREE_SIZE_WARN_THRESHOLD = 50000;

/** The listing as `{paths, truncated, warning}`: blobs only, the 50,000-entry cap and size warnings applied. */
function treeResultOf(owner, repo, ref, payload) {
  const paths = (payload.tree || []).filter((f) => f.type === 'blob').map((f) => f.path);
  // The host lists at most 50,000 entries and its behaviour past that is unknown:
  // no flag and exactly 50,000 entries is treated as truncated, never as complete.
  const atListingCap = (payload.tree || []).length === GLUECRON_TREE_CAP;
  const truncated = payload.truncated === true || atListingCap;
  let warning = null;
  if (truncated) {
    warning = atListingCap && payload.truncated !== true
      ? `Gluecron tree response holds exactly ${GLUECRON_TREE_CAP} entries, the listing cap — treated as truncated, more may exist.`
      : `Gluecron tree response truncated — ${paths.length} paths visible, more exist.`;
    console.warn(`[fetchTree] ${owner}/${repo}@${ref}: ${warning}`);
  } else if (paths.length > TREE_SIZE_WARN_THRESHOLD) {
    warning = `Repository has ${paths.length} files — consider scoping via .gatetestignore.`;
  }
  return { paths, truncated, warning };
}

/** The deps one load's reads share: the job's host, the scan deadline and one pacer. */
function makeReadDeps(given, host, deadlineMs) {
  const readDeps = { ...(given || {}) };
  if (host && !readDeps.host) readDeps.host = host;
  if (deadlineMs && readDeps.deadlineMs === undefined) readDeps.deadlineMs = deadlineMs;
  if (!readDeps.pacer) {
    readDeps.pacer = makePacer({
      minIntervalMs: (readDeps.policy && readDeps.policy.minIntervalMs) ?? READ_POLICY.minIntervalMs,
      sleep: readDeps.sleep,
      now: readDeps.now,
    });
  }
  return readDeps;
}

module.exports = { usableContent, treeResultOf, makeReadDeps, isTransient, READ_POLICY, readWithRetry, makePacer, makeCoverage, parseRetryAfter, headerOf };
