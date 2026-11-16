'use strict';

/**
 * The one way a website route gets a per-IP rate limiter.
 *
 * `lib/rate-limit.js` `createLimiter` alone counts in a per-process Map. The
 * control plane is horizontally scaled (Forbidden #2: no in-memory state
 * across requests), so N instances admitted N times the limit and a restart
 * reset it. This wraps it with the Postgres fixed-window counter
 * (`createFixedWindowCounter`, GT-D.1) and one rule for what a failing store
 * means, so no route re-types that wiring:
 *
 *   const limiter = dbLimiter({ namespace: 'checkout', preset: 'checkout' });
 *   const rl = await limiter.guard(req);
 *   if (!rl.allowed) return NextResponse.json(rl.body, { status: rl.status ?? 429, headers: rl.headers });
 *
 * - `namespace` keeps every route's counter apart: one `rate_limit_windows`
 *   row family per namespace, so a limit on one route never spends another's.
 *   `tests/limiter-db-backed.test.js` fails on a repeated namespace.
 * - `failMode: 'open'` (default): a store failure falls back to the
 *   per-instance count, the result says `degraded`, and the failure is logged
 *   (throttled to one line a minute per namespace; the log is the only
 *   module state here and it is not a limit).
 * - `failMode: 'closed'`: a store failure denies with 503 — for routes where an
 *   unmetered request spends our paid-API key or sends mail. No database
 *   configured at all (`DATABASE_URL` unset: local, preview) is never "a
 *   failure": it falls back per-instance and says `degraded` in either mode.
 *
 * Plain CommonJS with only relative requires, so it loads the same under
 * Next, `node --test` and the route-test harness.
 */

const { createLimiter, createFixedWindowCounter, PRESETS } = require('../../../lib/rate-limit');
const { assertSchema } = require('./migrate/require-schema');

const LOG_EVERY_MS = 60_000;
const _lastLogged = new Map();

/** The Neon `sql` tagged template, or an error the limiter reads as "no database here". */
function defaultGetSql() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    const err = new Error('persistence unavailable');
    err.notConfigured = true;
    throw err;
  }
  const { createSql } = require('./db-driver');
  return createSql(url);
}

function logStoreError(namespace, err, failMode, now) {
  const last = _lastLogged.get(namespace);
  if (last !== undefined && now - last < LOG_EVERY_MS) return;
  _lastLogged.set(namespace, now);
  const reason = err instanceof Error ? err.message : String(err);
  const effect = failMode === 'closed' && !(err && err.notConfigured)
    ? 'denying requests (fail closed)'
    : 'limiting per instance only';
  console.warn(`[rate-limit:${namespace}] store unavailable, ${effect}: ${reason}`);
}

/**
 * @typedef {{ allowed: boolean, status?: number, body?: Record<string, unknown>, headers?: Record<string, string> }} LimitResult
 */

/**
 * @param {object} opts
 * @param {string} opts.namespace  Unique per limiter (route).
 * @param {string | { windowMs: number, maxRequests: number }} opts.preset  A key of `PRESETS`
 *   in lib/rate-limit.js (the one definition of every window), or an explicit window.
 * @param {'open'|'closed'} [opts.failMode='open']
 * @param {() => Function} [opts.getSql]  Test seam; defaults to Neon over DATABASE_URL.
 * @param {() => number} [opts.now]       Test seam for the window clock and the log throttle.
 * @returns {{ guard: (req: any) => Promise<LimitResult>, limiter: any }}
 */
function dbLimiter({ namespace, preset, failMode = 'open', getSql = defaultGetSql, now } = {}) {
  if (!namespace || typeof namespace !== 'string') throw new Error('namespace must be a non-empty string');
  const win = typeof preset === 'string' ? PRESETS[preset] : preset;
  if (!win || !win.windowMs || !win.maxRequests) throw new Error(`unknown rate-limit preset: ${String(preset)}`);
  const clock = now || (() => Date.now());
  return createLimiter({
    windowMs: win.windowMs,
    maxRequests: win.maxRequests,
    failMode,
    dbBackedFn: createFixedWindowCounter({ getSql, namespace, now, assertSchema: () => assertSchema(1) }),
    onDbError: (err) => logStoreError(namespace, err, failMode, clock()),
  });
}

/**
 * What the limiters are counting in right now, for /api/status (GT-F.85).
 * Three states, never a guess:
 *   - `shared`       DATABASE_URL is set and the store answered a read: counts
 *                    are shared across instances.
 *   - `per_instance` DATABASE_URL is empty: every limiter counts in its own
 *                    process (N instances admit N times the limit, a restart
 *                    resets it). `degraded` is true.
 *   - `not_checked`  DATABASE_URL is set but the store did not answer the probe
 *                    (or it was not run): fail-open limiters fall back per
 *                    instance on a store error, so nothing is claimed.
 * `storeReachable` is the caller's own database read (the queue probe); pass
 * `null` when none was made. Names no variable value, no host, no secret.
 *
 * @param {{ env?: Record<string, string | undefined>, storeReachable?: boolean | null }} [opts]
 * @returns {{ state: 'shared'|'per_instance'|'not_checked', degraded: boolean, note: string }}
 */
function limiterPosture({ env = process.env, storeReachable = null } = {}) {
  const url = env && typeof env.DATABASE_URL === 'string' ? env.DATABASE_URL.trim() : '';
  if (!url) {
    return {
      state: 'per_instance',
      degraded: true,
      note: 'degraded: no database configured, so rate limits are counted per instance, not across instances',
    };
  }
  if (storeReachable === true) {
    return { state: 'shared', degraded: false, note: 'rate limits are counted in the shared database' };
  }
  return {
    state: 'not_checked',
    degraded: false,
    note: 'not checked: a database is configured but did not answer the probe; fail-open limiters fall back to per-instance counts on a store error',
  };
}

module.exports = { dbLimiter, limiterPosture };
