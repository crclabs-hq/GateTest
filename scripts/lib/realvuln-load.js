'use strict';
/**
 * RealVuln loader (ADR-034 section 2, tier 1): read the labels of the pinned
 * framework checkout, choose a deterministic subset, and fetch each target
 * application at its labelled commit into the lab cache. Targets keep their own
 * licences, so they live only in $GATETEST_ANSWER_KEY_DIR (default
 * ~/.cache/gatetest-answer-keys), never in this repository or the npm package.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { cacheDir } = require('./answer-key-fetch');

const GT_DIR = 'ground-truth';
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/**
 * The ground-truth content hash upstream publishes (compute_gt_hash.py): sha256
 * over, for every ground-truth/<repo>/ground-truth.json in sorted path order,
 * the UTF-8 path, a newline and the file bytes. Recomputed here so the labels
 * we score are the labels the manifest names, not merely the pinned commit.
 */
function groundTruthHash(dir) {
  const h = crypto.createHash('sha256');
  // Sorted as whole path strings, as upstream's glob is: "a-b/x" sorts before "a/x".
  const rels = fs.readdirSync(path.join(dir, GT_DIR)).map((slug) => `${GT_DIR}/${slug}/ground-truth.json`)
    .filter((rel) => fs.existsSync(path.join(dir, rel))).sort();
  for (const rel of rels) {
    h.update(Buffer.from(rel, 'utf8'));
    h.update(Buffer.from('\n'));
    h.update(fs.readFileSync(path.join(dir, rel)));
  }
  return `sha256:${h.digest('hex')}`;
}

/** Every repository's parsed ground-truth file, in slug order. Throws on an unreadable file (NOT CHECKED, never a partial key). */
function readGroundTruth(dir) {
  return fs.readdirSync(path.join(dir, GT_DIR)).sort()
    .filter((slug) => fs.existsSync(path.join(dir, GT_DIR, slug, 'ground-truth.json')))
    .map((slug) => ({ slug, gt: JSON.parse(fs.readFileSync(path.join(dir, GT_DIR, slug, 'ground-truth.json'), 'utf8')) }));
}

/**
 * The subset to score: repositories of a supported language, with at least one
 * scored vulnerability, no larger than `maxLoc`, ordered by sha256(seed + slug)
 * and cut at `max`. Same labels and same options give the same list.
 */
function selectSubset(repos, { max, maxLoc, seed, languages }) {
  const eligible = repos.filter(({ gt }) => languages.includes(gt.language)
    && Number.isFinite(gt.loc) && gt.loc <= maxLoc
    && (gt.findings || []).some((f) => f.is_vulnerable && f.scoring !== 'non_scoring'));
  return eligible
    .map((r) => ({ ...r, order: sha256(`${seed}:${r.slug}`) }))
    .sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0))
    .slice(0, max);
}

const git = (args, cwd) => spawnSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', timeout: 10 * 60 * 1000 });

/** Fetch `url` at exactly `sha` into `dest` and prove HEAD is that commit. Throws the NOT CHECKED reason. */
function fetchCommit(url, sha, dest) {
  if (!/^[0-9a-f]{40}$/.test(String(sha))) throw new Error(`the labelled commit "${sha}" is not a full 40-hex SHA`);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  for (const args of [['init', '-q'], ['fetch', '-q', '--depth', '1', url, sha], ['checkout', '-q', 'FETCH_HEAD']]) {
    const r = git(args, dest);
    if (r.status !== 0) throw new Error(`git ${args[0]} of ${url}@${sha.slice(0, 8)} failed: ${(r.stderr || r.stdout || r.error || '').toString().trim()}`);
  }
  const head = git(['rev-parse', 'HEAD'], dest);
  if (head.status !== 0 || head.stdout.trim() !== sha) throw new Error(`the fetched commit is ${head.stdout.trim() || 'unreadable'}, not the labelled ${sha}`);
}

/** The verified checkout of one target in the lab cache; reuses a cached one whose HEAD still equals the label. */
function ensureTarget(slug, gt, env = process.env) {
  const dest = path.join(cacheDir(env), 'realvuln-targets', slug, gt.commit_sha);
  if (fs.existsSync(path.join(dest, '.git'))) {
    const head = git(['rev-parse', 'HEAD'], dest);
    if (head.status === 0 && head.stdout.trim() === gt.commit_sha) return { dir: dest, reused: true };
  }
  fetchCommit(gt.repo_url, gt.commit_sha, dest);
  return { dir: dest, reused: false };
}

/**
 * Ground-truth paths are relative to the repository root, except for a layout
 * the file declares (`source_layout`); a label whose file is not in the
 * checkout cannot be scored and is counted, not silently dropped.
 * @returns {{present:number, missing:number, sample:string[]}}
 */
function labelFilesPresent(dir, gt) {
  const files = new Set((gt.findings || []).map((f) => f.file));
  const gone = [...files].filter((f) => !fs.existsSync(path.join(dir, f)));
  return { present: files.size - gone.length, missing: gone.length, sample: gone.slice(0, 3) };
}

module.exports = { groundTruthHash, readGroundTruth, selectSubset, fetchCommit, ensureTarget, labelFilesPresent };
