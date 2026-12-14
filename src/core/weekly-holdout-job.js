'use strict';
/**
 * ADR-034 weekly unseen-holdout job contract: manifest verification,
 * deterministic seeded stratified sampling for independent judging, and
 * read-only repository holdout state auditing with three-state honesty.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ISO_WEEK_RE = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/;
const HEX40_RE = /^[0-9a-f]{40}$/;
const REPO_URL_RE = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+[/_][A-Za-z0-9_.-]+$/;

const DEFAULT_MIN_REPOS = 5;
const DEFAULT_MAX_PER_RULE = 5;
const DEFAULT_MAX_PER_REPO = 5;
const DEFAULT_MAX_TOTAL = 50;

const HOLDOUT_MANIFEST_REL = 'reliability-corpus/holdout/list.json';
const TUNING_CORPUS_REL = 'reliability-corpus/real-world.json';
const EARLIER_HOLDOUT_RELS = ['docs/precision/holdout-a-2026-11-25-detail.json', 'docs/precision/holdout-b-2026-11-25-detail.json'];

function normalizeRepoKey(value) {
  const raw = typeof value === 'string' ? value : value && typeof value === 'object' ? (value.url || value.slug || value.id || value.repo || '') : '';
  const trimmed = String(raw).trim().toLowerCase();
  return trimmed ? trimmed.replace(/^https?:\/\/[^/]+\//, '').replace(/\.git$/, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') : '';
}

function toKeySet(items) {
  const set = new Set();
  if (!items || typeof items[Symbol.iterator] !== 'function') return set;
  for (const item of items) {
    const key = normalizeRepoKey(item);
    if (key) set.add(key);
  }
  return set;
}

function validateRepoEntry(repo, index, ctx) {
  const label = `repos[${index}]`;
  const push = (code, tag, message) => ctx.violations.push({ code, repo: tag, message });
  if (!repo || typeof repo !== 'object' || Array.isArray(repo)) {
    push('MALFORMED_REPO', label, `${label}: entry must be an object`);
    return;
  }
  const hasUrl = repo.url !== undefined && repo.url !== null;
  const slugRaw = repo.slug !== undefined ? repo.slug : repo.id;
  const urlOk = typeof repo.url === 'string' && REPO_URL_RE.test(repo.url.trim());
  const slugOk = typeof slugRaw === 'string' && REPO_SLUG_RE.test(slugRaw.trim());
  const key = normalizeRepoKey(hasUrl ? repo.url : slugRaw);
  const tag = key || label;
  if ((hasUrl && !urlOk) || (!hasUrl && !slugOk) || !key) push('INVALID_REPO_ID', tag, `${tag}: canonical https URL or owner/repo slug required`);
  else if (ctx.seenInManifest.has(key)) push('DUPLICATE_WEEKLY_REPO', tag, `${tag}: duplicate repository in weekly manifest`);
  else ctx.seenInManifest.add(key);
  const sha = typeof repo.sha === 'string' ? repo.sha.trim() : typeof repo.commit === 'string' ? repo.commit.trim() : '';
  if (!HEX40_RE.test(sha)) push('UNPINNED_SHA', tag, `${tag}: commit SHA must be a full 40-char lowercase hex digest`);
  const prov = repo.license || repo.provenance || repo.why;
  if (typeof prov !== 'string' || !prov.trim()) push('MISSING_PROVENANCE', tag, `${tag}: license or provenance is required`);
  if (typeof repo.language !== 'string' || !repo.language.trim()) push('MISSING_LANGUAGE', tag, `${tag}: language tag is required`);
  if (key && ctx.tuningSet.has(key)) push('TUNING_CONTAMINATION', tag, `${tag}: overlaps tuning set and cannot enter unseen holdout`);
  if (key && ctx.previousSet.has(key)) push('STALE_WEEKLY_REPO', tag, `${tag}: repeated from a previous week or retired holdout pool`);
}

function validateWeeklyHoldoutManifest(manifest, options = {}) {
  const { seenTuningRepos = [], previousWeekRepos = [], minRepos = DEFAULT_MIN_REPOS } = options || {};
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || !Array.isArray(manifest.repos)) {
    return {
      status: 'NOT CHECKED', valid: false, reason: 'missing or malformed weekly holdout manifest',
      week: null, seed: null, repoCount: 0, distinctRepos: 0,
      violations: [{ code: 'MALFORMED_MANIFEST', message: 'manifest must be an object with a repos array' }],
    };
  }
  const violations = [];
  const week = typeof manifest.week === 'string' ? manifest.week.trim() : '';
  const seed = typeof manifest.seed === 'string' ? manifest.seed.trim() : '';
  if (!ISO_WEEK_RE.test(week)) violations.push({ code: 'INVALID_WEEK', message: 'week must be an ISO week identifier (YYYY-Www)' });
  if (!seed) violations.push({ code: 'MISSING_SEED', message: 'non-empty deterministic sampling seed is required' });
  const minCount = Number.isInteger(minRepos) && minRepos > 0 ? minRepos : DEFAULT_MIN_REPOS;
  if (manifest.repos.length < minCount) {
    violations.push({ code: 'INSUFFICIENT_REPOS', message: `manifest lists ${manifest.repos.length} repos; minimum is ${minCount}` });
  }
  const retired = Array.isArray(manifest.retired) ? manifest.retired : [];
  const ctx = {
    violations,
    seenInManifest: new Set(),
    tuningSet: toKeySet(seenTuningRepos),
    previousSet: toKeySet([...toKeySet(previousWeekRepos), ...retired]),
  };
  manifest.repos.forEach((repo, i) => validateRepoEntry(repo, i, ctx));
  const status = violations.length === 0 ? 'PASSED' : 'BLOCKED';
  return {
    status, valid: status === 'PASSED', week: week || null, seed: seed || null,
    repoCount: manifest.repos.length, distinctRepos: ctx.seenInManifest.size, violations,
  };
}

function hashDigest(seed, parts) {
  return crypto.createHash('sha256').update(`${seed}\u0000${parts.join('\u0000')}`).digest('hex');
}

function normalizeFinding(finding, seed) {
  if (!finding || typeof finding !== 'object') return null;
  const rule = String(finding.ruleId || finding.rule || '').trim();
  const file = String(finding.file || finding.path || '').trim();
  const commit = String(finding.commit || finding.sha || '').trim();
  const repo = String(finding.repo || finding.repository || '').trim();
  const line = Number.isInteger(finding.line) ? finding.line : null;
  if (!rule || !file) return null;
  const canonicalId = `${rule}\u0000${repo}\u0000${commit}\u0000${file}\u0000${line === null ? '' : line}`;
  const item = { rule, repo, commit, file, line };
  if (typeof finding.severity === 'string' && finding.severity.trim()) item.severity = finding.severity.trim();
  if (typeof finding.message === 'string' && finding.message.trim()) item.message = finding.message.trim();
  return { item, canonicalId, rank: hashDigest(seed, [canonicalId]) };
}

function roundRobinPick(lists, limit) {
  const picked = [];
  for (let idx = 0; picked.length < limit; idx += 1) {
    let added = false;
    for (const list of lists) {
      if (idx < list.length && picked.length < limit) { picked.push(list[idx]); added = true; }
    }
    if (!added) break;
  }
  return picked;
}

function selectRulePool(entries, maxPerRule, maxPerRepoPerRule = DEFAULT_MAX_PER_REPO) {
  const byRepo = new Map();
  for (const entry of entries) {
    const repoKey = normalizeRepoKey(entry.item.repo) || '__unknown__';
    if (!byRepo.has(repoKey)) byRepo.set(repoKey, []);
    byRepo.get(repoKey).push(entry.item);
  }
  const buckets = [...byRepo.values()].map((list) => list.slice(0, maxPerRepoPerRule));
  return roundRobinPick(buckets, maxPerRule);
}

function sampleHoldoutFindings(input) {
  const {
    findings, seed, maxPerRule = DEFAULT_MAX_PER_RULE,
    maxPerRepoPerRule = DEFAULT_MAX_PER_REPO, maxTotal = DEFAULT_MAX_TOTAL, unparsedFiles = 0,
  } = input || {};
  const validLimits = Number.isInteger(maxPerRule) && maxPerRule > 0
    && Number.isInteger(maxPerRepoPerRule) && maxPerRepoPerRule > 0
    && Number.isInteger(maxTotal) && maxTotal > 0;
  const validUnparsed = Number.isInteger(unparsedFiles) && unparsedFiles >= 0;
  if (!Array.isArray(findings) || typeof seed !== 'string' || !seed.trim() || !validLimits || !validUnparsed) {
    return {
      status: 'NOT CHECKED', completeCoverage: false,
      reason: 'findings array, non-empty seed, positive caps, and non-negative unparsedFiles are required',
      seed: typeof seed === 'string' ? seed.trim() || null : null,
      maxPerRepoPerRule: Number.isInteger(maxPerRepoPerRule) && maxPerRepoPerRule > 0 ? maxPerRepoPerRule : null,
      unparsedFiles: validUnparsed ? unparsedFiles : null,
      totalFindings: Array.isArray(findings) ? findings.length : 0, sampled: [], byRule: {},
    };
  }
  const cleanSeed = seed.trim();
  const deduped = new Map();
  for (const raw of findings) {
    const norm = normalizeFinding(raw, cleanSeed);
    if (norm && !deduped.has(norm.canonicalId)) deduped.set(norm.canonicalId, norm);
  }
  const sorted = [...deduped.values()].sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : a.canonicalId.localeCompare(b.canonicalId)));
  const grouped = new Map();
  for (const entry of sorted) {
    if (!grouped.has(entry.item.rule)) grouped.set(entry.item.rule, []);
    grouped.get(entry.item.rule).push(entry);
  }
  const rules = [...grouped.keys()].sort((a, b) => hashDigest(cleanSeed, ['rule', a]).localeCompare(hashDigest(cleanSeed, ['rule', b])) || a.localeCompare(b));
  const sampled = roundRobinPick(rules.map((rule) => selectRulePool(grouped.get(rule), maxPerRule, maxPerRepoPerRule)), maxTotal);
  const byRule = {};
  for (const item of sampled) byRule[item.rule] = (byRule[item.rule] || 0) + 1;
  const completeCoverage = unparsedFiles === 0;
  return {
    status: completeCoverage ? 'PASSED' : 'NOT CHECKED',
    completeCoverage,
    reason: completeCoverage ? null : `incomplete coverage: ${unparsedFiles} unparsed file(s) prevent PASSED status`,
    seed: cleanSeed, maxPerRepoPerRule, unparsedFiles, totalFindings: deduped.size, sampled, byRule,
  };
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, data: null, error: null };
  try {
    return { exists: true, data: JSON.parse(fs.readFileSync(filePath, 'utf8')), error: null };
  } catch (err) {
    return { exists: true, data: null, error: err && err.message ? err.message : String(err) };
  }
}

function collectRepoLists(root) {
  const tuningRes = readJsonSafe(path.join(root, TUNING_CORPUS_REL));
  const seenTuningRepos = tuningRes.data && Array.isArray(tuningRes.data.repos)
    ? tuningRes.data.repos.map((r) => (r && (r.url || r.name)) || '').filter(Boolean) : [];
  const previousRaw = [];
  for (const rel of EARLIER_HOLDOUT_RELS) {
    const prevRes = readJsonSafe(path.join(root, rel));
    if (prevRes.data && Array.isArray(prevRes.data.findings)) {
      for (const f of prevRes.data.findings) if (f && f.repo) previousRaw.push(f.repo);
    }
  }
  return { seenTuningRepos, previousWeekRepos: [...toKeySet(previousRaw)] };
}

function auditRepoHoldoutState(repoRoot) {
  const root = path.resolve(String(repoRoot || '.'));
  const manifestRes = readJsonSafe(path.join(root, HOLDOUT_MANIFEST_REL));
  const { seenTuningRepos, previousWeekRepos } = collectRepoLists(root);
  if (!manifestRes.exists || manifestRes.error) {
    const code = manifestRes.exists ? 'MALFORMED_MANIFEST' : 'MANIFEST_ABSENT';
    const reason = manifestRes.exists ? `malformed weekly holdout manifest: ${manifestRes.error}` : 'weekly holdout manifest not found';
    return {
      status: 'NOT CHECKED', valid: false, manifestPath: HOLDOUT_MANIFEST_REL, reason,
      repoCount: 0, seenTuningRepoCount: seenTuningRepos.length, previousWeekRepoCount: previousWeekRepos.length,
      violations: [{ code, message: reason }],
    };
  }
  const validation = validateWeeklyHoldoutManifest(manifestRes.data, { seenTuningRepos, previousWeekRepos });
  const hasCode = (code) => validation.violations.some((v) => v.code === code);
  return {
    status: validation.status, valid: validation.valid, manifestPath: HOLDOUT_MANIFEST_REL,
    week: validation.week, seed: validation.seed, repoCount: validation.repoCount, distinctRepos: validation.distinctRepos,
    seenTuningRepoCount: seenTuningRepos.length, previousWeekRepoCount: previousWeekRepos.length,
    checks: {
      validWeek: !hasCode('INVALID_WEEK'), hasSeed: !hasCode('MISSING_SEED'),
      allPinnedSha: !hasCode('UNPINNED_SHA'), zeroTuningContamination: !hasCode('TUNING_CONTAMINATION'),
      freshVsPreviousWeeks: !hasCode('STALE_WEEKLY_REPO'),
    },
    violations: validation.violations,
  };
}

module.exports = {
  DEFAULT_MIN_REPOS, DEFAULT_MAX_PER_RULE, DEFAULT_MAX_PER_REPO, DEFAULT_MAX_TOTAL, HOLDOUT_MANIFEST_REL,
  normalizeRepoKey, validateWeeklyHoldoutManifest, sampleHoldoutFindings, auditRepoHoldoutState,
};
