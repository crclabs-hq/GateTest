'use strict';
/**
 * Fetch one pinned answer-key dataset into the cache and verify it
 * (ADR-034 stage 1). Test data only: the cache lives OUTSIDE the repository
 * ($GATETEST_ANSWER_KEY_DIR, default ~/.cache/gatetest-answer-keys) and
 * nothing fetched is ever copied into the repo or the npm package.
 *
 * Verification, in order, any miss is a thrown NOT CHECKED reason (never a
 * score from an unverified tree):
 *   1. the fetched commit id equals the pinned SHA (a git commit id is a
 *      content hash of the whole tree);
 *   2. the sha256 of each pinned file (labels, LICENSE) equals the manifest;
 *   3. the LICENSE text still carries the licence the manifest records.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

function cacheDir(env = process.env) {
  return env.GATETEST_ANSWER_KEY_DIR || path.join(os.homedir(), '.cache', 'gatetest-answer-keys');
}

const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function git(args, cwd) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', timeout: 10 * 60 * 1000 });
}

/** Shallow-fetch exactly the pinned commit into `dest`. Throws with the git error. */
function fetchTree(ds, dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  for (const args of [['init', '-q'], ['fetch', '-q', '--depth', '1', ds.url, ds.sha], ['checkout', '-q', 'FETCH_HEAD']]) {
    const r = git(args, dest);
    if (r.status !== 0) throw new Error(`git ${args[0]} of ${ds.url}@${ds.sha.slice(0, 8)} failed: ${(r.stderr || r.stdout || r.error || '').toString().trim()}`);
  }
}

/** Throws a NOT CHECKED reason when the tree at `dir` is not the pinned one. */
function verifyTree(ds, dir) {
  const head = git(['rev-parse', 'HEAD'], dir);
  if (head.status !== 0 || head.stdout.trim() !== ds.sha) {
    throw new Error(`the fetched commit is ${head.stdout.trim() || 'unreadable'}, not the pinned ${ds.sha}`);
  }
  for (const [rel, want] of Object.entries(ds.files || {})) {
    const file = path.join(dir, rel);
    if (!fs.existsSync(file)) throw new Error(`pinned file ${rel} is missing from the fetched tree`);
    const got = sha256File(file);
    if (got !== want) throw new Error(`checksum mismatch for ${rel}: expected ${want}, got ${got}`);
  }
  const licensePath = path.join(dir, 'LICENSE');
  const text = fs.existsSync(licensePath) ? fs.readFileSync(licensePath, 'utf8') : '';
  if (!new RegExp(ds.licenseMatch).test(text)) throw new Error(`LICENSE no longer reads as ${ds.license} (looked for /${ds.licenseMatch}/)`);
}

/**
 * @returns {{dir:string, reused:boolean}} the verified checkout of `ds`
 * @throws Error with the NOT CHECKED reason
 */
function ensureDataset(ds, env = process.env) {
  const dest = path.join(cacheDir(env), ds.id, ds.sha);
  if (fs.existsSync(path.join(dest, '.git'))) {
    try { verifyTree(ds, dest); return { dir: dest, reused: true }; } catch { /* error-ok: a stale or damaged cache is re-fetched below */ }
  }
  fetchTree(ds, dest);
  verifyTree(ds, dest);
  return { dir: dest, reused: false };
}

module.exports = { cacheDir, ensureDataset, verifyTree, sha256File };
