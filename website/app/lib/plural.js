'use strict';
/**
 * One plural helper for every count the free scanner prints (Doctrine #4):
 * "1 finding", "2 findings", never "1 findings". Client-safe, no Node imports.
 * Regular nouns only (add an "s"); pass `pluralForm` for an irregular one.
 *
 * @param {number} n
 * @param {string} singular
 * @param {string} [pluralForm]
 * @returns {string} for example "3 findings"
 */
function plural(n, singular, pluralForm) {
  const count = Number.isFinite(n) ? n : 0;
  return `${count} ${count === 1 ? singular : (pluralForm || `${singular}s`)}`;
}

/**
 * A count of findings in one severity band, in the severity map's words:
 * "1 blocking", "1 error, not blocking", "3 warnings", "2 info". The map's word
 * is singular ("warning"), so a bare `${n} ${word}` read "3 warning".
 * @param {number} n
 * @param {string} band  blocking | held | warning | info
 */
function bandCount(n, band) {
  if (band === 'held') return `${plural(n, 'error')}, not blocking`;
  if (band === 'warning') return plural(n, 'warning');
  return `${Number.isFinite(n) ? n : 0} ${band}`;
}

module.exports = { plural, bandCount };
