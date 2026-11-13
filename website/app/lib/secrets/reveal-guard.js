'use strict';
/**
 * Step-up and reveal limits for the secrets panel (design copied from
 * Tallrig's apps/api/src/auth/step-up.ts, implemented here, no runtime call).
 *
 *   - 5 failed step-ups per actor per 10 minutes
 *   - 10 granted reveals per actor per 10 minutes
 *   - ESCALATION: failure caps in 3 separate windows within 24 hours block
 *     step-up AND reveal for that actor for 24 hours, and a CRITICAL alert
 *     goes out once (de-duplicated by a persisted marker)
 *
 * Every counter is a row in Postgres (admin_step_up_attempts, scope_key =
 * `fail:<actor>` / `grant:<actor>` / `esc:<actor>:<ms>` / `used:...`), never
 * process memory, so a deploy cannot reset a lockout and parallel requests on
 * several instances see the same count. Rows are written BEFORE the password
 * or code is checked (insert, then count, so N parallel guesses cannot all
 * read "0 so far"); a success removes its own row. If a row cannot be written
 * the answer is a refusal (fail closed), never an uncounted guess.
 *
 * Nothing here holds a password, code or secret value; the actor appears only
 * as a hash.
 */

const crypto = require('node:crypto');

const LIMIT_WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILED_STEP_UPS = 5;
const MAX_REVEALS = 10;
const ESCALATION_CAPPED_WINDOWS = 3;
const ESCALATION_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const ESCALATION_BLOCK_MS = 24 * 60 * 60 * 1000;

/** A refusal the route turns into a status. */
class GuardRefusal extends Error {
  constructor(code, status, retryAfter, message) {
    super(message || code);
    this.name = 'GuardRefusal';
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter || null;
  }
}

const actorKey = (actor) => crypto.createHash('sha256').update(`gatetest-step-up|actor|${actor || 'unknown'}`).digest('hex').slice(0, 32);

/**
 * PURE. Group ascending failure timestamps into windows (a window opens at the
 * first unassigned failure and spans LIMIT_WINDOW_MS); a window with at least
 * MAX_FAILED_STEP_UPS failures is "capped". Escalation fires when 3 capped
 * windows fall within 24 h; the latest firing is reported.
 */
function evaluateEscalation(failureTimestamps) {
  const times = failureTimestamps.map((t) => Date.parse(t)).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  const capped = [];
  let i = 0;
  while (i < times.length) {
    const start = times[i];
    let j = i;
    while (j < times.length && times[j] - start < LIMIT_WINDOW_MS) j += 1;
    if (j - i >= MAX_FAILED_STEP_UPS) capped.push({ start, end: times[j - 1] });
    i = j;
  }
  let escalatedAt = null;
  for (let k = ESCALATION_CAPPED_WINDOWS - 1; k < capped.length; k += 1) {
    if (capped[k].end - capped[k - (ESCALATION_CAPPED_WINDOWS - 1)].start <= ESCALATION_LOOKBACK_MS) escalatedAt = capped[k].end;
  }
  return { cappedWindows: capped.length, escalatedAt };
}

/**
 * Wait for a best-effort side effect (the alert mail, removing our own counter
 * row) and report whether it worked. A failure here must never turn a refusal
 * into a 500 or hide the refusal; the caller's answer is already decided.
 */
async function settle(promise) {
  try {
    await promise;
    return true;
  } catch {
    return false;
  }
}

const secondsUntil = (ms, now) => Math.max(1, Math.ceil((ms - now) / 1000));

/** Seconds until the in-window count drops below `cap` (timestamps ascending). */
function retryAfterSeconds(timestamps, cap, now) {
  const freeing = timestamps[timestamps.length - cap];
  return secondsUntil(freeing ? Date.parse(freeing) + LIMIT_WINDOW_MS : now + 1000, now);
}

/** A counter that cannot be read or written is a 503 refusal; a schema the ledger cannot vouch for says not_checked. */
function unavailable(err, message) {
  if (err && err.code === 'schema_not_checked') return new GuardRefusal('not_checked', 503, null, 'the schema is not checked, so nothing was allowed');
  return new GuardRefusal('limits_unavailable', 503, null, message);
}

/**
 * Throw GuardRefusal('locked') while the actor is inside a 24 h escalation
 * block; alert once per escalation. A failure to read the counters is a
 * StoreUnavailable-shaped refusal, never "no lockout".
 */
async function assertNotLocked(adapter, actor, now, alert) {
  const key = actorKey(actor);
  const since = new Date(now - ESCALATION_LOOKBACK_MS - ESCALATION_BLOCK_MS).toISOString();
  let esc;
  try {
    esc = evaluateEscalation(await adapter.listStepUp(`fail:${key}`, since, 2000));
  } catch (err) {
    throw unavailable(err, 'the step-up counters could not be read');
  }
  if (esc.escalatedAt === null || now >= esc.escalatedAt + ESCALATION_BLOCK_MS) return;
  let fresh = false;
  try {
    fresh = await adapter.claimStepUp(`esc:${key}:${esc.escalatedAt}`, new Date(now).toISOString());
  } catch {
    fresh = true; // marker unwritable: alert anyway, a duplicate beats silence
  }
  if (fresh && alert) {
    await settle(alert(`CRITICAL: repeated secret-reveal step-up lockouts. Actor ${actor} hit the failure cap in ${esc.cappedWindows} separate windows within 24h. Step-up and reveal are blocked for this actor for 24h. Someone is guessing the admin password or code through a live session. (Actor and count only; no credentials in this message.)`));
  }
  throw new GuardRefusal('locked', 429, secondsUntil(esc.escalatedAt + ESCALATION_BLOCK_MS, now), 'step-up is locked for 24 hours after repeated failed attempts');
}

/**
 * Record a pending failure row, then count. Over the cap: remove our own row
 * and refuse (a capped caller costs no verification time). Returns the row id.
 */
async function beginAttempt(adapter, actor, now) {
  const key = `fail:${actorKey(actor)}`;
  const since = new Date(now - LIMIT_WINDOW_MS).toISOString();
  let id;
  let times;
  try {
    id = await adapter.recordStepUp(key, new Date(now).toISOString());
    times = await adapter.listStepUp(key, since, 200);
  } catch (err) {
    throw unavailable(err, 'the attempt could not be counted, so it was refused');
  }
  if (times.length > MAX_FAILED_STEP_UPS) {
    await settle(adapter.removeStepUp(id));
    throw new GuardRefusal('too_many_failed', 429, retryAfterSeconds(times.slice(0, -1), MAX_FAILED_STEP_UPS, now), 'too many failed confirmations');
  }
  return id;
}

/** A correct proof erases its own pending failure row. */
async function clearAttempt(adapter, id) {
  try { await adapter.removeStepUp(id); } catch { /* error-ok: a leftover row only counts against us */ }
}

/** Single use: true the first time `token` is claimed, false on replay. */
async function claimOnce(adapter, token, now) {
  return adapter.claimStepUp(`used:${token}`, new Date(now).toISOString());
}

/**
 * Count one reveal against the actor's budget BEFORE the value is decrypted.
 * Locked actors and a 11th reveal in 10 minutes are refused; a grant that
 * cannot be written is refused (fail closed).
 */
async function claimReveal(adapter, actor, now, alert) {
  await assertNotLocked(adapter, actor, now, alert);
  const key = `grant:${actorKey(actor)}`;
  const since = new Date(now - LIMIT_WINDOW_MS).toISOString();
  let id;
  let times;
  try {
    id = await adapter.recordStepUp(key, new Date(now).toISOString());
    times = await adapter.listStepUp(key, since, 200);
  } catch (err) {
    throw unavailable(err, 'the reveal could not be counted, so it was refused');
  }
  if (times.length > MAX_REVEALS) {
    await settle(adapter.removeStepUp(id));
    throw new GuardRefusal('rate_limited', 429, retryAfterSeconds(times.slice(0, -1), MAX_REVEALS, now), 'too many reveals in a short time');
  }
}

module.exports = {
  LIMIT_WINDOW_MS, MAX_FAILED_STEP_UPS, MAX_REVEALS, ESCALATION_CAPPED_WINDOWS, ESCALATION_LOOKBACK_MS, ESCALATION_BLOCK_MS,
  GuardRefusal, actorKey, evaluateEscalation, assertNotLocked, beginAttempt, clearAttempt, claimOnce, claimReveal,
};
