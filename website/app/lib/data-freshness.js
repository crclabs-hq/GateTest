'use strict';

/**
 * Freshness of a published measurement (precision.json, language-recall.json,
 * head-to-head.json). The page used to say "Measured nightly" above a figure
 * dated six weeks earlier, because the nightly corpus job on the git host
 * writes its result to a CI artifact, not into these site files; the files are
 * refreshed only when someone publishes them (docs/ops/precision-nightly.md).
 * So a cadence word is a claim the DATA must earn: this module is the one place
 * that turns a generatedAt date and a named threshold into the words a page may
 * use. A figure never wears "nightly" or "live" unless it is younger than its
 * threshold, and it always carries its own measured date.
 */

/** Days a figure may age before its page stops calling it current. One home, per data file. */
const MAX_AGE_DAYS = Object.freeze({
  precision: 3, // refreshed by the nightly corpus; three days tolerates a weekend
  headToHead: 14, // weekly, plus slack for a missed Monday (head-to-head.js STALE_AFTER_DAYS)
  languageRecall: 30, // no schedule; a month is the longest it may read as current
});

const DAY_MS = 86_400_000;

function ageDays(generatedAt, now = Date.now()) {
  const t = typeof generatedAt === 'string' ? Date.parse(generatedAt) : NaN;
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.floor((now - t) / DAY_MS));
}

/**
 * @param {string} generatedAt ISO timestamp from the data file
 * @param {number} maxDays     a MAX_AGE_DAYS entry
 * @param {{ engineVersion?: string, now?: number }} [opts]
 * @returns {{ date: string|null, ageDays: number|null, stale: boolean, current: boolean, label: string }}
 *   `current` is true only for a parseable date within the threshold; an
 *   unparseable date is stale ("not checked"), never current.
 */
function freshness(generatedAt, maxDays, opts = {}) {
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const age = ageDays(generatedAt, now);
  const date = age === null ? null : new Date(Date.parse(generatedAt)).toISOString().slice(0, 10);
  const current = age !== null && age <= maxDays;
  const engine = opts.engineVersion ? ` with engine ${opts.engineVersion}` : '';
  const label = date === null
    ? 'Measurement date unknown'
    : `Last measured ${date}${engine}`;
  return { date, ageDays: age, stale: !current, current, label };
}

/** The cadence word a page may print: only while the data is within its threshold. */
function cadenceWord(generatedAt, maxDays, word, now = Date.now()) {
  return freshness(generatedAt, maxDays, { now }).current ? word : '';
}

module.exports = { MAX_AGE_DAYS, freshness, cadenceWord, ageDays };
