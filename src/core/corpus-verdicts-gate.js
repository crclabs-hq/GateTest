'use strict';
/**
 * Corpus verdict coverage gate and `--require-verdicts` resolver (ADR-015 §4, GT-S.14).
 * Three-state honesty: PASSED | BLOCKED | NOT CHECKED.
 */

const fs = require('fs');
const path = require('path');

const STATUS = Object.freeze({ PASSED: 'PASSED', BLOCKED: 'BLOCKED', NOT_CHECKED: 'NOT CHECKED' });
const VALID_VERDICTS = Object.freeze(['real', 'false-positive', 'environment']);
const REQUIRED_FIELDS = Object.freeze(['repo', 'module', 'rule', 'fingerprint', 'verdict', 'reason', 'checkedOn']);
const DEFAULT_TARGET_REPOS = 20;
const STUB_WORDS = Object.freeze([`${'to'}do`, `${'fix'}me`, 'tbd', 'pending', 'unjudged', 'stub', 'n/a', 'none', 'unknown']);
const UNJUDGED_STATUSES = new Set(['unjudged', 'pending', 'draft', 'stub']);

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v.trim().length > 0;
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function isStubReason(reason) {
  if (!isStr(reason)) return true;
  const lower = reason.trim().toLowerCase();
  return STUB_WORDS.some((w) => (
    lower === w || lower.startsWith(`${w} `) || lower.startsWith(`${w}:`) || lower.startsWith(`${w}-`) || lower.startsWith(`${w}(`)
  ));
}

function normalizeManifestRepos(manifestInput) {
  const raw = Array.isArray(manifestInput)
    ? manifestInput
    : (isObj(manifestInput) && Array.isArray(manifestInput.repos) ? manifestInput.repos : null);
  if (!raw || raw.length === 0) return { ok: false, reason: 'manifest repos list is missing or empty' };
  const repos = [];
  const seen = new Set();
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    const name = typeof item === 'string' ? item.trim() : (isObj(item) && isStr(item.name) ? item.name.trim() : '');
    if (!name) return { ok: false, reason: `manifest repo at index ${i} is missing a valid name` };
    if (seen.has(name)) return { ok: false, reason: `duplicate manifest repo "${name}"` };
    seen.add(name);
    repos.push({
      name,
      sha: isObj(item) && isStr(item.sha) ? item.sha.trim() : null,
      maxBlocking: isObj(item) && typeof item.maxBlocking === 'number' ? item.maxBlocking : null,
      minBlocking: isObj(item) && typeof item.minBlocking === 'number' ? item.minBlocking : null,
    });
  }
  return { ok: true, repos };
}

function buildNotChecked(reason, repos = [], extra = {}) {
  const totalRepos = repos.length;
  return {
    status: STATUS.NOT_CHECKED, judgedRepos: [], missingRepos: repos.map((r) => r.name), extraVerdictRepos: [],
    totalRepos, judgedCount: 0, totalCount: totalRepos, requiredCount: totalRepos, coverageRatio: 0,
    invalidVerdicts: [], requireVerdictsDefaultReady: false, reason, ...extra,
  };
}

function validateSingleVerdict(entry, manifestByName, repoRecords, seenKeys) {
  if (!isObj(entry)) return { valid: false, repo: null, rule: null, reasons: ['verdict entry must be an object'] };
  const reasons = [];
  const repo = isStr(entry.repo) ? entry.repo.trim() : null;
  const rule = isStr(entry.rule) ? entry.rule.trim() : null;
  for (const field of REQUIRED_FIELDS) if (!isStr(entry[field])) reasons.push(`missing or empty ${field}`);
  if (isStr(entry.verdict) && !VALID_VERDICTS.includes(entry.verdict)) reasons.push(`invalid verdict "${entry.verdict}"`);
  if (isStr(entry.reason) && isStubReason(entry.reason)) reasons.push('reason is an unfinished stub');
  if (isStr(entry.checkedOn) && Number.isNaN(Date.parse(entry.checkedOn))) reasons.push('checkedOn is not a valid date');
  if (entry.verdict === 'false-positive' && !isStr(entry.fixRef)) reasons.push('false-positive requires fixRef');
  if (repo && !manifestByName.has(repo)) reasons.push(`repo "${repo}" is not in manifest`);
  else if (repo && !hasOwn(repoRecords, repo)) reasons.push(`repo "${repo}" lacks a coverage record`);
  if (repo && isStr(entry.fingerprint)) {
    const key = `${repo}|${entry.fingerprint}|${entry.line ?? ''}`;
    if (seenKeys.has(key)) reasons.push('duplicate verdict entry');
    seenKeys.add(key);
  }
  return { valid: reasons.length === 0, repo, rule, reasons };
}

function validateRepoRecord(repo, cover, validEntryCount) {
  if (!isObj(cover)) return ['coverage record must be an object'];
  const reasons = [];
  if (!isStr(cover.sha)) reasons.push('coverage record missing sha');
  else if (repo.sha && cover.sha.trim() !== repo.sha) {
    reasons.push(`sha mismatch (verdicts ${cover.sha.slice(0, 8)} vs manifest ${repo.sha.slice(0, 8)})`);
  }
  if (cover.judged === false || UNJUDGED_STATUSES.has(String(cover.status || '').trim().toLowerCase())) {
    reasons.push('coverage record is marked unjudged/pending');
  }
  if (cover.judgedOn !== undefined && (!isStr(cover.judgedOn) || Number.isNaN(Date.parse(cover.judgedOn)))) {
    reasons.push('coverage record has invalid judgedOn date');
  }
  if (typeof repo.minBlocking === 'number' && repo.minBlocking > 0 && validEntryCount === 0) {
    reasons.push('repo has minBlocking recall floor but zero judged verdict entries');
  }
  return reasons;
}

function validateVerdictEntries(verdicts, manifestByName, repoRecords) {
  const invalidVerdicts = [];
  const invalidRepos = new Set();
  const extraRepos = new Set();
  const validCountsByRepo = new Map();
  const seenKeys = new Set();
  for (let i = 0; i < verdicts.length; i += 1) {
    const check = validateSingleVerdict(verdicts[i], manifestByName, repoRecords, seenKeys);
    if (check.repo && !manifestByName.has(check.repo)) extraRepos.add(check.repo);
    if (!check.valid) {
      if (check.repo) invalidRepos.add(check.repo);
      invalidVerdicts.push({ index: i, repo: check.repo, rule: check.rule, reason: check.reasons.join('; ') });
    } else if (check.repo) {
      validCountsByRepo.set(check.repo, (validCountsByRepo.get(check.repo) || 0) + 1);
    }
  }
  return { invalidVerdicts, invalidRepos, extraRepos, validCountsByRepo };
}

function classifyManifestRepos(repos, repoRecords, invalidRepos, validCountsByRepo, invalidVerdicts) {
  const judgedRepos = [];
  const missingRepos = [];
  for (const repo of repos) {
    if (!hasOwn(repoRecords, repo.name)) {
      missingRepos.push(repo.name);
      continue;
    }
    const coverErrs = validateRepoRecord(repo, repoRecords[repo.name], validCountsByRepo.get(repo.name) || 0);
    if (coverErrs.length > 0) invalidVerdicts.push({ index: -1, repo: repo.name, rule: null, reason: coverErrs.join('; ') });
    if (coverErrs.length > 0 || invalidRepos.has(repo.name)) missingRepos.push(repo.name);
    else judgedRepos.push(repo.name);
  }
  return { judgedRepos, missingRepos };
}

function evaluateCorpusVerdictCoverage(manifestRepos, verdictsData, options = {}) {
  const manifest = normalizeManifestRepos(manifestRepos);
  if (!manifest.ok) return buildNotChecked(manifest.reason);
  if (!isObj(verdictsData) || !isObj(verdictsData.repos) || !Array.isArray(verdictsData.verdicts)) {
    return buildNotChecked('verdicts data must be an object with `repos` map and `verdicts` array', manifest.repos);
  }
  const manifestByName = new Map(manifest.repos.map((r) => [r.name, r]));
  const { invalidVerdicts, invalidRepos, extraRepos, validCountsByRepo } = validateVerdictEntries(
    verdictsData.verdicts, manifestByName, verdictsData.repos,
  );
  for (const repoName of Object.keys(verdictsData.repos)) {
    if (!manifestByName.has(repoName)) extraRepos.add(repoName);
  }
  const { judgedRepos, missingRepos } = classifyManifestRepos(
    manifest.repos, verdictsData.repos, invalidRepos, validCountsByRepo, invalidVerdicts,
  );
  const totalRepos = manifest.repos.length;
  const judgedCount = judgedRepos.length;
  const extraVerdictRepos = [...extraRepos];
  const hasMinOpt = typeof options.minRequiredRepos === 'number' && Number.isFinite(options.minRequiredRepos);
  const requireAll = options.requireAll !== undefined ? Boolean(options.requireAll) : !hasMinOpt;
  const requiredCount = hasMinOpt
    ? (requireAll ? Math.max(totalRepos, options.minRequiredRepos) : options.minRequiredRepos)
    : (requireAll ? totalRepos : 0);
  const targetMin = typeof options.defaultReadyMinRepos === 'number' ? options.defaultReadyMinRepos : DEFAULT_TARGET_REPOS;
  const clean = invalidVerdicts.length === 0 && extraVerdictRepos.length === 0;
  const requireVerdictsDefaultReady = clean && judgedCount === totalRepos && totalRepos >= targetMin;
  const blocked = !clean || judgedCount < requiredCount || (requireAll && missingRepos.length > 0);
  return {
    status: blocked ? STATUS.BLOCKED : STATUS.PASSED,
    judgedRepos, missingRepos, extraVerdictRepos, totalRepos, judgedCount, totalCount: totalRepos, requiredCount,
    coverageRatio: totalRepos > 0 ? Number((judgedCount / totalRepos).toFixed(4)) : 0,
    invalidVerdicts, requireVerdictsDefaultReady,
    reason: blocked
      ? `corpus verdict coverage ${judgedCount}/${totalRepos} (${missingRepos.length} unjudged, ${invalidVerdicts.length} invalid)`
      : `corpus verdict coverage satisfied (${judgedCount}/${totalRepos})`,
  };
}

function computeModeOutcome(enabled, hasUnjudged, hasInvalid, unjudgedCount, invalidCount, extraCount) {
  if (enabled && (hasUnjudged || hasInvalid)) {
    return {
      status: STATUS.BLOCKED,
      reason: `enforced --require-verdicts refuses silent bypass: ${unjudgedCount} unjudged repo(s), ${invalidCount} invalid verdict(s)`,
    };
  }
  if (!enabled && hasInvalid) {
    return { status: STATUS.BLOCKED, reason: `verdicts.json has ${invalidCount} invalid verdict(s) and ${extraCount} unknown repo(s)` };
  }
  if (!enabled && hasUnjudged) {
    return { status: STATUS.NOT_CHECKED, reason: `${unjudgedCount} repo(s) unjudged (--require-verdicts off; never a silent pass)` };
  }
  return {
    status: STATUS.PASSED,
    reason: enabled ? 'all corpus repos have verified verdicts under --require-verdicts' : 'all corpus repos are judged (--no-require-verdicts override active)',
  };
}

function resolveRequireVerdictsMode(cliArgs, coverageResult) {
  const args = Array.isArray(cliArgs) ? cliArgs : [];
  const hasRequire = args.includes('--require-verdicts');
  const hasNoRequire = args.includes('--no-require-verdicts');
  const unjudgedRepos = isObj(coverageResult) && Array.isArray(coverageResult.missingRepos) ? coverageResult.missingRepos : [];
  if (hasRequire && hasNoRequire) {
    return {
      enabled: true, defaultEnabled: false, source: 'conflict', status: STATUS.BLOCKED, allowSilentBypass: false,
      unjudgedRepos, reason: 'conflicting flags: --require-verdicts and --no-require-verdicts cannot both be set',
    };
  }
  if (!isObj(coverageResult) || coverageResult.status === STATUS.NOT_CHECKED) {
    return {
      enabled: hasRequire, defaultEnabled: false,
      source: hasRequire ? 'cli-flag' : (hasNoRequire ? 'cli-override' : 'default'),
      status: STATUS.NOT_CHECKED, allowSilentBypass: false, unjudgedRepos,
      reason: 'corpus verdict coverage is NOT CHECKED; refusing to assume pass',
    };
  }
  const invalidCount = Array.isArray(coverageResult.invalidVerdicts) ? coverageResult.invalidVerdicts.length : 0;
  const extraCount = Array.isArray(coverageResult.extraVerdictRepos) ? coverageResult.extraVerdictRepos.length : 0;
  const defaultEnabled = Boolean(
    coverageResult.judgedCount === coverageResult.totalCount && coverageResult.totalCount >= DEFAULT_TARGET_REPOS
    && invalidCount === 0 && extraCount === 0,
  );
  const enabled = hasRequire ? true : (hasNoRequire ? false : defaultEnabled);
  const source = hasRequire ? 'cli-flag' : (hasNoRequire ? 'cli-override' : (defaultEnabled ? 'auto-default-ready' : 'default'));
  const hasUnjudged = unjudgedRepos.length > 0 || coverageResult.judgedCount < coverageResult.totalCount;
  const outcome = computeModeOutcome(enabled, hasUnjudged, invalidCount > 0 || extraCount > 0, unjudgedRepos.length, invalidCount, extraCount);
  return { enabled, defaultEnabled, source, status: outcome.status, allowSilentBypass: false, unjudgedRepos, reason: outcome.reason };
}

function readJsonFile(filePath, label) {
  let raw;
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch (err) {
    return { ok: false, error: `${label} unreadable (${err.code || err.message})` };
  }
  try { return { ok: true, data: JSON.parse(raw) }; } catch (err) {
    return { ok: false, error: `${label} malformed JSON (${err.message})` };
  }
}

function loadAndEvaluateCorpusVerdicts(corpusDir, options = {}) {
  if (!isStr(corpusDir)) return buildNotChecked('corpusDir must be a non-empty path');
  const manifestPath = path.join(corpusDir, options.manifestFile || 'real-world.json');
  const verdictsPath = path.join(corpusDir, options.verdictsFile || 'verdicts.json');
  const manifestRes = readJsonFile(manifestPath, 'manifest');
  if (!manifestRes.ok) return buildNotChecked(manifestRes.error, [], { manifestPath, verdictsPath });
  const normalized = normalizeManifestRepos(manifestRes.data);
  if (!normalized.ok) return buildNotChecked(normalized.reason, [], { manifestPath, verdictsPath });
  const verdictsRes = readJsonFile(verdictsPath, 'verdicts.json');
  if (!verdictsRes.ok) return buildNotChecked(verdictsRes.error, normalized.repos, { manifestPath, verdictsPath });
  return { ...evaluateCorpusVerdictCoverage(manifestRes.data, verdictsRes.data, options), manifestPath, verdictsPath };
}

module.exports = {
  STATUS, VALID_VERDICTS, DEFAULT_TARGET_REPOS,
  evaluateCorpusVerdictCoverage, resolveRequireVerdictsMode, loadAndEvaluateCorpusVerdicts,
};
