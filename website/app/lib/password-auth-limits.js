'use strict';
/**
 * The abuse limits for the password flows: the ONE place their numbers live
 * (the owner tunes them here), and the one adapter from them to the shared
 * database-backed limiter (db-rate-limit.js, the `rate_limit_windows` table).
 *
 * Stateless by rule: every count lives in Postgres, never in a process. The
 * limiter is FAIL CLOSED: a store that cannot count makes `hit` throw
 * `limiter_unavailable`, which password-auth-core.js answers as 503
 * not_checked. "No database configured" (`degraded`) is also not checked:
 * an authentication flow never runs on per-instance counts.
 *
 * Failure ceilings for login and change are not counted here: they use the
 * store's auth_login_failures table (the same one the (email, IP) throttle
 * has always used) under the keys below, so a successful reset can clear them.
 */

const crypto = require('node:crypto');

const MIN = 60 * 1000;

const AUTH_LIMITS = Object.freeze({
  // Reset-link mail: per caller IP, and per target address (the mail-bomb cap).
  forgot: Object.freeze({
    ip: Object.freeze({ max: 5, windowMs: 15 * MIN }),
    email: Object.freeze({ max: 3, windowMs: 60 * MIN }),
  }),
  // Account creation: scrypt, a customers row and a verify mail per request.
  register: Object.freeze({
    ip: Object.freeze({ max: 5, windowMs: 15 * MIN }),
    email: Object.freeze({ max: 3, windowMs: 60 * MIN }),
  }),
  // Reset-token submissions per IP (the token's entropy is the credential; this stops spraying).
  reset: Object.freeze({ ip: Object.freeze({ max: 10, windowMs: 15 * MIN }) }),
  // Sign-in failures against ONE address from ANY addresses of origin. The
  // (email, IP) ceiling stays in password-auth-policy.js (THROTTLE_*).
  loginEmail: Object.freeze({ max: 20, windowMs: 15 * MIN }),
  // Wrong "current password" answers from one signed-in account.
  change: Object.freeze({ max: 5, windowMs: 15 * MIN }),
});

function sha(parts) {
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex');
}
const norm = (email) => String(email || '').trim().toLowerCase();

/** auth_login_failures keys, distinct from the (email, IP) key of throttleKey(). */
const failureKeys = Object.freeze({
  loginEmail: (email) => sha(['login-email', norm(email)]),
  change: (email) => sha(['change', norm(email)]),
});

function unavailable(reason) {
  const err = new Error(`password-auth limiter not checked: ${reason}`);
  err.code = 'limiter_unavailable';
  return err;
}

/**
 * @param {{ getSql?: Function, now?: () => number }} [opts] test seams (db-rate-limit.js).
 * @returns {{ hit: (scope: string, dim: string, key: string) => Promise<{ allowed: boolean, retryAfterSec: number }> }}
 */
function createLimits({ getSql, now } = {}) {
  const { dbLimiter } = require('./db-rate-limit');
  const byName = new Map();
  function limiterFor(scope, dim) {
    const win = AUTH_LIMITS[scope] && AUTH_LIMITS[scope][dim];
    if (!win) throw new Error(`unknown password-auth limit: ${scope}.${dim}`);
    const name = `pw-${scope}-${dim}`;
    if (!byName.has(name)) {
      const o = { namespace: name, preset: { windowMs: win.windowMs, maxRequests: win.max }, failMode: 'closed' };
      if (getSql) o.getSql = getSql;
      if (now) o.now = now;
      byName.set(name, dbLimiter(o).limiter);
    }
    return byName.get(name);
  }
  return {
    async hit(scope, dim, key) {
      const limiter = limiterFor(scope, dim);
      let r;
      try {
        r = await limiter.check(sha([scope, dim, String(key || 'unknown')]));
      } catch (err) {
        throw unavailable(err && err.message ? err.message : 'store error');
      }
      if (r.failedClosed || r.degraded) throw unavailable(r.dbError || 'no shared counter');
      return { allowed: Boolean(r.allowed), retryAfterSec: Math.max(1, Math.ceil(r.resetMs / 1000)) };
    },
  };
}

let shared = null;
/** The process's limits over the real database. */
function getLimits() {
  if (!shared) shared = createLimits();
  return shared;
}

/** Add Retry-After to a JSON answer for a 429 / limiter 503. */
function withRetryAfter(res, result, form) {
  if (!form && result && result.retryAfterSec) res.headers.set('Retry-After', String(result.retryAfterSec));
  return res;
}

module.exports = { AUTH_LIMITS, failureKeys, createLimits, getLimits, withRetryAfter };
