'use strict';
/**
 * A sandbox copy of the project for anything that must WRITE to run — the
 * mutation module used to write each mutant into the user's real source
 * file and restore it afterwards, which is one SIGKILL away from a corrupt
 * working tree (the Fifty, move 20: never write to the user's tree).
 *
 * The copy carries the tracked shape of the tree: every file except the
 * walk-excluded directories. `node_modules` (at any depth) is symlinked by
 * default for callers that only patch source files (e.g. fix-proof-gate.js),
 * or listed without linking when `symlinkNodeModules: false` so a caller that
 * runs untrusted/mutated code copies dependencies instead
 * (src/core/suite-sandbox.js copyDependencies) with no link back to the real
 * tree. Bounded: past MAX_FILES or MAX_BYTES the copy is refused and the
 * caller reports "not run" instead of mutating in place — a refusal is
 * honest, a silent fallback is the defect this file exists to remove.
 */

const fs = require('fs');
const os = require('os');
const { gitSync } = require('./hosted-mode');
const { scrubbedSuiteEnv, sandboxGitEnv } = require('./suite-env');
const path = require('path');
const { repoRelative } = require('./repo-path');
const { WALK_EXCLUDES } = require('./walk-excludes');

// The walks skip build output, vendored trees and agent state as NOT
// first-party source, but a TRACKED file under one of them is part of the
// checkout and a test suite reads it as data: `.claude/agents/*` (build-plan,
// docs-audit, retired-names, thin-action-sync) and `vendor/thin-action/*`
// (doc-truth). Mutation nightly run #6 (2026-10-31) skipped with "the suite
// does not pass in the sandbox copy" because the copy left them out. So after
// the walk, every tracked file under an excluded directory is carried too
// (bounded like the rest). Scratch is never carried even when tracked.
const NEVER_CARRY = Object.freeze(['.claude/worktrees', '.claude/scratch']);

const MAX_FILES = 40000;
const MAX_BYTES = 512 * 1024 * 1024;
const SKIP = new Set(WALK_EXCLUDES.filter((n) => n !== 'node_modules'));

/**
 * @param {string} projectRoot
 * @param {{prefix?:string, maxFiles?:number, maxBytes?:number, onCreated?:(dir:string)=>void, symlinkNodeModules?:boolean}} [opts]
 * @returns {{dir:string, files:number, bytes:number, symlinked:string[], dependencies:string[]}|{error:string}}
 */
function copyTreeForSandbox(projectRoot, opts = {}) {
  const maxFiles = opts.maxFiles || MAX_FILES;
  const maxBytes = opts.maxBytes || MAX_BYTES;
  const symlinkNodeModules = opts.symlinkNodeModules !== false;
  const root = path.resolve(projectRoot);
  let dir;
  try { dir = fs.mkdtempSync(path.join(os.tmpdir(), opts.prefix || 'gt-sandbox-')); } catch (err) { return { error: `cannot create a sandbox: ${err.message}` }; }
  if (typeof opts.onCreated === 'function') opts.onCreated(dir);
  const stat = { files: 0, bytes: 0, symlinked: [], dependencies: [] };

  const walk = (src, dst) => {
    let entries;
    try { entries = fs.readdirSync(src, { withFileTypes: true }); } catch { return; } // error-ok — an unreadable dir is left out of the copy
    fs.mkdirSync(dst, { recursive: true });
    for (const e of entries) {
      const from = path.join(src, e.name);
      const to = path.join(dst, e.name);
      if (e.name === 'node_modules' && (e.isDirectory() || e.isSymbolicLink())) {
        const rel = repoRelative(root, from);
        stat.dependencies.push(rel);
        if (symlinkNodeModules) {
          fs.symlinkSync(from, to, 'junction');
          stat.symlinked.push(rel);
        }
        continue;
      }
      if (SKIP.has(e.name)) continue;
      if (e.isSymbolicLink()) continue; // never follow a link out of the tree
      if (e.isDirectory()) { walk(from, to); continue; }
      if (!e.isFile()) continue;
      // Copy, then measure the COPY: no check on the source followed by an
      // act on it (raceCondition:fs-toctou, found by the self-scan).
      fs.copyFileSync(from, to);
      stat.files++; stat.bytes += fs.statSync(to).size;
      if (stat.files > maxFiles || stat.bytes > maxBytes) {
        throw Object.assign(new Error(`tree exceeds the sandbox bound (${stat.files} files / ${Math.round(stat.bytes / 1048576)} MB; limit ${maxFiles} files / ${Math.round(maxBytes / 1048576)} MB)`), { bound: true });
      }
    }
  };

  const carryTracked = () => {
    let listed = '';
    try { listed = gitSync(['ls-files', '-z'], { hosted: false, cwd: root, env: scrubbedSuiteEnv(), encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 * 1024 * 1024 }); } catch { return; } // error-ok — no index: nothing is known to be tracked
    for (const rel of listed.split('\0').filter(Boolean)) {
      const segs = rel.split('/');
      if (!segs.slice(0, -1).some((n) => SKIP.has(n)) || segs.includes('node_modules')) continue;
      if (NEVER_CARRY.some((n) => rel === n || rel.startsWith(`${n}/`))) continue;
      const to = path.join(dir, rel);
      try {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(path.join(root, rel), to);
      } catch { continue; } // error-ok — a tracked path deleted from the working tree is not in the checkout either
      stat.files++; stat.bytes += fs.statSync(to).size;
      if (stat.files > maxFiles || stat.bytes > maxBytes) throw Object.assign(new Error(`tree exceeds the sandbox bound (${stat.files} files)`), { bound: true });
    }
  };

  try {
    walk(root, dir);
    carryTracked();
  } catch (err) {
    removeTree(dir);
    return { error: err.message };
  }
  return { dir, ...stat };
}

/**
 * Give the copy a version-control index of its own so a suite that asks the
 * tool about the tree (`ls-files --eol`) gets the same answer it gets in the
 * checkout. A FRESH repository in the sandbox: the real metadata dir is never
 * copied or linked, so nothing a test does can touch the user's repository.
 * No history is carried; a test that reads the real log is the one kind this
 * cannot serve (the caller lists those as not checked).
 * @returns {{ok:true}|{ok:false, reason:string}}
 */
function initSandboxIndex(dir) {
  let home;
  try {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sbhome-'));
    const env = sandboxGitEnv(dir, home);
    const run = (args) => gitSync(args, { hosted: false, cwd: dir, env, stdio: 'pipe', timeout: 120000 });
    run(['init', '-q']);
    run(['add', '-A']);
    run(['commit', '-q', '--no-gpg-sign', '--no-verify', '-m', 'sandbox snapshot']);
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: String(err.stderr || err.message).trim().split('\n')[0].slice(0, 160) };
  } finally {
    removeTree(home);
  }
}

/** Best-effort removal; never throws. */
function removeTree(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* error-ok — a leftover temp dir is not a scan failure */ }
}

module.exports = { copyTreeForSandbox, initSandboxIndex, removeTree, MAX_FILES };
