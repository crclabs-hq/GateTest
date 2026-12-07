'use strict';
/**
 * The weekly unseen holdout list (ADR-034 section 2, tier 7): its one reader and
 * its one validator (Doctrine 4). scripts/holdout-scan.js and the schema test
 * both go through here, so a list the scanner would accept is a list the test
 * accepts.
 */

const fs = require('fs');
const path = require('path');
const {
  DEFAULT_MIN_REPOS,
  validateWeeklyHoldoutManifest,
} = require('../../src/core/weekly-holdout-job');

const ROOT = path.join(__dirname, '..', '..');
const LIST_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');
const TUNING_CORPUS_PATH = path.join(ROOT, 'reliability-corpus', 'real-world.json');
const EARLIER_HOLDOUT_FILES = [
  path.join(ROOT, 'docs', 'precision', 'holdout-a-2026-11-25-detail.json'),
  path.join(ROOT, 'docs', 'precision', 'holdout-b-2026-11-25-detail.json'),
];
const LANGUAGES = ['js-ts', 'python', 'go', 'java', 'php-wordpress', 'terraform'];
const SHA_RE = /^[0-9a-f]{40}$/;
const URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ID_RE = /^[A-Za-z0-9_.-]+_[A-Za-z0-9_.-]+$/;
const LEGACY_OPTIONAL_CODES = new Set(['MISSING_SEED', 'MISSING_PROVENANCE', 'INSUFFICIENT_REPOS']);

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; } // error-ok — optional contamination reference file
}

/** Load the tuning corpus and earlier holdout repo lists for contamination checks. */
function loadContaminationSets(root = ROOT) {
  const tuningPath = root === ROOT ? TUNING_CORPUS_PATH : path.join(root, 'reliability-corpus', 'real-world.json');
  const tuning = readJsonIfExists(tuningPath);
  const seenTuningRepos = tuning && Array.isArray(tuning.repos)
    ? tuning.repos.map((r) => (r && (r.url || r.name)) || '').filter(Boolean)
    : [];
  const earlierFiles = root === ROOT ? EARLIER_HOLDOUT_FILES : [
    path.join(root, 'docs', 'precision', 'holdout-a-2026-11-25-detail.json'),
    path.join(root, 'docs', 'precision', 'holdout-b-2026-11-25-detail.json'),
  ];
  const previousWeekRepos = [];
  for (const f of earlierFiles) {
    const doc = readJsonIfExists(f);
    if (doc && Array.isArray(doc.findings)) {
      for (const item of doc.findings) if (item && item.repo) previousWeekRepos.push(item.repo);
    }
  }
  return { seenTuningRepos, previousWeekRepos };
}

/** Validate a weekly holdout manifest through the ADR-034 weekly-holdout-job contract. */
function validateHoldoutManifest(list, options = {}) {
  const defaults = (options.seenTuningRepos && options.previousWeekRepos) ? null : loadContaminationSets(options.root || ROOT);
  return validateWeeklyHoldoutManifest(list, {
    seenTuningRepos: options.seenTuningRepos || defaults.seenTuningRepos,
    previousWeekRepos: options.previousWeekRepos || defaults.previousWeekRepos,
    minRepos: options.minRepos,
  });
}

/** Every reason the list is not usable; an empty array means it is. */
function validateList(list, options = {}) {
  const bad = [];
  if (!list || !Array.isArray(list.repos) || !list.repos.length) return ['repos must be a non-empty array'];
  const seen = new Set();
  for (const r of list.repos) {
    const at = `repos[${r && r.id}]`;
    if (!r || !ID_RE.test(String(r.id))) bad.push(`${at}: id must be owner_name`);
    else if (seen.has(r.id)) bad.push(`${at}: duplicate id`);
    else seen.add(r.id);
    if (!r || !URL_RE.test(String(r.url))) bad.push(`${at}: url must be https://github.com/owner/name`);
    else if (r.id !== r.url.replace('https://github.com/', '').replace('/', '_')) bad.push(`${at}: id does not match the url`);
    if (!r || !SHA_RE.test(String(r.sha))) bad.push(`${at}: sha must be a full 40-hex commit id`);
    if (!r || !LANGUAGES.includes(r.language)) bad.push(`${at}: language must be one of ${LANGUAGES.join(', ')}`);
  }
  const retired = new Set(list.retired || []);
  for (const id of seen) if (retired.has(id)) bad.push(`repos[${id}]: is in the retired pool, so it was already judged and may not be reused`);

  const strict = options.strict === true;
  const manifestRes = validateHoldoutManifest(list, {
    ...options,
    minRepos: strict ? (options.minRepos || DEFAULT_MIN_REPOS) : 1,
  });
  for (const v of manifestRes.violations || []) {
    if (v.code === 'STALE_WEEKLY_REPO' && retired.has(v.repo)) continue;
    if (!strict && LEGACY_OPTIONAL_CODES.has(v.code)) continue;
    if (!strict && v.code === 'INVALID_WEEK' && list.week === undefined) continue;
    if (!strict && ['UNPINNED_SHA', 'DUPLICATE_WEEKLY_REPO', 'INVALID_REPO_ID', 'MISSING_LANGUAGE', 'MALFORMED_REPO'].includes(v.code)) continue;
    bad.push(`${v.code}: ${v.message}`);
  }
  return bad;
}

/** Read and validate; throws with every reason so a bad list is NOT CHECKED, never a partial scan. */
function readList(file = LIST_PATH, options = {}) {
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  const bad = validateList(list, options);
  if (bad.length) throw new Error(`holdout list is not usable: ${bad.join('; ')}`);
  return list;
}

module.exports = { LIST_PATH, LANGUAGES, SHA_RE, loadContaminationSets, validateHoldoutManifest, validateList, readList };
