'use strict';

/**
 * The one definition of "a git URL the api-host worker can fetch" (KI #113 Phase 2).
 * scan-worker.js (execution) and scan-enqueue-poll.js (admission) both import it, so a
 * request row is never admitted that the worker would then mark terminal-failed.
 */
const GIT_URL_RE = /^https?:\/\/(www\.)?(github\.com|gitlab\.com)\//i;

function isGitRepoUrl(url) {
  return typeof url === 'string' && GIT_URL_RE.test(url);
}

module.exports = { GIT_URL_RE, isGitRepoUrl };
