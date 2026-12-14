'use strict';
/**
 * git inside a repository we do not trust, for calls that must never run a command the repo names.
 *
 * safe-git.js closes fsmonitor and hooks. This closes the other door: a LAZY FETCH. A scanned repo whose
 * .git/config says extensions.partialclone plus a promisor remote (ssh:// with core.sshCommand, an ext::
 * URL, a file:// remote with remote.<n>.uploadpack, a helper) makes `git cat-file` / `blame` of a missing
 * blob run that command. Three independent layers, each enough on its own, none consulting the repo:
 *
 *  1. `protocol-flags`: `-c protocol.allow=never` AND `-c protocol.<name>.allow=never` for every transport.
 *     Both are needed: a specific key beats the general one, so hostile config `protocol.ssh.allow=always`
 *     defeats `protocol.allow=never` alone. A `-c` flag beats the repo's config. (protocol.*.allow: git 2.12.)
 *  2. `allow-protocol-env`: GIT_ALLOW_PROTOCOL=none. git's documentation: when set it behaves as if
 *     protocol.allow=never and only the listed protocols are `always`, overriding any existing configuration,
 *     so it also covers a transport helper we did not list. (git 2.3.5 / 2.4.)
 *  3. `lazy-env`: GIT_NO_LAZY_FETCH=1 (git 2.44; ignored by older git, which is why 1 and 2 exist).
 *
 * Also set on every call: GIT_NO_REPLACE_OBJECTS=1 (replace refs cannot rewrite history; ancient) and
 * GIT_TERMINAL_PROMPT=0 (git 2.3). Tests prove each layer alone: tests/gt-c15-mute-audit-hardening.test.js.
 */

const { safeGitSync } = require('./safe-git');

const TRANSPORTS = Object.freeze(['ssh', 'ext', 'file', 'http', 'https', 'git', 'ftp', 'ftps']);
const LAYERS = Object.freeze(['protocol-flags', 'allow-protocol-env', 'lazy-env']);

const protocolFlags = () => ['-c', 'protocol.allow=never', ...TRANSPORTS.flatMap((p) => ['-c', `protocol.${p}.allow=never`])];

/** The environment layer for the chosen `layers` (tests pass a subset to prove each alone). */
function untrustedGitEnv(layers = LAYERS) {
  const env = { GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0' };
  if (layers.includes('allow-protocol-env')) env.GIT_ALLOW_PROTOCOL = 'none';
  if (layers.includes('lazy-env')) env.GIT_NO_LAZY_FETCH = '1';
  return env;
}

/**
 * Run git with every layer (default) in `cwd`; throws like execFileSync.
 * `options`: execFileSync options plus `layers` (tests only: a subset of LAYERS).
 */
function untrustedGit(args, cwd, options = {}) {
  const { layers = LAYERS, env, ...rest } = options;
  const flags = layers.includes('protocol-flags') ? protocolFlags() : [];
  return safeGitSync([...flags, ...args], cwd, { ...rest, env: { ...process.env, ...env, ...untrustedGitEnv(layers) } });
}

module.exports = { untrustedGit, untrustedGitEnv, LAYERS, TRANSPORTS };
