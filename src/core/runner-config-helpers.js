'use strict';

/** `summary.trust.counts` entries for the config keys an untrusted scan did not apply (one per key). */
function configPending(runner) {
  return runner.config && Array.isArray(runner.config.trustPending) ? runner.config.trustPending : [];
}

function configCounts(withheld) {
  const counts = {};
  for (const w of withheld || []) counts[w.id] = (counts[w.id] || 0) + 1;
  return counts;
}

/** What a summary says in place of a number when the run had no repository file set to count. */
const NOT_COUNTED_NO_REPO_SCAN = 'not counted (no repository scan)';

module.exports = { configPending, configCounts, NOT_COUNTED_NO_REPO_SCAN };
