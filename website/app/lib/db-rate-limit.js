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
  const { neon } = require('@neondatabase/serverless');
  return neon(url);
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
    dbBackedFn: createFixedWindowCounter({ getSql, namespace, now }),
    onDbError: (err) => logStoreError(namespace, err, failMode, clock()),
  });
}

module.exports = { dbLimiter };
