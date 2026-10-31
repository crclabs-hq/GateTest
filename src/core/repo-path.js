'use strict';
/**
 * The repo-relative form of a path: ONE definition (Doctrine §4).
 *
 * `path.relative()` answers with the OS separator, so a module that embedded
 * the raw answer in a finding reported `src\index.html` on a Windows checkout
 * and `src/index.html` on the Linux CI gating the same commit. A finding id,
 * its `file` field, a `.gatetestignore` line and a baseline fingerprint
 * (`.gatetest/baseline.json`) all carry that string, so the same finding had
 * two identities (KI #109: 27 test files red on Windows only, and a baseline
 * written on one OS silently not matching on the other). Every module reaches
 * for `repoRelative()` instead, and the answer is `/`-joined on every OS.
 */
const fs = require('fs');
const path = require('path');

/**
 * `/`-joined form of a path that may carry either separator. Backslashes are
 * treated as separators on every OS: a report or ignore line written on
 * Windows must still read on Linux (finding-registry, ignore-file and
 * test-paths made the same choice, each in a private copy until now).
 * @param {string} p
 * @returns {string}
 */
function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

/**
 * Repo-relative, `/`-joined: the form a path takes inside a finding on every OS.
 * @param {string} root  absolute project root
 * @param {string} abs   absolute (or root-relative) file path
 * @returns {string}
 */
function repoRelative(root, abs) {
  const rel = path.relative(root, abs);
  if (rel !== '..' && !rel.startsWith('..' + path.sep)) return toPosix(rel);
  // Outside the root as spelled: a symlinked root (macOS /var -> /private/var)
  // against a tool that reports the real path. Compare real paths before
  // reporting the file as outside the repo.
  try {
    return toPosix(path.relative(fs.realpathSync(root), fs.realpathSync(abs)));
  } catch {
    return toPosix(rel); // error-ok — a path that does not exist keeps the lexical answer
  }
}

module.exports = { repoRelative, toPosix };
