/**
 * db-health: how long the oldest open transaction has been open (GT-F.121).
 *
 * On a Postgres-backed queue the thing that stalls vacuum, and so lets dead
 * queue rows pile up in front of the claim, is one long-lived transaction
 * holding back the xmin horizon. This reads the age of the oldest one from
 * pg_stat_activity and answers in the three-state contract (Doctrine #1):
 *
 *   { checked: true,  seconds, warn }   the age was read (0 = nothing open)
 *   { checked: false, reason }          the read failed or was denied
 *
 * A failed read is NEVER seconds 0: that would be a green light from a probe
 * that saw nothing. `warn` is true over OLDEST_TX_WARN_SECONDS.
 */

'use strict';

const OLDEST_TX_WARN_SECONDS = 300;

/**
 * @param {Function} sql tagged-template SQL function
 * @returns {Promise<{checked:true, seconds:number, warn:boolean}|{checked:false, reason:string}>}
 */
async function readOldestTransactionAge(sql) {
  try {
    const rows = await sql`
      SELECT COALESCE(MAX(EXTRACT(EPOCH FROM (NOW() - xact_start))), 0)::float8 AS seconds
      FROM pg_stat_activity
      WHERE state <> 'idle' AND xact_start IS NOT NULL AND pid <> pg_backend_pid()`;
    const raw = rows && rows[0] ? rows[0].seconds : null;
    const seconds = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
    if (!Number.isFinite(seconds)) {
      return { checked: false, reason: 'not checked: pg_stat_activity returned no age' };
    }
    const whole = Math.max(0, Math.round(seconds));
    return { checked: true, seconds: whole, warn: whole > OLDEST_TX_WARN_SECONDS };
  } catch (err) {
    const msg = err && err.message ? String(err.message).slice(0, 120) : 'unknown error';
    return { checked: false, reason: `not checked: pg_stat_activity unreadable (${msg})` };
  }
}

module.exports = { readOldestTransactionAge, OLDEST_TX_WARN_SECONDS };
