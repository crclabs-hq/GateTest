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

/**
 * The free preview and the playground read anonymously and never with the
 * server's own git token, so a repository on Gluecron (whose API reads nothing
 * without a credential) cannot be read there. Say that, and how to scan it,
 * instead of a generic failure.
 * @param {string} owner
 * @param {string} repo
 * @returns {{error: string, hint: string}}
 */
function needsSignInNotice(owner, repo) {
  return {
    error: `${owner}/${repo} is on Gluecron, a git host that needs sign-in to read: the free scan reads anonymously and cannot see it`,
    hint: 'Scan it through the GateTest integration installed on that repository, or run it locally: npx -p @gatetest/cli gatetest --suite quick',
  };
}

module.exports = { withReadCoverage, needsSignInNotice };
