'use strict';

/**
 * A caller that loads a repository itself (the free preview, the playground,
 * the paid-scan route) and then runs the engine must carry the loader's read
 * tally into the verdict. A file the git host refused is unread, never clean:
 * the verdict built on the rest is partial (or not checked when nothing was
 * read), and no letter grade is given over it. The wording and the status are
 * gate-verdict.js's (`readVerdictSentence`, `partialSummaryOf`, `checkedOf`);
 * this only attaches the tally so those functions see it (Doctrine 4).
 */

/**
 * @param {object} scanResult  what the engine dispatcher returned
 * @param {{intended:number, unread:number, statuses?:object}|null|undefined} readCoverage  `loadRepoFiles(...).readCoverage`
 * @returns {object} the same result when every file was read; otherwise a copy carrying `readCoverage`
 */
function withReadCoverage(scanResult, readCoverage) {
  if (!scanResult || !readCoverage || !(readCoverage.unread > 0)) return scanResult;
  return { ...scanResult, readCoverage };
}

module.exports = { withReadCoverage };
