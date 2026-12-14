'use strict';

/**
 * The one definition of how GateTest runs git inside a repository it does not trust (KI #219).
 *
 * A scanned repository's own `.git/config` can name a command that git runs on its behalf: `core.fsmonitor`
 * executes on every index-reading call (status, diff, ls-files), `core.hooksPath` redirects hooks. These flags
 * switch both off for the call, `core.untrackedCache` off so no cache file is written, and `--no-optional-locks`
 * (plus `GIT_OPTIONAL_LOCKS=0` when a custom env is supplied) so a read does not take the index lock.
 * Supports `{ hosted: true }` cleanly through `gitSync` (`assertHostedExec` + `hostedGitEnv`).
 */

const { gitSync, SAFE_GIT_FLAGS, hasSafeGitFlagsPrefix } = require('./hosted-mode');

/** `git <flags> <args>` options: no optional locks, the caller's environment otherwise unchanged. */
function safeGitEnv(env = process.env) {
  return { ...env, GIT_OPTIONAL_LOCKS: '0' };
}

/** Prepend the exact frozen SAFE_GIT_FLAGS + `--no-optional-locks` without duplicating either. */
function prependSafeGitFlags(args) {
  const list = Array.isArray(args) ? args : [];
  const rest = hasSafeGitFlagsPrefix(list) ? list.slice(SAFE_GIT_FLAGS.length) : list;
  return rest[0] === '--no-optional-locks'
    ? [...SAFE_GIT_FLAGS, ...rest]
    : [...SAFE_GIT_FLAGS, '--no-optional-locks', ...rest];
}

/** Run git with the safe flags in `cwd`; throws like execFileSync. */
function safeGitSync(args, cwd, options = {}) {
  const { env, ...rest } = options;
  const execOptions = {
    hosted: false,
    encoding: 'utf-8',
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
    ...rest,
  };
  if (execOptions.hosted === true) {
    if (env !== undefined) execOptions.env = env;
  } else if (env !== undefined) {
    execOptions.env = safeGitEnv(env);
  }
  return gitSync(prependSafeGitFlags(args), execOptions);
}

module.exports = { SAFE_GIT_FLAGS, safeGitEnv, prependSafeGitFlags, safeGitSync };
