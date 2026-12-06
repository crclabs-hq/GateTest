'use strict';
/**
 * ADR-034 Launch Precision — benchmark answer-key and weekly unseen holdout gate.
 * Enforces tuning/holdout corpus separation, dual answer-key + holdout blocking
 * eligibility with mandatory control pairs, and weekly holdout cohort freshness.
 */

const { computeStanding } = require('./rule-standing');

const SHA40_RE = /^[0-9a-f]{40}$/;
const SLUG_RE = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
const URL_PREFIX_RE = /^(?:https?:\/\/[^/]+\/|ssh:\/\/[^/]+\/|git@[^:]+:)/i;
const DAY_MS = 86400000;
const SYNTHETIC_ORIGINS = new Set(['synthetic', 'builder-authored', 'generated', 'fixture']);

const isPinnedSha = (sha) => typeof sha === 'string' && SHA40_RE.test(sha);
const isFiniteIn = (n, lo, hi) => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;

function normalizeRepoSlug(input) {
  const raw = typeof input === 'string'
    ? input
    : (input && typeof input === 'object' ? (input.slug || input.repo || input.url || input.id || '') : '');
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(URL_PREFIX_RE, '').replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
  if (!SLUG_RE.test(cleaned)) return null;
  const [owner, name] = cleaned.split('/');
  return owner === '.' || owner === '..' || name === '.' || name === '..' ? null : cleaned;
}

function extractRepoEntry(raw) {
  if (typeof raw === 'string') {
    const slug = normalizeRepoSlug(raw);
    return { slug, sha: null, origin: null, synthetic: false, id: raw.trim().toLowerCase(), label: slug || raw.trim() || 'unknown' };
  }
  if (!raw || typeof raw !== 'object') return { slug: null, sha: null, origin: null, synthetic: false, id: null, label: 'unknown' };
  const slug = normalizeRepoSlug(raw.slug || raw.repo || raw.url || raw.id);
  const sha = raw.sha ?? raw.commit ?? raw.commitSha ?? null;
  const origin = typeof raw.origin === 'string' ? raw.origin.trim().toLowerCase() : null;
  const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : null;
  return { slug, sha, origin, synthetic: raw.synthetic === true, id, label: slug || String(raw.id || raw.name || raw.url || raw.slug || 'unknown') };
}

function parseTimestampMs(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? ms : null;
}

function verifyHoldoutSeparation({ tuningRepos, holdoutRepos, holdoutWeekId } = {}) {
  const weekId = typeof holdoutWeekId === 'string' && holdoutWeekId.trim() ? holdoutWeekId.trim() : null;
  const base = { holdoutWeekId: weekId, tuningCount: Array.isArray(tuningRepos) ? tuningRepos.length : 0, holdoutCount: Array.isArray(holdoutRepos) ? holdoutRepos.length : 0 };
  if (!Array.isArray(tuningRepos) || !tuningRepos.length || !Array.isArray(holdoutRepos) || !holdoutRepos.length) {
    return { status: 'NOT CHECKED', ...base, leakedRepos: [], unpinnedRepos: [], invalidRepos: [], reasons: ['tuningRepos and holdoutRepos must both be non-empty arrays'] };
  }
  const tuningSlugs = new Set(), tuningShas = new Map(), leakedRepos = [], unpinnedRepos = [], invalidRepos = [];
  for (const raw of tuningRepos) {
    const e = extractRepoEntry(raw);
    if (!e.slug) invalidRepos.push({ cohort: 'tuning', repo: e.label }); else tuningSlugs.add(e.slug);
    if (!isPinnedSha(e.sha)) unpinnedRepos.push({ cohort: 'tuning', repo: e.label, sha: e.sha });
    else if (!tuningShas.has(e.sha)) tuningShas.set(e.sha, e.slug || e.label);
  }
  for (const raw of holdoutRepos) {
    const e = extractRepoEntry(raw);
    if (!e.slug) invalidRepos.push({ cohort: 'holdout', repo: e.label });
    if (!isPinnedSha(e.sha)) unpinnedRepos.push({ cohort: 'holdout', repo: e.label, sha: e.sha });
    const slugHit = Boolean(e.slug && tuningSlugs.has(e.slug));
    const shaHit = Boolean(isPinnedSha(e.sha) && tuningShas.has(e.sha));
    if (slugHit || shaHit) {
      leakedRepos.push({ repo: e.slug || e.label, sha: e.sha, matchedBy: slugHit && shaHit ? 'slug+sha' : (slugHit ? 'slug' : 'sha'), tuningRepo: shaHit ? tuningShas.get(e.sha) : e.slug });
    }
  }
  const reasons = [];
  if (leakedRepos.length) reasons.push(`holdout leakage detected (${leakedRepos.length} overlapping repo(s))`);
  if (unpinnedRepos.length) reasons.push(`unpinned commit SHA detected (${unpinnedRepos.length} repo(s))`);
  if (invalidRepos.length) reasons.push(`invalid owner/repo slug (${invalidRepos.length} repo(s))`);
  return { status: reasons.length ? 'BLOCKED' : 'PASSED', ...base, leakedRepos, unpinnedRepos, invalidRepos, reasons };
}

function mergeHoldoutRule(byRule, ruleId, stats) {
  if (!ruleId || !stats || typeof stats !== 'object') return false;
  const unparsed = stats.unparsedFiles === undefined ? 0 : stats.unparsedFiles;
  if (!isFiniteIn(unparsed, 0, Number.MAX_SAFE_INTEGER)) return false;
  const prev = byRule.get(ruleId) || { fp: 0, total: 0, unparsedFiles: 0, directRate: null, hasCounts: false };
  prev.unparsedFiles += unparsed;
  const rate = stats.holdoutFpRate !== undefined ? stats.holdoutFpRate : stats.fpRate;
  if (rate !== undefined) {
    if (!isFiniteIn(rate, 0, 1)) return false;
    prev.directRate = prev.directRate === null ? rate : Math.max(prev.directRate, rate);
  }
  if (typeof stats.fp === 'number') {
    const total = typeof stats.total === 'number' ? stats.total : (typeof stats.tp === 'number' ? stats.tp + stats.fp : null);
    if (!isFiniteIn(stats.fp, 0, Number.MAX_SAFE_INTEGER) || total === null || !isFiniteIn(total, stats.fp, Number.MAX_SAFE_INTEGER)) return false;
    prev.fp += stats.fp;
    prev.total += total;
    prev.hasCounts = true;
  }
  byRule.set(ruleId, prev);
  return true;
}

function indexHoldoutResults(holdoutResults) {
  const byRule = new Map();
  let globalUnparsedFiles = 0;
  const addGlobal = (n) => {
    if (n === undefined) return true;
    if (!isFiniteIn(n, 0, Number.MAX_SAFE_INTEGER)) return false;
    globalUnparsedFiles += n;
    return true;
  };
  const mergeMap = (obj) => Object.entries(obj).every(([k, v]) => mergeHoldoutRule(byRule, k, v));
  if (Array.isArray(holdoutResults)) {
    for (const item of holdoutResults) {
      if (!item || typeof item !== 'object') return { valid: false };
      const id = typeof item.ruleId === 'string' ? item.ruleId.trim() : (typeof item.rule === 'string' ? item.rule.trim() : '');
      if (id) { if (!mergeHoldoutRule(byRule, id, item)) return { valid: false }; }
      else if (!addGlobal(item.unparsedFiles) || (item.rules && typeof item.rules === 'object' && !mergeMap(item.rules))) return { valid: false };
    }
    return { valid: true, globalUnparsedFiles, byRule };
  }
  if (!holdoutResults || typeof holdoutResults !== 'object' || !addGlobal(holdoutResults.unparsedFiles)) return { valid: false };
  if (Array.isArray(holdoutResults.repos) && holdoutResults.repos.some((r) => !r || typeof r !== 'object' || !addGlobal(r.unparsedFiles))) return { valid: false };
  const mapSrc = holdoutResults.byRule && typeof holdoutResults.byRule === 'object'
    ? holdoutResults.byRule
    : (!('unparsedFiles' in holdoutResults) && !('repos' in holdoutResults) ? holdoutResults : null);
  return mapSrc && !mergeMap(mapSrc) ? { valid: false } : { valid: true, globalUnparsedFiles, byRule };
}

function resolveAnswerKeyLower95(entry, ruleId) {
  if (typeof entry.answerKeyLower95 === 'number') return isFiniteIn(entry.answerKeyLower95, 0, 1) ? entry.answerKeyLower95 : null;
  if (Number.isInteger(entry.tp) && Number.isInteger(entry.fp) && entry.tp >= 0 && entry.fp >= 0 && entry.tp + entry.fp > 0) {
    return computeStanding({ rule: ruleId, tp: entry.tp, fp: entry.fp, controlPairs: 1 }).lowerBound;
  }
  return null;
}

function resolveHoldoutFpRate(ruleStats, entry) {
  if (ruleStats) {
    if (ruleStats.directRate !== null) return ruleStats.directRate;
    if (ruleStats.hasCounts) return ruleStats.total === 0 ? 0 : ruleStats.fp / ruleStats.total;
  }
  return isFiniteIn(entry.holdoutFpRate, 0, 1) ? entry.holdoutFpRate : null;
}

function evaluateSingleRule(entry, holdout, minLowerBound, maxHoldoutFpRate, out) {
  const ruleId = entry && typeof entry.ruleId === 'string' && entry.ruleId.trim() ? entry.ruleId.trim() : null;
  if (!ruleId) { out.notCheckedRules.push({ ruleId: 'unknown', reason: 'missing ruleId' }); return; }
  if (!(entry.hasPositiveControl === true && entry.hasQuietControl === true)) {
    out.notCheckedRules.push({ ruleId, reason: 'missing required positive and quiet control pair' });
    return;
  }
  const lower95 = resolveAnswerKeyLower95(entry, ruleId);
  if (lower95 === null) { out.notCheckedRules.push({ ruleId, reason: 'missing valid answerKeyLower95 metric' }); return; }
  const h = holdout.byRule.get(ruleId) || null;
  const fpRate = resolveHoldoutFpRate(h, entry);
  const localUnparsed = h ? h.unparsedFiles : (isFiniteIn(entry.unparsedFiles, 0, Number.MAX_SAFE_INTEGER) ? entry.unparsedFiles : 0);
  const unparsedFiles = localUnparsed + holdout.globalUnparsedFiles;
  if (fpRate === null) {
    if (unparsedFiles > 0) out.holdoutViolations.push({ ruleId, kind: 'unparsed-files', unparsedFiles });
    out.notCheckedRules.push({ ruleId, reason: 'missing holdout evaluation results' });
    return;
  }
  const reasons = [];
  if (lower95 < minLowerBound) reasons.push(`answerKeyLower95 (${lower95}) below minLowerBound (${minLowerBound})`);
  if (fpRate > maxHoldoutFpRate) {
    reasons.push(`holdoutFpRate (${fpRate}) exceeds maxHoldoutFpRate (${maxHoldoutFpRate})`);
    out.holdoutViolations.push({ ruleId, kind: 'fp-rate', holdoutFpRate: fpRate, maxHoldoutFpRate });
  }
  if (unparsedFiles > 0) {
    reasons.push(`unparsedFiles (${unparsedFiles}) present on holdout repos`);
    out.holdoutViolations.push({ ruleId, kind: 'unparsed-files', unparsedFiles });
  }
  if (reasons.length) out.advisoryOnly.push({ ruleId, answerKeyLower95: lower95, holdoutFpRate: fpRate, unparsedFiles, reasons });
  else out.eligibleForBlocking.push({ ruleId, answerKeyLower95: lower95, holdoutFpRate: fpRate, unparsedFiles: 0 });
}

function evaluateLaunchPrecisionGate({ ruleResults, holdoutResults, minLowerBound = 0.95, maxHoldoutFpRate = 0.01 } = {}) {
  const out = { status: 'NOT CHECKED', eligibleForBlocking: [], advisoryOnly: [], notCheckedRules: [], holdoutViolations: [] };
  const validBounds = isFiniteIn(minLowerBound, Number.EPSILON, 1) && isFiniteIn(maxHoldoutFpRate, 0, 1);
  if (!validBounds || !Array.isArray(ruleResults) || !ruleResults.length) return out;
  if (holdoutResults == null || (Array.isArray(holdoutResults) && !holdoutResults.length)) return out;
  const holdout = indexHoldoutResults(holdoutResults);
  if (!holdout.valid) return out;
  for (const entry of ruleResults) evaluateSingleRule(entry, holdout, minLowerBound, maxHoldoutFpRate, out);
  if (holdout.globalUnparsedFiles > 0 && !out.holdoutViolations.some((v) => v.kind === 'unparsed-files')) {
    out.holdoutViolations.push({ ruleId: '*', kind: 'unparsed-files', unparsedFiles: holdout.globalUnparsedFiles });
  }
  if (out.holdoutViolations.length) out.status = 'BLOCKED';
  else if (out.notCheckedRules.length) out.status = 'NOT CHECKED';
  else if (out.advisoryOnly.length) out.status = 'BLOCKED';
  else if (out.eligibleForBlocking.length) out.status = 'PASSED';
  return out;
}

function checkWeeklyHoldoutFreshness(holdoutManifest, { now = new Date(), maxAgeDays = 7, minRepos = 5 } = {}) {
  const nowMs = parseTimestampMs(now);
  const notChecked = (reason) => ({
    status: 'NOT CHECKED', holdoutWeekId: null, ageDays: null, maxAgeDays, minRepos,
    repoCount: 0, pinnedRealCount: 0, syntheticRepos: [], unpinnedRepos: [], retiredOverlap: [], reasons: [reason],
  });
  if (nowMs === null || !isFiniteIn(maxAgeDays, Number.EPSILON, 3650) || !Number.isInteger(minRepos) || minRepos < 1) {
    return notChecked('invalid freshness verification options');
  }
  if (!holdoutManifest || typeof holdoutManifest !== 'object' || Array.isArray(holdoutManifest) || !Array.isArray(holdoutManifest.repos)) {
    return notChecked('missing or corrupt holdout manifest');
  }
  const manifestMs = parseTimestampMs(holdoutManifest.pinnedOn || holdoutManifest.generatedAt || holdoutManifest.createdAt || holdoutManifest.updatedAt);
  if (manifestMs === null) return notChecked('holdout manifest missing valid timestamp');
  if (manifestMs - nowMs > DAY_MS) return notChecked('holdout manifest timestamp is in the future');
  const weekId = typeof holdoutManifest.week === 'string' ? holdoutManifest.week.trim()
    : (typeof holdoutManifest.holdoutWeekId === 'string' ? holdoutManifest.holdoutWeekId.trim() : null);
  const ageDays = Math.max(0, (nowMs - manifestMs) / DAY_MS);
  const retiredSet = new Set((Array.isArray(holdoutManifest.retired) ? holdoutManifest.retired : [])
    .flatMap((r) => [typeof r === 'string' ? r.trim().toLowerCase() : null, normalizeRepoSlug(r)].filter(Boolean)));
  const syntheticRepos = [], unpinnedRepos = [], retiredOverlap = [], uniquePinnedReal = new Set();
  for (const raw of holdoutManifest.repos) {
    const e = extractRepoEntry(raw);
    const isSynthetic = e.synthetic || (e.origin !== null && SYNTHETIC_ORIGINS.has(e.origin));
    if (isSynthetic) syntheticRepos.push(e.label);
    if (!e.slug || !isPinnedSha(e.sha)) unpinnedRepos.push({ repo: e.label, sha: e.sha });
    else if (!isSynthetic) uniquePinnedReal.add(e.slug);
    if ((e.id && retiredSet.has(e.id)) || (e.slug && retiredSet.has(e.slug))) retiredOverlap.push(e.label);
  }
  const reasons = [];
  if (ageDays > maxAgeDays) reasons.push(`holdout cohort is stale (${ageDays.toFixed(2)}d > ${maxAgeDays}d)`);
  if (syntheticRepos.length) reasons.push(`builder-authored synthetic repo(s) forbidden (${syntheticRepos.length})`);
  if (unpinnedRepos.length) reasons.push(`unpinned or invalid holdout repo(s) (${unpinnedRepos.length})`);
  if (retiredOverlap.length) reasons.push(`retired holdout repo(s) reused (${retiredOverlap.length})`);
  if (uniquePinnedReal.size < minRepos) reasons.push(`insufficient pinned real repos (${uniquePinnedReal.size} < ${minRepos})`);
  return {
    status: reasons.length ? 'BLOCKED' : 'PASSED', holdoutWeekId: weekId || null, ageDays: Number(ageDays.toFixed(2)),
    maxAgeDays, minRepos, repoCount: holdoutManifest.repos.length, pinnedRealCount: uniquePinnedReal.size,
    syntheticRepos, unpinnedRepos, retiredOverlap, reasons,
  };
}

module.exports = {
  isPinnedSha,
  normalizeRepoSlug,
  verifyHoldoutSeparation,
  evaluateLaunchPrecisionGate,
  checkWeeklyHoldoutFreshness,
};
