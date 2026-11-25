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
 * server's own git token, so a repository on that git host (whose API reads nothing
 * without a credential) cannot be read there. Say that, and how to scan it,
 * instead of a generic failure.
 * @param {string} owner
 * @param {string} repo
 * @returns {{error: string, hint: string}}
 */
function needsSignInNotice(owner, repo) {
  return {
    error: `${owner}/${repo} is on a git host that needs sign-in to read: the free scan reads anonymously and cannot see it`,
    hint: 'Scan it through the GateTest integration installed on that repository, or run it locally: npx -p @gatetest/cli gatetest --suite quick',
  };
}

/**
 * What the free scan answers for a Merjax URL the public gate (gluecron-client.ts `gatePublicMerjaxRepo`) did (retired-ok: compatibility file name)
 * not clear for reading: private or unknown keeps the sign-in notice exactly as before; busy and empty are
 * their own honest states, never a pass. Null means the repository is public and has a head: scan it.
 * @param {{state: string}} gate
 * @param {string} owner
 * @param {string} repo
 * @returns {{status: number, code: string, error: string, hint: string, retryAfter?: number}|null}
 */
function merjaxGateRefusal(gate, owner, repo) {
  if (gate.state === 'public') return null;
  if (gate.state === 'busy') {
    return { status: 429, code: 'rate-limit', error: 'Merjax is busy, try again in a minute', hint: 'The git host limits how fast anonymous readers can ask; nothing was scored.', retryAfter: 60 };
  }
  if (gate.state === 'empty') {
    return { status: 422, code: 'no-source', error: `${owner}/${repo} is public on Merjax but has no commits yet, so there is nothing to scan`, hint: 'Push some code to the default branch and scan again.' };
  }
  return { status: 403, code: 'private_repo_sign_in', ...needsSignInNotice(owner, repo) };
}

module.exports = { withReadCoverage, needsSignInNotice, merjaxGateRefusal };
