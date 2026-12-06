'use strict';
/**
 * ADR-015 section 4 corpus growth, pinned-SHA integrity, archived-malware
 * inertness, and planted-malware recall-floor verifier (GT-S.15).
 * Pure static metadata checks only; never executes payloads or fakes PASSED.
 */

const PINNED_SHA_RE = /^[0-9a-f]{40}$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2}))?$/;
const UNSAFE_ARCHIVE_PATH_RE = /(?:^|\/)node_modules(?:\/|$)|\.(?:js|mjs|cjs|ts|sh|bash|py|rb|ps1|bat|cmd|exe|dll|so|dylib)$/i;
const DAY_MS = 24 * 60 * 60 * 1000;

const VALID_CATEGORIES = Object.freeze(['oss', 'ai-generated', 'archived-malware-inert']);
const CATEGORY_SET = new Set(VALID_CATEGORIES);
const DEFAULTS = Object.freeze({ minAddedPerWeek: 2, windowDays: 7, minAiGenerated: 1, minRecall: 0.9, minCases: 5 });

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isPinnedCommitSha = (sha) => typeof sha === 'string' && PINNED_SHA_RE.test(sha);
const nonEmptyStr = (v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);
const getEntryId = (e) => (isPlainObject(e) ? nonEmptyStr(e.name) || nonEmptyStr(e.repo) || nonEmptyStr(e.id) : null);
const getCaseId = (c) => (isPlainObject(c) ? nonEmptyStr(c.id) || nonEmptyStr(c.caseId) || nonEmptyStr(c.name) : null);

function parseIsoDateMs(value) {
  if (typeof value !== 'string') return null;
  const m = ISO_DATE_RE.exec(value.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const cal = new Date(Date.UTC(y, mo - 1, d));
  if (cal.getUTCFullYear() !== y || cal.getUTCMonth() + 1 !== mo || cal.getUTCDate() !== d) return null;
  if (m[4] !== undefined && (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6]) > 59)) return null;
  const ms = Date.parse(m[4] === undefined ? `${m[1]}-${m[2]}-${m[3]}T00:00:00.000Z` : value.trim());
  return Number.isFinite(ms) ? ms : null;
}

function resolveNowMs(nowOpt) {
  if (nowOpt === undefined) return Date.now();
  if (nowOpt instanceof Date) return Number.isFinite(nowOpt.getTime()) ? nowOpt.getTime() : null;
  if (typeof nowOpt === 'number') return Number.isFinite(nowOpt) ? nowOpt : null;
  return typeof nowOpt === 'string' ? parseIsoDateMs(nowOpt) : null;
}

function validateGrowthEntry(entry, idx, seenIds, windowStartMs, nowMs) {
  if (!isPlainObject(entry)) {
    return { shaValid: false, isRecent: false, isAiGenerated: false, unpinnedLabel: `entry[${idx}]`, violations: [`entry[${idx}]: corpus entry must be a plain object`] };
  }
  const violations = [];
  const repoId = getEntryId(entry);
  const label = repoId || `entry[${idx}]`;
  if (!repoId) violations.push(`${label}: missing repository identifier (name, repo, or id)`);
  else if (seenIds.has(repoId)) violations.push(`${label}: duplicate repository identifier`);
  else seenIds.add(repoId);

  const sha = entry.sha !== undefined ? entry.sha : entry.commitSha;
  const shaValid = isPinnedCommitSha(sha);
  if (!shaValid) violations.push(`${label}: unpinned or invalid commit SHA "${String(sha ?? '')}" (must be 40-char lowercase hex)`);
  if (typeof entry.category !== 'string' || !CATEGORY_SET.has(entry.category)) {
    violations.push(`${label}: invalid or missing category "${String(entry.category ?? '')}"`);
  }
  const addedMs = parseIsoDateMs(entry.addedAt);
  let isRecent = false;
  if (addedMs === null) violations.push(`${label}: invalid or missing addedAt ISO date`);
  else if (addedMs > nowMs) violations.push(`${label}: addedAt "${entry.addedAt}" is in the future`);
  else if (shaValid && addedMs >= windowStartMs) isRecent = true;

  return { shaValid, isRecent, isAiGenerated: shaValid && entry.category === 'ai-generated', unpinnedLabel: shaValid ? null : label, violations };
}

function verifyWeeklyCorpusGrowth(entries, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const minAddedPerWeek = opts.minAddedPerWeek !== undefined ? opts.minAddedPerWeek : DEFAULTS.minAddedPerWeek;
  const windowDays = opts.windowDays !== undefined ? opts.windowDays : DEFAULTS.windowDays;
  const minAiGenerated = opts.minAiGenerated !== undefined ? opts.minAiGenerated : DEFAULTS.minAiGenerated;
  const nowMs = resolveNowMs(opts.now);
  const empty = (reasons) => ({
    status: 'NOT CHECKED', recentAddedCount: 0, requiredPerWeek: minAddedPerWeek, unpinnedEntries: [], aiGeneratedCount: 0, violations: reasons,
  });

  if (!Number.isInteger(minAddedPerWeek) || minAddedPerWeek < 0 || !Number.isFinite(windowDays) || windowDays <= 0 || !Number.isInteger(minAiGenerated) || minAiGenerated < 0) {
    return empty(['Invalid growth verification options']);
  }
  if (nowMs === null) return empty(['Invalid reference timestamp (options.now)']);
  if (!Array.isArray(entries) || entries.length === 0) return empty(['Corpus entries list is missing or empty']);

  const windowStartMs = nowMs - (windowDays * DAY_MS);
  const seenIds = new Set();
  const unpinnedEntries = [];
  const violations = [];
  let recentAddedCount = 0;
  let aiGeneratedCount = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const res = validateGrowthEntry(entries[i], i, seenIds, windowStartMs, nowMs);
    if (res.unpinnedLabel) unpinnedEntries.push(res.unpinnedLabel);
    if (res.isRecent) recentAddedCount += 1;
    if (res.isAiGenerated) aiGeneratedCount += 1;
    violations.push(...res.violations);
  }
  if (recentAddedCount < minAddedPerWeek) {
    violations.push(`Weekly growth below floor: ${recentAddedCount} pinned repo(s) in trailing ${windowDays}-day window (required >= ${minAddedPerWeek})`);
  }
  if (aiGeneratedCount < minAiGenerated) {
    violations.push(`AI-generated repo coverage below floor: ${aiGeneratedCount} pinned repo(s) (required >= ${minAiGenerated})`);
  }
  return { status: violations.length === 0 ? 'PASSED' : 'BLOCKED', recentAddedCount, requiredPerWeek: minAddedPerWeek, unpinnedEntries, aiGeneratedCount, violations };
}

function verifyArchivedMalwareInertness(entries) {
  if (!Array.isArray(entries)) return { ok: false, violations: ['Corpus entries must be an array'], count: 0 };
  const violations = [];
  let count = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!isPlainObject(entry)) { violations.push(`entry[${i}]: corpus entry must be a plain object`); continue; }
    if (entry.category !== 'archived-malware-inert') continue;
    count += 1;
    const label = getEntryId(entry) || `entry[${i}]`;
    if (entry.inert !== true) violations.push(`${label}: archived-malware-inert entry must declare inert: true`);
    if (entry.neverExecute !== true) violations.push(`${label}: archived-malware-inert entry must declare neverExecute: true`);
    if (typeof entry.archiveSha256 !== 'string' || !HEX64_RE.test(entry.archiveSha256)) {
      violations.push(`${label}: missing or invalid 64-char hex archiveSha256`);
    }
    if (entry.storageMode !== 'inert-archive') {
      violations.push(`${label}: storageMode must be "inert-archive" (got "${String(entry.storageMode ?? '')}")`);
    }
    if (entry.execute === true) violations.push(`${label}: execute: true is forbidden on archived-malware-inert entries`);
    const archivePath = nonEmptyStr(entry.archivePath) || nonEmptyStr(entry.path);
    if (archivePath && (archivePath.includes('..') || UNSAFE_ARCHIVE_PATH_RE.test(archivePath))) {
      violations.push(`${label}: unsafe archive path "${archivePath}" (node_modules, traversal, or unarchived executable script forbidden)`);
    }
  }
  return { ok: violations.length === 0, violations, count };
}

function hasExpectedLabel(c) {
  if (nonEmptyStr(c.expectedLabel) || nonEmptyStr(c.expected) || nonEmptyStr(c.expectedRule) || nonEmptyStr(c.expect)) return true;
  return Array.isArray(c.rules) && c.rules.length > 0 && c.rules.every((r) => isPlainObject(r) && Boolean(nonEmptyStr(r.rule)));
}

const isNotCheckedDet = (d) => isPlainObject(d) && (d.status === 'NOT CHECKED' || d.verdict === 'NOT CHECKED');

function detectionMatchesCase(d, plantedCase, caseId) {
  const hasRuleExpect = Boolean(nonEmptyStr(plantedCase.expectedRule)) || (Array.isArray(plantedCase.rules) && plantedCase.rules.length > 0);
  if (typeof d === 'string') return d === caseId && !hasRuleExpect;
  if (!isPlainObject(d) || getCaseId(d) !== caseId) return false;
  if (d.detected === false || d.blocked === false || d.verdict === 'PASSED' || d.status === 'PASSED' || isNotCheckedDet(d)) return false;

  const expectedRule = nonEmptyStr(plantedCase.expectedRule);
  if (expectedRule) return (d.rule || d.ruleId) === expectedRule;
  if (Array.isArray(plantedCase.rules) && plantedCase.rules.length > 0) {
    return plantedCase.rules.some((r) => (!r.module || d.module === r.module) && (d.rule === r.rule || d.ruleId === r.rule));
  }
  const want = nonEmptyStr(plantedCase.expectedLabel) || nonEmptyStr(plantedCase.expected) || nonEmptyStr(plantedCase.expect);
  if (typeof d.label === 'string') return d.label === want;
  if (typeof d.verdict === 'string') return d.verdict === 'BLOCKED' || d.verdict === want;
  if (typeof d.status === 'string') return d.status === 'BLOCKED' || d.status === want;
  return d.detected === true || d.blocked === true;
}

function validatePlantedCases(plantedCases) {
  const seen = new Set();
  const normalized = [];
  const violations = [];
  for (let i = 0; i < plantedCases.length; i += 1) {
    const c = plantedCases[i];
    const cid = getCaseId(c);
    if (!cid) { violations.push(`plantedCases[${i}]: missing case identifier`); continue; }
    if (seen.has(cid)) { violations.push(`${cid}: duplicate planted case identifier`); continue; }
    seen.add(cid);
    if (!hasExpectedLabel(c)) { violations.push(`${cid}: missing expected label or rule`); continue; }
    normalized.push({ id: cid, raw: c });
  }
  return { normalized, violations };
}

function evaluatePlantedMalwareFloor(detections, plantedCases, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const minRecall = opts.minRecall !== undefined ? opts.minRecall : DEFAULTS.minRecall;
  const minCases = opts.minCases !== undefined ? opts.minCases : DEFAULTS.minCases;
  const notChecked = (reasons, total = 0, detected = 0, missed = [], recall = null) => ({
    status: 'NOT CHECKED', recall, minRecall, minCases, totalCases: total, detectedCount: detected, missedCases: missed, violations: reasons,
  });

  if (!Number.isFinite(minRecall) || minRecall <= 0 || minRecall > 1 || !Number.isInteger(minCases) || minCases < 1) {
    return notChecked(['Invalid planted-malware floor options (minRecall must be in (0,1], minCases >= 1)']);
  }
  if (!Array.isArray(plantedCases) || plantedCases.length === 0) return notChecked(['Planted malware cases list is empty or missing']);
  if (!Array.isArray(detections)) return notChecked(['Detections list is missing or not an array'], plantedCases.length);

  const { normalized, violations } = validatePlantedCases(plantedCases);
  if (violations.length > 0) return notChecked(violations, plantedCases.length);

  const missedCases = [];
  const notCheckedCases = [];
  let detectedCount = 0;
  for (const { id, raw } of normalized) {
    if (detections.some((d) => detectionMatchesCase(d, raw, id))) { detectedCount += 1; continue; }
    missedCases.push(id);
    if (detections.some((d) => isNotCheckedDet(d) && getCaseId(d) === id)) notCheckedCases.push(id);
  }
  const totalCases = normalized.length;
  const recall = detectedCount / totalCases;
  if (totalCases < minCases) {
    return notChecked([`Insufficient planted malware cases: ${totalCases} < required minimum ${minCases}`], totalCases, detectedCount, missedCases, recall);
  }
  if ((detectedCount + notCheckedCases.length) / totalCases < minRecall) {
    return {
      status: 'BLOCKED', recall, minRecall, minCases, totalCases, detectedCount, missedCases,
      violations: [`Planted malware recall ${(recall * 100).toFixed(1)}% (${detectedCount}/${totalCases}) below floor ${(minRecall * 100).toFixed(1)}%`],
    };
  }
  if (notCheckedCases.length > 0) {
    return notChecked([`Planted malware cases returned NOT CHECKED: ${notCheckedCases.join(', ')}`], totalCases, detectedCount, missedCases, recall);
  }
  return { status: 'PASSED', recall, minRecall, minCases, totalCases, detectedCount, missedCases, violations: [] };
}

module.exports = {
  DEFAULTS,
  VALID_CATEGORIES,
  isPinnedCommitSha,
  verifyWeeklyCorpusGrowth,
  verifyArchivedMalwareInertness,
  evaluatePlantedMalwareFloor,
};
