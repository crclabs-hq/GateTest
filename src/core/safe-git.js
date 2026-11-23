'use strict';

/**
 * The one definition of how GateTest runs git inside a repository it does not trust.
 *
 * A scanned repository's own `.git/config` can name a command that git runs on its behalf: `core.fsmonitor`
 * executes on every index-reading call (status, diff, ls-files), `core.hooksPath` redirects hooks. These flags
 * switch both off for the call, `core.untrackedCache` off so no cache file is written, and `GIT_OPTIONAL_LOCKS=0`
 * so a read does not take the index lock. Used by src/core/migration-git-proof.js and, through `resolveDiffBase`'s
 * `hardened` option, by every git call that proof makes. (The runner's own git calls predate this and do not use
 * it yet: Known Issue 219 in docs/ROADMAP.md.)
 */

const { gitSync } = require('./hosted-mode');

const SAFE_GIT_FLAGS = Object.freeze([
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.untrackedCache=false',
]);

/** `git <flags> <args>` options: no optional locks, the caller's environment otherwise unchanged. */
function safeGitEnv(env = process.env) {
  return { ...env, GIT_OPTIONAL_LOCKS: '0' };
}

/** Run git with the safe flags in `cwd`; throws like execFileSync. */
function safeGitSync(args, cwd, options = {}) {
  return gitSync([...SAFE_GIT_FLAGS, ...args], {
    hosted: false,
    encoding: 'utf-8',
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
    ...options,
    env: safeGitEnv(options.env),
  });
}

module.exports = { SAFE_GIT_FLAGS, safeGitEnv, safeGitSync };
