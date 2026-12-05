'use strict';
/**
 * Composite health — the PURE half of GET /api/health/deep (issue #809).
 *
 * `/api/health` is a liveness ping (the container HEALTHCHECK; it must stay
 * constant) and `/api/v1/health` is a locked partner shape. Neither can go
 * red through a dead database, a silent queue or a rejected AI key — a
 * monitor read green through all three in September. This module turns the
 * readings the deep route gathers into one readiness verdict that CAN go
 * red, and says which sub-check took it there.
 *
 * Sub-checks, and why each is required or optional:
 *   db       required — no scan results, sessions or keys persist without it
 *   queue    required — pushes are scanned by the worker draining scan_queue
 *   ai       required — the review and fix paths throw without the AI key;
 *                       the reading is the LAST RECORDED successful call in
 *                       the usage ledger, never a live paid call
 *   mail     optional — the digest / key e-mails degrade, the site still runs
 *   runtime  optional — the browser worker tier is an augmentation; a
 *                       deployment without it ships static probes honestly
 *
 * Per-check status: ok | degraded | unknown | down | not-configured | not-checked.
 * Overall: `down` (HTTP 503) when a REQUIRED check is down or unconfigured;
 * `degraded` (200) when any check is degraded/unknown or an OPTIONAL check
 * is down; `not-checked` (200) when nothing is failing but a check could not
 * be judged (listed in `notChecked`, never in `failing`); `ok` (200) otherwise.
 * `not-checked` is a probe's own claim that there is no evidence either way
 * (the ai check on an idle site whose provider could not be asked): it must
 * not read as an outage, and it must not read as a pass either. An optional check that is not configured is
 * neutral — reported, never counted.
 *
 * The boolean `ok` is true ONLY when the overall status is `ok`. A degraded
 * verdict answers HTTP 200 (the site serves) but `ok: false` — a monitor that
 * reads `.ok` must not see green while a required check is unverified. That
 * is exactly what production answered on 2026-10-07:
 * `{"ok":true,"status":"degraded","failing":["queue","ai"]}`. HTTP status
 * follows `status` (503 only for `down`), never `ok`.
 *
 * Rules shared with public-status.js: nothing typed by hand becomes a
 * state; no internal name leaves (every reason passes redactIfLeaky, so an
 * env var name, hostname, IP, URL or error text is replaced wholesale); and
 * nothing here throws. Pure: no I/O, no process.env; `now` is injectable.
 */

const { redactIfLeaky, UNKNOWN_DETAIL } = require('./public-status');

/** Sub-check names — ONE definition, in response order. */
const CHECK_NAMES = Object.freeze(['db', 'queue', 'ai', 'mail', 'runtime']);
const REQUIRED_CHECKS = Object.freeze(['db', 'queue', 'ai']);
const OPTIONAL_CHECKS = Object.freeze(['mail', 'runtime']);

/**
 * The owner self-test's checks (GET /api/admin/health, /admin/health) — ONE
 * roster, in display order, imported by the route that runs them and the
 * page that lists them. Until 2026-10-15 each side typed its own id list and
 * they drifted: the page waited for "github" while the route answered
 * "gluecron", so a failing git-host check never drew a row
 * (docs/admin-audit/01-measure.md, "Health"). An id that names the same
 * subsystem as a deep-health check above is the same id (db, ai). Labels say
 * what the subsystem does, never which AI vendor sits behind it.
 */
const SELF_TEST_CHECKS = Object.freeze([
  { id: 'env', label: 'Required configuration' },
  { id: 'db', label: 'Database' },
  { id: 'git-host', label: 'Git host (Merjax)' },
  { id: 'payments', label: 'Payments (Stripe)' },
  { id: 'ai', label: 'AI provider' },
  { id: 'modules', label: 'Hosted scan modules' },
  { id: 'scan', label: 'In-memory scan' },
  { id: 'auth', label: 'Sign-in providers' },
].map((c) => Object.freeze(c)));

/** The roster label for a self-test id; the id itself when the roster does not know it. */
function selfTestLabel(id) {
  const hit = SELF_TEST_CHECKS.find((c) => c.id === id);
  return hit ? hit.label : String(id);
}

/**
 * `not-checked` is the third answer (Doctrine 1): nothing was found wrong AND
 * nothing proved it right. It is neither ok nor degraded: it never takes the
 * verdict below `ok`'s HTTP answer, and it is never printed as a pass.
 */
const STATUSES = Object.freeze(['ok', 'degraded', 'unknown', 'down', 'not-configured', 'not-checked']);
const OVERALLS = Object.freeze(['ok', 'not-checked', 'degraded', 'down']);

/**
 * Per-check ceiling. Every probe runs in parallel under its own timer, so the
 * whole route answers in about the slowest ceiling — well under the 5 s a
 * monitor gives a readiness probe — and can never hang on a dead dependency.
 */
const DEFAULT_TIMEOUT_MS = 2500;
/** A successful AI call older than this no longer proves the key works. */
const AI_RECENT_HOURS = 24;
/** The fixed reason of a server AI check that is off on purpose (BYOK): the one string every reader matches. */
const AI_BYOK_REASON = 'server AI off by design: BYOK';
/** The explicit server-side switch: GATETEST_AI_MODE=byok. Anything else, unset included, is not BYOK. */
function aiModeByok(env) {
  const v = isObject(env) && typeof env.GATETEST_AI_MODE === 'string' ? env.GATETEST_AI_MODE : '';
  return v.trim().toLowerCase() === 'byok';
}
/** Verdict cache, shared by the route and its Cache-Control header. */
const HEALTH_TTL_SECONDS = 30;

function isObject(v) {
  return v !== null && typeof v === 'object';
}

function normaliseStatus(s) {
  return STATUSES.includes(s) ? s : 'unknown';
}

function latencyOf(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

/**
 * Run one probe under a ceiling. A probe resolves `{ status, reason }`;
 * a throw or a timeout never escapes — each becomes the status the caller
 * chose for it (`onError` / `onTimeout`, default "unknown") with a fixed
 * reason, because an error message is the leak channel this route closes.
 *
 * @param {() => Promise<{status?: string, reason?: string}>} probe
 * @param {{ timeoutMs?: number, onTimeout?: string, onError?: string, now?: () => number }} [opts]
 * @returns {Promise<{ status: string, latencyMs: number, reason: string }>}
 */
async function runCheck(probe, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const onTimeout = normaliseStatus(opts.onTimeout);
  const onError = normaliseStatus(opts.onError);
  const started = now();
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: onTimeout, reason: `no answer within ${timeoutMs} ms` }), timeoutMs);
  });
  let result;
  try {
    const run = Promise.resolve().then(() => (typeof probe === 'function' ? probe() : null));
    result = await Promise.race([run.catch(() => ({ status: onError, reason: 'check failed' })), timeout]);
  } finally {
    clearTimeout(timer);
  }
  const r = isObject(result) ? result : { status: 'unknown', reason: 'check returned nothing' };
  return {
    status: normaliseStatus(r.status),
    latencyMs: Math.max(0, now() - started),
    reason: redactIfLeaky(typeof r.reason === 'string' ? r.reason : ''),
    checkedAt: typeof r.checkedAt === 'string' ? r.checkedAt : new Date(started).toISOString(),
  };
}

/**
 * Run every probe in parallel under its own ceiling.
 *
 * @param {Record<string, () => Promise<{status?: string, reason?: string}>>} probes  keyed by check name
 * @param {{ timeouts?: Record<string, number>, onTimeout?: Record<string, string>, onError?: Record<string, string>, now?: () => number }} [opts]
 * @returns {Promise<Record<string, { status: string, latencyMs: number, reason: string }>>}
 */
async function runChecks(probes, opts = {}) {
  const names = isObject(probes) ? Object.keys(probes) : [];
  const timeouts = isObject(opts.timeouts) ? opts.timeouts : {};
  const onTimeout = isObject(opts.onTimeout) ? opts.onTimeout : {};
  const onError = isObject(opts.onError) ? opts.onError : {};
  const settled = await Promise.all(names.map((name) => runCheck(probes[name], {
    timeoutMs: timeouts[name],
    onTimeout: onTimeout[name],
    onError: onError[name],
    now: opts.now,
  })));
  const out = {};
  names.forEach((name, i) => { out[name] = settled[i]; });
  return out;
}

function overallOf(checks) {
  const required = CHECK_NAMES.filter((n) => checks[n].required);
  const optional = CHECK_NAMES.filter((n) => !checks[n].required);
  if (required.some((n) => checks[n].status === 'down' || checks[n].status === 'not-configured')) return 'down';
  if (required.some((n) => checks[n].status === 'degraded' || checks[n].status === 'unknown')) return 'degraded';
  if (optional.some((n) => checks[n].status === 'down' || checks[n].status === 'degraded' || checks[n].status === 'unknown')) return 'degraded';
  if (CHECK_NAMES.some((n) => checks[n].status === 'not-checked')) return 'not-checked';
  return 'ok';
}

/**
 * The AI check's verdict from what can be known without spending anything.
 *
 *   key missing                      down
 *   provider rejected the key        down (a free read-only call, never a model call)
 *   provider accepted the key        ok
 *   provider could not be asked      ok when the usage ledger holds a successful call
 *                                    inside the window; otherwise not-checked
 *
 * The ledger records successful calls only (usage_events has no outcome
 * column), so a failed call leaves no trace there: the provider answer is the
 * only proof of a rejected key. A quiet day is never a failure.
 *
 * `byok: true` (GATETEST_AI_MODE=byok) with no key reads not-checked, never a pass.
 *
 * @param {{ keyConfigured: boolean, byok?: boolean, provider: 'alive'|'dead'|'cannot-tell', lastCallAt?: string|null, now?: number }} input
 * @returns {{ status: 'ok'|'down'|'not-checked', reason: string }}
 */
function judgeAi(input) {
  const i = isObject(input) ? input : {};
  // Deliberately off: only the explicit operator flag (aiModeByok) says so. A missing key with no
  // flag stays `down`, and a configured key is judged on its own merits whatever the flag says.
  if (!i.keyConfigured && i.byok === true) return { status: 'not-checked', reason: AI_BYOK_REASON };
  if (!i.keyConfigured) return { status: 'down', reason: 'AI provider key not configured' };
  if (i.provider === 'dead') return { status: 'down', reason: 'AI provider rejected the key' };
  if (i.provider === 'alive') return { status: 'ok', reason: 'AI provider accepted the key (read-only check; no model call made)' };
  const now = Number.isFinite(i.now) ? i.now : Date.now();
  const t = i.lastCallAt ? Date.parse(i.lastCallAt) : NaN;
  if (Number.isFinite(t) && now - t <= AI_RECENT_HOURS * 3_600_000 && now >= t) {
    return { status: 'ok', reason: 'a successful AI call is recorded inside the last ' + AI_RECENT_HOURS + ' h' };
  }
  return { status: 'not-checked', reason: 'key configured; the provider could not be asked and no recent AI call is recorded' };
}

/**
 * Compose the readiness verdict from per-check results.
 *
 * @param {Record<string, {status?: string, latencyMs?: number, reason?: string}>|null|undefined} results
 * @param {{ required?: readonly string[], now?: number }} [opts]
 * @returns {{
 *   ok: boolean,
 *   status: 'ok'|'not-checked'|'degraded'|'down',
 *   failing: string[],
 *   notChecked: string[],
 *   checks: Record<string, { status: string, required: boolean, latencyMs: number|null, reason: string }>,
 *   checkedAt: string|null,
 *   ttlSeconds: number,
 * }}
 */
function composeHealth(results, opts = {}) {
  const r = isObject(results) ? results : {};
  const required = Array.isArray(opts.required) ? opts.required : REQUIRED_CHECKS;

  const checks = {};
  for (const name of CHECK_NAMES) {
    let reading;
    try { reading = r[name]; } catch { reading = null; }
    const v = isObject(reading) ? reading : { status: 'unknown', reason: 'not measured' };
    let reason;
    try { reason = typeof v.reason === 'string' ? v.reason : ''; } catch { reason = ''; }
    checks[name] = {
      status: normaliseStatus(v.status),
      required: required.includes(name),
      latencyMs: latencyOf(v.latencyMs),
      reason: redactIfLeaky(reason),
      ...(Number.isFinite(Date.parse(v.checkedAt)) ? { checkedAt: v.checkedAt } : {}),
    };
  }

  const status = overallOf(checks);
  const failing = CHECK_NAMES.filter((n) => checks[n].status !== 'not-checked' && (checks[n].required
    ? checks[n].status !== 'ok'
    : checks[n].status !== 'ok' && checks[n].status !== 'not-configured'));
  const notChecked = CHECK_NAMES.filter((n) => checks[n].status === 'not-checked');
  // When the readings were TAKEN, never when this answer was composed (null: nothing was measured).
  const measured = CHECK_NAMES.map((n) => checks[n].checkedAt).filter(Boolean).sort();

  return {
    // ok ⇔ every counted check is ok. Degraded is NOT ok (it still answers 200).
    ok: status === 'ok',
    status,
    failing,
    notChecked,
    checks,
    checkedAt: measured.length ? measured[measured.length - 1] : (Number.isFinite(opts.now) && opts.now > 0 ? new Date(opts.now).toISOString() : null),
    ttlSeconds: HEALTH_TTL_SECONDS,
  };
}

/**
 * The HTTP status a verdict answers with: 503 only when a required check is
 * down; 200 for ok AND degraded. Read from `status`, not `ok` — `ok` is false
 * on a degraded verdict that still answers 200. No verdict at all is a 503.
 */
function httpStatusOf(verdict) {
  if (!isObject(verdict) || !OVERALLS.includes(verdict.status)) return 503;
  return verdict.status === 'down' ? 503 : 200;
}

module.exports = {
  CHECK_NAMES,
  REQUIRED_CHECKS,
  OPTIONAL_CHECKS,
  SELF_TEST_CHECKS,
  selfTestLabel,
  STATUSES,
  OVERALLS,
  DEFAULT_TIMEOUT_MS,
  AI_RECENT_HOURS,
  HEALTH_TTL_SECONDS,
  UNKNOWN_DETAIL,
  runCheck,
  runChecks,
  judgeAi,
  AI_BYOK_REASON,
  aiModeByok,
  composeHealth,
  httpStatusOf,
};
