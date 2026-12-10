'use strict';

/**
 * The one definition of "a git URL the api-host worker can fetch" (KI #113 Phase 2).
 * scan-worker.js (execution) and scan-enqueue-poll.js (admission) both import it, so a
 * request row is never admitted that the worker would then mark terminal-failed.
 */
const { parseHostedRepoUrl } = require('./repo-url');

const GIT_URL_RE = /^https?:\/\/(www\.)?(github\.com|gitlab\.com)\//i;

function isGitRepoUrl(url) {
  return typeof url === 'string' && GIT_URL_RE.test(url);
}

/** A Merjax repo URL, by the one host table (repo-url.js, both names, exact hostnames). */
function isMerjaxRepoUrl(url) {
  const parsed = parseHostedRepoUrl(url);
  return parsed !== null && parsed.host === 'gluecron'; // retired-ok: compatibility identifier (the stored host value)
}

/** What the request door admits: the worker's git hosts plus public Merjax (read anonymously, behind the public gate). */
function isDoorRepoUrl(url) {
  return isGitRepoUrl(url) || isMerjaxRepoUrl(url);
}

module.exports = { GIT_URL_RE, isGitRepoUrl, isMerjaxRepoUrl, isDoorRepoUrl };
