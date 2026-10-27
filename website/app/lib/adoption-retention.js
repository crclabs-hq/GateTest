'use strict';
/**
 * How long the adoption counts (`adoption_events`, GT-D.1) are kept: THE one
 * definition of the window. Craig 2026-10-27, verbatim: "privacy OK, 13 months
 * retention".
 *
 * A leaf on purpose (no requires): the legal facts (`legal/_facts.js`) import
 * it so the privacy page says the number the purge enforces, and the purge
 * (adoption-retention-job.js) imports it so the number is never typed twice.
 * `tests/adoption-retention.test.js` pins that the copy and the code agree.
 */

const ADOPTION_RETENTION_MONTHS = 13;

/**
 * `now` minus `months` calendar months, in UTC, as a Date. A day that does not
 * exist in the target month is clamped to its last day (31 Mar - 1 month is
 * 28/29 Feb, never 3 Mar), so the cutoff never lands later than it should.
 * Rows older than this are the ones to delete; a row exactly on it stays.
 *
 * @param {Date|number} [now]
 * @param {number} [months]
 */
function retentionCutoff(now = new Date(), months = ADOPTION_RETENTION_MONTHS) {
  const t = new Date(now);
  const total = t.getUTCFullYear() * 12 + t.getUTCMonth() - months;
  const year = Math.floor(total / 12);
  const month = total - year * 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(
    year, month, Math.min(t.getUTCDate(), lastDay),
    t.getUTCHours(), t.getUTCMinutes(), t.getUTCSeconds(), t.getUTCMilliseconds(),
  ));
}

module.exports = { ADOPTION_RETENTION_MONTHS, retentionCutoff };
