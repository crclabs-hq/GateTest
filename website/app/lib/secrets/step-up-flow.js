'use strict';
/**
 * The decision POST /api/admin/step-up makes, as one pure-ish function over the
 * store adapter (Tallrig parity: auth/step-up.ts requireRevealStepUp).
 *
 * Order, and why:
 *   1. 24 h lockout? refuse (and alert once)            — before anything else
 *   2. a fresh admin sign-in (<= 15 min) and no credential typed -> via 'session'
 *   3. nothing to check against -> step_up_required (no counting, no oracle)
 *   4. a pending failure row is written and counted BEFORE the password or code
 *      is looked at; over the cap the attempt is refused without verifying
 *   5. password OR second factor is verified; a correct one removes its row,
 *      a wrong one leaves it (that row IS the failure counter)
 *
 * Second-factor codes are single use: `used:totp:<counter>` and
 * `used:recovery:<hash>` are claimed in Postgres, so a replayed code is just a
 * wrong code. Returns { ok:true, via } or { ok:false, error }; limit refusals
 * throw GuardRefusal. Nothing here receives a stored secret value.
 */

const { verifyTotp, matchRecovery } = require('./totp');
const { assertNotLocked, beginAttempt, clearAttempt, claimOnce } = require('./reveal-guard');

/**
 * @param {{
 *   adapter: object, actor: string, now?: number, alert?: (t:string)=>Promise<void>,
 *   proof: { password?: string, code?: string, recentSignIn?: boolean },
 *   verifyPassword: (pw:string)=>boolean, env?: Record<string,string|undefined>,
 * }} a
 */
async function confirmStepUp(a) {
  const now = a.now === undefined ? Date.now() : a.now;
  const env = a.env || process.env;
  const password = typeof a.proof.password === 'string' ? a.proof.password : '';
  const code = typeof a.proof.code === 'string' ? a.proof.code.trim() : '';

  await assertNotLocked(a.adapter, a.actor, now, a.alert);

  if (!password && !code) {
    return a.proof.recentSignIn ? { ok: true, via: 'session' } : { ok: false, error: 'step_up_required' };
  }

  const attemptId = await beginAttempt(a.adapter, a.actor, now);
  if (code) {
    const counter = verifyTotp(env.GATETEST_ADMIN_TOTP_SECRET, code, now);
    if (counter !== null && (await claimOnce(a.adapter, `totp:${counter}`, now))) {
      await clearAttempt(a.adapter, attemptId);
      return { ok: true, via: 'totp' };
    }
    const hash = counter === null ? matchRecovery(env.GATETEST_ADMIN_RECOVERY_CODES, code) : null;
    if (hash && (await claimOnce(a.adapter, `recovery:${hash}`, now))) {
      await clearAttempt(a.adapter, attemptId);
      return { ok: true, via: 'recovery' };
    }
    return { ok: false, error: 'step_up_failed' };
  }
  if (a.verifyPassword(password)) {
    await clearAttempt(a.adapter, attemptId);
    return { ok: true, via: 'password' };
  }
  return { ok: false, error: 'bad_password' };
}

module.exports = { confirmStepUp };
