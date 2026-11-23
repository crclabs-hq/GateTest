/**
 * Pure helpers + module-level store for the live self-scan badge.
 *
 * The route at `website/app/api/internal/self-scan-status/route.ts`
 * delegates to these helpers so the wire contract (HMAC, payload
 * shape, fail-closed behaviour) can be unit-tested from
 * `tests/self-scan-status-api.test.js` with `node --test` and no
 * network I/O.
 *
 * STORAGE STRATEGY — read this carefully.
 *
 * The latest self-scan result is held in a module-level variable
 * `_latest` plus a bounded ring buffer `_history` (max 30 entries).
 * Vercel serverless functions have one important caveat: module-level
 * state survives WITHIN a single warm function instance but NOT across
 * cold-start boundaries between instances. For this badge that's
 * acceptable because:
 *
 *   (a) the badge is a TRUST signal, not user-facing state — a brief
 *       cold-start "no-data" placeholder is honest, not a bug;
 *   (b) the CI self-scan job POSTs every run, so any cold instance
 *       warms up the next time CI runs (every PR + every push to main);
 *   (c) the badge component polls every 60s, so a freshly warmed
 *       instance with no data is replaced by a populated state within
 *       a minute of the next CI run;
 *   (d) we deliberately do NOT block on Postgres availability here —
 *       the publish step in CI is best-effort (fail-closed for security,
 *       fail-open for availability of the publish itself).
 *
 * Bible compliance: this is an OPT-IN exception to "no in-memory state
 * on Vercel serverless" — Craig has authorised this for the badge use
 * case specifically. NEVER copy this pattern for billing, scan results,
 * or any state that affects a user's wallet or data.
 *
 * Wire contract:
 *   POST /api/internal/self-scan-status
 *   Headers:
 *     X-Internal-Signature: sha256=<hmac(GATETEST_INTERNAL_TOKEN, rawBody)>
 *     Content-Type: application/json
 *   Body (JSON):
 *     {
 *       gateStatus: "PASSED" | "BLOCKED",
 *       errorCount: number,
 *       warningCount: number,
 *       modulesPassedCount: number,
 *       modulesTotalCount: number,
 *       scannedAt: string (ISO-8601),
 *       commitSha: string (7-40 hex chars)
 *     }
 *
 * Responses:
 *   200 { stored: true }                      — accepted
 *   400 { error: 'malformed' }                — body shape invalid
 *   401 { error: 'missing signature' }        — no header / no secret
 *   403 { error: 'invalid signature' }        — HMAC mismatch
 *   503 { error: 'secret not set' }           — env misconfigured (fail-closed)
 *
 *   GET  /api/internal/self-scan-status
 *     200 { gateStatus, errorCount, warningCount, modulesPassedCount,
 *           modulesTotalCount, scannedAt, commitSha, ageMinutes }
 *   OR
 *     200 { status: 'no-data', message: 'Awaiting first self-scan on the main branch' }
 */

const crypto = require('crypto');

const HISTORY_LIMIT = 30;

/**
 * The self-scan badge always measures the quick suite (`.github/workflows/ci.yml`,
 * job "Run quick self-scan against the gatetest repo itself" — `gatetest --suite
 * quick --parallel`). Every surface that shows this badge's module count must say
 * so, one definition, imported: the 2026-09-22 buyer walk read the live badge's
 * bare "42/42 modules" next to the engine total and "88 of 122" elsewhere on the
 * homepage as contradictory, because only the fallback (committed, dated) copy
 * spelled out which suite 42 refers to — the live path did not.
 */
const SELF_SCAN_SUITE_LABEL = 'quick suite, the CI gate';

/**
 * Module-level mutable state. See storage strategy note above.
 * @type {null | StoredStats}
 */
let _latest = null;

/** @type {Array<StoredStats>} */
let _history = [];

/**
 * @typedef {Object} StoredStats
 * @property {'PASSED'|'BLOCKED'} gateStatus
 * @property {number} errorCount
 * @property {number} warningCount
 * @property {number} modulesPassedCount
 * @property {number} modulesTotalCount
 * @property {string} scannedAt        ISO-8601 timestamp
 * @property {string} commitSha        7-40 hex chars
 * @property {number} receivedAt       epoch ms — when WE accepted the publish
 */

/**
 * Timing-safe compare of two equal-length strings. Returns false on
 * length mismatch or missing inputs — never throws.
 */
function safeEqual(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  try {
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

/**
 * Verify the X-Internal-Signature header against the raw body using
 * HMAC-SHA256 keyed on the internal token.
 *
 * @param {string} rawBody
 * @param {string|null|undefined} headerValue  e.g. 'sha256=abcdef...'
 * @param {string} secret
 */
function verifyInternalSignature(rawBody, headerValue, secret) {
  if (!secret) return false;
  if (!headerValue || typeof headerValue !== 'string') return false;
  const expected =
    'sha256=' +
    crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return safeEqual(expected, headerValue);
}

/**
 * Compute the canonical signature header for a body. Used by the
 * CI publish step (called from `scripts/publish-self-scan.js`) and
 * by tests.
 *
 * @param {string} rawBody
 * @param {string} secret
 * @returns {string} 'sha256=<hex>'
 */
function signBody(rawBody, secret) {
  return (
    'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex')
  );
}

/**
 * Validate the parsed JSON body against the self-scan-status contract.
 * Returns `{ ok: true, payload }` or `{ ok: false, error }`.
 *
 * @param {unknown} parsed
 */
const MAX_SCAN_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

function validateStatusPayload(parsed, nowMs) {
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'body must be a JSON object' };
  }
  const p = /** @type {Record<string, unknown>} */ (parsed);

  if (p.gateStatus !== 'PASSED' && p.gateStatus !== 'BLOCKED') {
    return { ok: false, error: "gateStatus must be 'PASSED' or 'BLOCKED'" };
  }
  if (!Number.isFinite(p.errorCount) || /** @type {number} */ (p.errorCount) < 0) {
    return { ok: false, error: 'errorCount must be a non-negative number' };
  }
  if (!Number.isFinite(p.warningCount) || /** @type {number} */ (p.warningCount) < 0) {
    return { ok: false, error: 'warningCount must be a non-negative number' };
  }
  if (
    !Number.isFinite(p.modulesPassedCount) ||
    /** @type {number} */ (p.modulesPassedCount) < 0
  ) {
    return {
      ok: false,
      error: 'modulesPassedCount must be a non-negative number',
    };
  }
  if (
    !Number.isFinite(p.modulesTotalCount) ||
    /** @type {number} */ (p.modulesTotalCount) <= 0
  ) {
    return {
      ok: false,
      error: 'modulesTotalCount must be a positive number',
    };
  }
  if (
    /** @type {number} */ (p.modulesPassedCount) >
    /** @type {number} */ (p.modulesTotalCount)
  ) {
    return {
      ok: false,
      error: 'modulesPassedCount cannot exceed modulesTotalCount',
    };
  }
  if (typeof p.scannedAt !== 'string' || !p.scannedAt) {
    return { ok: false, error: 'scannedAt is required (ISO-8601 string)' };
  }
  if (Number.isNaN(Date.parse(/** @type {string} */ (p.scannedAt)))) {
    return { ok: false, error: 'scannedAt must be a parseable date string' };
  }
  {
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    const at = Date.parse(/** @type {string} */ (p.scannedAt));
    if (at < now - MAX_SCAN_AGE_MS) {
      return { ok: false, error: 'scannedAt is more than 24 hours old' };
    }
    if (at > now + MAX_FUTURE_SKEW_MS) {
      return { ok: false, error: 'scannedAt is in the future' };
    }
  }
  if (typeof p.commitSha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(p.commitSha)) {
    return { ok: false, error: 'commitSha must be 7-40 hex characters' };
  }

  return {
    ok: true,
    payload: {
      gateStatus: /** @type {'PASSED'|'BLOCKED'} */ (p.gateStatus),
      errorCount: /** @type {number} */ (p.errorCount),
      warningCount: /** @type {number} */ (p.warningCount),
      modulesPassedCount: /** @type {number} */ (p.modulesPassedCount),
      modulesTotalCount: /** @type {number} */ (p.modulesTotalCount),
      scannedAt: /** @type {string} */ (p.scannedAt),
      commitSha: /** @type {string} */ (p.commitSha).toLowerCase(),
    },
  };
}

/**
 * Process a self-scan-status POST. Returns a status + body to render.
 * Pure: takes injected env so tests don't have to mutate process.env.
 *
 * @param {Object} args
 * @param {string} args.rawBody
 * @param {string|null|undefined} args.signatureHeader
 * @param {Record<string,string|undefined>} args.env  e.g. process.env
 * @param {number} [args.nowMs]                       for testing
 * @returns {{ status: number, body: Record<string, unknown> }}
 */
function processPublishStatus({ rawBody, signatureHeader, env, nowMs, storedScannedAtMs }) {
  const secret = env.GATETEST_INTERNAL_TOKEN || '';

  // Forbidden #15 — fail closed on missing secret.
  if (!secret) {
    return { status: 503, body: { error: 'secret not set' } };
  }
  // No signature header at all — 401 (vs. 403 for wrong signature).
  if (!signatureHeader) {
    return { status: 401, body: { error: 'missing signature' } };
  }
  if (!verifyInternalSignature(rawBody, signatureHeader, secret)) {
    return { status: 403, body: { error: 'invalid signature' } };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: 'malformed: invalid JSON' } };
  }

  const receivedAt = typeof nowMs === 'number' ? nowMs : Date.now();
  const validation = validateStatusPayload(parsed, receivedAt);
  if (!validation.ok) {
    return { status: 400, body: { error: `malformed: ${validation.error}` } };
  }

  // Replay: the latest scan is the one with the newest scannedAt, so a captured
  // older publish can never replace a newer one (a re-send of the same scan is fine).
  const newestKnown = Math.max(
    _latest ? Date.parse(_latest.scannedAt) : -Infinity,
    typeof storedScannedAtMs === 'number' ? storedScannedAtMs : -Infinity,
  );
  if (Date.parse(validation.payload.scannedAt) < newestKnown) {
    return { status: 409, body: { error: 'stale: scannedAt is older than the stored self-scan' } };
  }

  /** @type {StoredStats} */
  const stored = { ...validation.payload, receivedAt };

  _latest = stored;
  _history.unshift(stored);
  if (_history.length > HISTORY_LIMIT) {
    _history = _history.slice(0, HISTORY_LIMIT);
  }

  return { status: 200, body: { stored: true, commitSha: stored.commitSha } };
}

/**
 * Get the latest self-scan stats for the GET handler. Returns either
 * a populated stats shape or the `no-data` placeholder.
 *
 * @param {number} [nowMs]   for testing
 */
function getLatestStatus(nowMs) {
  if (!_latest) {
    return {
      status: 'no-data',
      message: 'Awaiting first self-scan on the main branch',
    };
  }
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const ageMs = Math.max(0, now - _latest.receivedAt);
  const ageMinutes = Math.floor(ageMs / 60000);
  return {
    gateStatus: _latest.gateStatus,
    errorCount: _latest.errorCount,
    warningCount: _latest.warningCount,
    modulesPassedCount: _latest.modulesPassedCount,
    modulesTotalCount: _latest.modulesTotalCount,
    scannedAt: _latest.scannedAt,
    commitSha: _latest.commitSha,
    ageMinutes,
  };
}

/**
 * Get the bounded history. Returns most-recent-first. Used by the
 * `/api/internal/self-scan-history` endpoint and any future trend chart.
 */
function getHistory() {
  return _history.map((entry) => ({
    gateStatus: entry.gateStatus,
    errorCount: entry.errorCount,
    warningCount: entry.warningCount,
    modulesPassedCount: entry.modulesPassedCount,
    modulesTotalCount: entry.modulesTotalCount,
    scannedAt: entry.scannedAt,
    commitSha: entry.commitSha,
  }));
}

/**
 * Durable variants (Mission Control S0). `store` is
 * lib/control/stores/self-scan.ts (injected by the routes); `sql` its client.
 * The sync functions above remain the public API and are the documented
 * memory FALLBACK, used only when the store says not_checked; the response
 * then carries `persistence: { state: 'not_checked', reason }` and
 * `source: 'memory'` so nobody reads a cold-instance answer as durable.
 */
async function processPublishStatusDurable({ rawBody, signatureHeader, env, nowMs, store, sql }) {
  let storedScannedAtMs;
  if (store) {
    try {
      const cur = await store.latest(sql);
      if (cur.persistence.state === 'ok' && cur.run) storedScannedAtMs = Date.parse(cur.run.scannedAt);
    } catch { /* error-ok: an unreadable store skips only the replay comparison; the record below reports its own state */ }
  }
  const out = processPublishStatus({ rawBody, signatureHeader, env, nowMs, storedScannedAtMs });
  if (out.status !== 200 || !store) return out;
  const row = _latest;
  let persistence;
  try {
    persistence = await store.record(sql, row);
  } catch (err) { // error-ok — reported in the response below
    persistence = { state: 'not_checked', reason: err && err.message ? err.message : 'store threw' };
  }
  return { status: 200, body: { ...out.body, persistence } };
}

async function getLatestStatusDurable({ store, sql, nowMs }) {
  let res;
  try { res = await store.latest(sql); } catch { res = { persistence: { state: 'not_checked', reason: 'store threw' } }; }
  if (res.persistence.state !== 'ok') {
    return { ...getLatestStatus(nowMs), source: 'memory', persistence: res.persistence };
  }
  if (!res.run) {
    return { status: 'no-data', message: 'Awaiting first self-scan on the main branch', persistence: res.persistence };
  }
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const r = res.run;
  return {
    gateStatus: r.gateStatus,
    errorCount: r.errorCount,
    warningCount: r.warningCount,
    modulesPassedCount: r.modulesPassedCount,
    modulesTotalCount: r.modulesTotalCount,
    scannedAt: r.scannedAt,
    commitSha: r.commitSha,
    ageMinutes: Math.floor(Math.max(0, now - r.receivedAt) / 60000),
    source: 'database',
    persistence: res.persistence,
  };
}

/**
 * When the self-scan was last published and for which commit, against the commit
 * this build serves. Three states (Doctrine 1): current = the latest published scan is
 * of the deployed commit; stale = published, but of another commit; not_checked =
 * nothing real to compare (no publish yet, the answer is the build-time fallback or
 * a memory copy, or the deployed commit is unknown). Never throws.
 */
function describePublication({ latest, deployedCommit }) {
  const dep = typeof deployedCommit === 'string' ? deployedCommit.trim().toLowerCase() : '';
  const base = { deployedCommit: dep || null, commit: null, scannedAt: null, ageMinutes: null };
  if (!latest || latest.source !== 'database' || !latest.commitSha) {
    const why = latest && latest.source === 'memory' ? 'the durable store is unreadable'
      : 'no self-scan has been published since the repository moved (the site shows the build-time fallback)';
    return { status: 'not_checked', reason: `not checked: ${why}`, ...base };
  }
  const pub = String(latest.commitSha).toLowerCase();
  const out = { ...base, commit: pub, scannedAt: latest.scannedAt, ageMinutes: latest.ageMinutes, gateStatus: latest.gateStatus };
  if (dep.length < 7 || !/^[0-9a-f]+$/.test(dep)) {
    return { ...out, status: 'not_checked', reason: 'not checked: the deployed commit is unknown' };
  }
  const same = pub.startsWith(dep) || dep.startsWith(pub);
  return same
    ? { ...out, status: 'current', reason: 'the latest published self-scan is of the deployed commit (its gateStatus is reported beside this, not implied by it)' }
    : { ...out, status: 'stale', reason: 'the latest published self-scan is of a different commit than the deployed one' };
}

async function getHistoryDurable({ store, sql }) {
  let res;
  try { res = await store.history(sql, HISTORY_LIMIT); } catch { res = { persistence: { state: 'not_checked', reason: 'store threw' }, runs: [] }; }
  if (res.persistence.state !== 'ok') {
    return { history: getHistory(), source: 'memory', persistence: res.persistence };
  }
  const history = res.runs.map(({ receivedAt, ...rest }) => rest);
  return { history, source: 'database', persistence: res.persistence };
}

/**
 * Reset module-level state. EXPORTED FOR TESTS ONLY — never call from
 * production code paths.
 */
function _resetForTests() {
  _latest = null;
  _history = [];
}

/**
 * Pure derivation: turn the JSON the GET endpoint returns — the stored
 * status object (`{ ok, blocking, warnings, ... }`) or null / fetch error —
 * into the three semantic UI states the badge renders. Lives here so
 * the badge component's rendering logic is unit-testable.
 *
 * @param {unknown} data            — value returned by the API, or null
 * @param {boolean} [fetchError]    — true if the fetch itself failed
 * @returns {{
 *   variant: 'passed'|'blocked'|'awaiting',
 *   labelText: string,
 *   metricLine: string|null,
 *   commitShaShort: string|null,
 *   ariaLabel: string,
 * }}
 */
function deriveBadgeState(data, fetchError, publication) {
  const isAwaiting =
    Boolean(fetchError) ||
    !data ||
    (typeof data === 'object' &&
      data !== null &&
      'status' in data &&
      /** @type {Record<string, unknown>} */ (data).status === 'no-data');

  if (isAwaiting) {
    let message = 'Awaiting first scan';
    if (
      data &&
      typeof data === 'object' &&
      'message' in data &&
      typeof /** @type {Record<string, unknown>} */ (data).message === 'string'
    ) {
      // not used as primary label but available
    }
    return {
      variant: 'awaiting',
      labelText: 'Awaiting first scan',
      metricLine: null,
      commitShaShort: null,
      ariaLabel: 'Self-scan status: awaiting first scan',
      _message: message,
    };
  }

  const d = /** @type {Record<string, unknown>} */ (data);
  let variant = d.gateStatus === 'PASSED' ? 'passed' : 'blocked';
  let labelText = variant === 'passed' ? 'GREEN' : 'BLOCKED';
  // Currency (describePublication): a green tick says "the commit running now passed". A pass of
  // an older commit, or one whose currency cannot be judged, is shown neutral and says so.
  // `publication` omitted keeps the old two-state behaviour for callers that do not know the commit.
  const pubStatus = publication && typeof publication === 'object' ? publication.status : null;
  const neutralNote = pubStatus === 'stale' ? 'the live commit has not been scanned yet'
    : pubStatus === 'not_checked' ? 'whether this is the live commit is not checked' : null;
  if (variant === 'passed' && neutralNote) {
    variant = pubStatus === 'stale' ? 'stale' : 'unverified';
    labelText = 'PASSED';
  }

  const minutes = Number(d.ageMinutes);
  const ageText = _formatAge(Number.isFinite(minutes) ? minutes : 0);
  const sha = typeof d.commitSha === 'string' ? d.commitSha : '';

  let metricLine =
    `${d.modulesPassedCount}/${d.modulesTotalCount} modules (${SELF_SCAN_SUITE_LABEL}) · ` +
    `${d.errorCount} errors · ${d.warningCount} warnings · ${ageText}`;
  if (variant === 'stale' || variant === 'unverified') {
    metricLine = `passed on ${sha.slice(0, 7)}, ${ageText}; ${neutralNote}`;
  } else if (variant === 'blocked' && pubStatus === 'stale') {
    metricLine += ` · of an older commit than the live one`;
  }

  return {
    variant,
    labelText,
    metricLine,
    commitShaShort: sha ? (sha.length > 7 ? sha.slice(0, 7) : sha) : null,
    ariaLabel: `Self-scan status: ${labelText}. ${metricLine}`,
  };
}

function _formatAge(minutes) {
  if (minutes < 1) return 'just now';
  if (minutes === 1) return '1 min ago';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours === 1) return '1 hr ago';
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return '1 day ago';
  return `${days} days ago`;
}

module.exports = {
  HISTORY_LIMIT,
  SELF_SCAN_SUITE_LABEL,
  verifyInternalSignature,
  signBody,
  validateStatusPayload,
  processPublishStatus,
  getLatestStatus,
  getHistory,
  processPublishStatusDurable,
  getLatestStatusDurable,
  getHistoryDurable,
  describePublication,
  deriveBadgeState,
  _resetForTests,
};
