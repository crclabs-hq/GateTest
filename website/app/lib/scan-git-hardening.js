'use strict';
/**
 * How the per-job child runs git and unpacks a repository (ADR-010 "Git
 * hardening"). One definition for the scan plane; it builds on the hosted-mode
 * environment scrub (src/core/hosted-mode.js hostedGitEnv, which drops every
 * GIT_* variable) instead of repeating it.
 *
 *   - no hooks: core.hooksPath=/dev/null
 *   - no fsmonitor: core.fsmonitor=false (a config-supplied command runs on status)
 *   - protocols: protocol.allow=never, then https only; GIT_ALLOW_PROTOCOL=https;
 *     file://, ssh://, git://, ext:: and scp-style remotes are refused up front
 *   - no submodule recursion, and none is ever initialised
 *   - GIT_CONFIG_NOSYSTEM=1, GIT_CONFIG_GLOBAL=/dev/null, HOME and XDG_CONFIG_HOME
 *     pointing at an empty directory the caller owns
 *   - archive entries and the unpacked tree are checked: `..` segments, absolute
 *     paths, NUL, symlinks resolving outside the work directory, hard links
 *     (a file with link count > 1 can alias a file outside), devices, fifos
 */

const fs = require('node:fs');
const path = require('node:path');
const { hostedGitEnv } = require('../../../src/core/hosted-mode.js');

const HARDENING_CONFIG = Object.freeze([
  'core.hooksPath=/dev/null',
  'core.fsmonitor=false',
  'core.symlinks=false',
  'protocol.allow=never',
  'protocol.https.allow=always',
  'submodule.recurse=false',
  'transfer.fsckObjects=true',
  'fetch.fsckObjects=true',
  'receive.fsckObjects=true',
  'advice.detachedHead=false',
]);

/** `git` argv with the hardening config in front: gitArgs(['clone', url]). */
function gitArgs(args) {
  return [...HARDENING_CONFIG.flatMap((c) => ['-c', c]), ...args];
}

/** The environment of a git child: no inherited GIT_*, no system or global config, an empty HOME. */
function gitEnv(base, emptyHome) {
  return {
    ...hostedGitEnv(base),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: 'https',
    GIT_TERMINAL_PROMPT: '0',
    HOME: emptyHome,
    XDG_CONFIG_HOME: emptyHome,
  };
}

/** null when `url` is a plain https URL, else why it is refused. */
function unsafeRemoteReason(url) {
  if (typeof url !== 'string' || url.length === 0 || url.length > 2048) return 'empty or oversized remote';
  if (/[\0\r\n]/.test(url)) return 'control character in remote';
  let u;
  try { u = new URL(url); } catch { return 'not a URL (scp-style and ext:: remotes are refused)'; }
  if (u.protocol !== 'https:') return `protocol ${u.protocol} is refused (https only)`;
  if (u.username || u.password) return 'credentials in the URL are refused';
  return null;
}

/** null when an archive entry name may be extracted, else why not. */
function unsafeArchiveEntryReason(name) {
  if (typeof name !== 'string' || name.length === 0) return 'empty entry name';
  if (name.includes('\0')) return 'NUL in entry name';
  if (name.length > 4096) return 'oversized entry name';
  const n = name.replace(/\\/g, '/');
  if (n.startsWith('/') || /^[A-Za-z]:/.test(n)) return 'absolute path';
  if (n.split('/').includes('..')) return 'parent-directory segment';
  return null;
}

/**
 * Walk an unpacked tree and report anything that could alias or escape it.
 * @returns {{ok:boolean, problems:string[], entries:number}}
 */
function checkTreeSafe(root, { maxEntries = 200000 } = {}) {
  const problems = [];
  const realRoot = fs.realpathSync(root);
  let entries = 0;
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      entries += 1;
      if (entries > maxEntries) { problems.push(`more than ${maxEntries} entries`); return; }
      const p = path.join(dir, name);
      const st = fs.lstatSync(p);
      const rel = path.relative(realRoot, p);
      if (st.isSymbolicLink()) {
        let target;
        try { target = fs.realpathSync(p); } catch { problems.push(`dangling symlink: ${rel}`); continue; }
        if (target !== realRoot && !target.startsWith(realRoot + path.sep)) problems.push(`symlink escapes the work directory: ${rel}`);
      } else if (st.isDirectory()) {
        walk(p);
      } else if (st.isFile()) {
        if (st.nlink > 1) problems.push(`hard link: ${rel}`);
      } else {
        problems.push(`special file: ${rel}`);
      }
      if (problems.length >= 50) return;
    }
  };
  walk(realRoot);
  return { ok: problems.length === 0, problems, entries };
}

module.exports = { HARDENING_CONFIG, gitArgs, gitEnv, unsafeRemoteReason, unsafeArchiveEntryReason, checkTreeSafe };
