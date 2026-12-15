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
const stage2Loaders = require('./answer-key-stage2-loaders');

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
  const headSha = String(head.stdout || '').trim();
  if (head.status !== 0 || headSha !== ds.sha) {
    throw new Error(`the fetched commit is ${headSha || 'unreadable'}, not the pinned ${ds.sha}`);
  }
  for (const [rel, want] of Object.entries(ds.files || {})) {
    const file = path.join(dir, rel);
    let got;
    try { got = sha256File(file); } catch (err) {
      if (err && err.code === 'ENOENT') throw new Error(`pinned file ${rel} is missing from the fetched tree`);
      throw err;
    }
    if (got !== want) throw new Error(`checksum mismatch for ${rel}: expected ${want}, got ${got}`);
  }
  const licensePath = path.join(dir, ds.licenseFile || 'LICENSE');
  let text = '';
  try { text = fs.readFileSync(licensePath, 'utf8'); } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  if (!new RegExp(ds.licenseMatch).test(text)) throw new Error(`LICENSE no longer reads as ${ds.license} (looked for /${ds.licenseMatch}/)`);
}

/**
 * @returns {{dir:string, reused:boolean}} the verified checkout of `ds`
 * @throws Error with the NOT CHECKED reason
 */
function ensureDataset(ds, env = process.env) {
  const dest = path.join(cacheDir(env), ds.id, ds.sha);
  try {
    verifyTree(ds, dest);
    return { dir: dest, reused: true };
  } catch (err) {
    // error-ok: a missing, stale or damaged cache entry is re-fetched below
    void err;
  }
  fetchTree(ds, dest);
  verifyTree(ds, dest);
  return { dir: dest, reused: false };
}

const STAGE2_KINDS = new Set(['codeql-query-tests', 'openssf-cve-benchmark', 'ghsa-osv-cleanvul']);

/** Fetch/verify (or use `opts.dir`) and dispatch a Stage 2 answer-key dataset loader. Fail-closed to NOT CHECKED. */
function loadStage2Dataset(ds, opts = {}) {
  if (!ds || typeof ds !== 'object') return { status: 'NOT CHECKED', reason: 'stage-2 dataset descriptor must be an object' };
  if (!STAGE2_KINDS.has(ds.kind)) return { status: 'NOT CHECKED', reason: `unsupported stage-2 dataset kind: ${ds.kind}` };
  let dir = opts.dir || null;
  let reused = false;
  if (dir) {
    if (opts.verify === true) {
      try { verifyTree(ds, dir); } catch (err) { return { status: 'NOT CHECKED', reason: String(err && err.message ? err.message : err) }; }
    }
  } else if (!(ds.kind === 'ghsa-osv-cleanvul' && opts.records !== undefined)) {
    try { ({ dir, reused } = ensureDataset(ds, opts.env)); } catch (err) {
      return { status: 'NOT CHECKED', reason: String(err && err.message ? err.message : err) };
    }
  }
  const merged = { ...ds, ...opts };
  if (ds.kind === 'codeql-query-tests') return { ...stage2Loaders.loadCodeqlQueryTests(dir, merged), datasetId: ds.id, cacheReused: reused };
  if (ds.kind === 'openssf-cve-benchmark') return { ...stage2Loaders.loadOpenssfCveBenchmark(dir, merged), datasetId: ds.id, cacheReused: reused };
  const src = opts.records !== undefined ? opts.records : dir;
  return { ...stage2Loaders.loadGhsaOsvFixPairs(src, merged), datasetId: ds.id, cacheReused: reused };
}

module.exports = { cacheDir, ensureDataset, verifyTree, sha256File, loadStage2Dataset };
