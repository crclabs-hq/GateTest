'use strict';
/**
 * Learning Engine Stage 0 — deterministic corpus ingestion, outcome reward
 * scoring, fail-closed eval gate, and deterministic rule distillation.
 *
 * Strictly zero-egress and zero paid model calls: reuses `reconciledLowerBound`
 * and floor constants from `src/core/rule-standing.js` (one source of truth).
 */

const crypto = require('crypto');
const { MIN_JUDGED, PROVEN_BOUND, MIN_DISTINCT_REPOS, reconciledLowerBound } = require('../rule-standing');

const STAGE0_SCHEMA_VERSION = 1;
const STAGE0_NAME = 'stage0-deterministic';
const STAGE0_HEADER = Object.freeze({ schemaVersion: STAGE0_SCHEMA_VERSION, stage: STAGE0_NAME, requiresPaidModel: false });
const DEFAULT_MAX_TP_PER_REPO = 2; // ADR-034 per-repo TP cap (FPs are never capped)
const REWARD_WEIGHTS = Object.freeze({ verifiedTp: 1, verifiedFp: -5, unsure: 0, notChecked: 0 });
const DEFAULT_GATE_POLICY = Object.freeze({
  minSamples: Math.max(73, MIN_JUDGED),
  minLowerBound: PROVEN_BOUND,
  maxFpRate: 0.05,
  minDistinctRepos: Math.max(50, MIN_DISTINCT_REPOS),
});

const VALID_VERDICTS = new Set(['real', 'false-positive', 'acceptable', 'unsure']);
const VERDICT_SEVERITY = Object.freeze({ 'false-positive': 3, unsure: 2, real: 1, acceptable: 1 });
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;

const round4 = (x) => (x === null || !Number.isFinite(x) ? null : Math.round(x * 10000) / 10000);
const normSlug = (s) => String(s).trim().toLowerCase();
const isNonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;
const isValidDate = (v) => isNonEmpty(v) && ISO_DATE_RE.test(v.trim()) && Number.isFinite(Date.parse(v.trim()));
const isTpVerdict = (v) => v === 'real' || v === 'acceptable';
const isVerifiedTp = (r) => isTpVerdict(r.verdict) && r.fixVerified !== false;
const isUnsafeKey = (k) => UNSAFE_KEYS.has(k);
const hasNullByte = (s) => typeof s === 'string' && s.includes('\u0000');
const isNonNegInt = (v) => Number.isSafeInteger(v) && v >= 0;
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const pickPatternShape = (a, b) => (a && b ? (a <= b ? a : b) : (a || b || null));

function toHoldoutSet(holdoutRepos) {
  const set = new Set();
  if (holdoutRepos === undefined || holdoutRepos === null) return set;
  if (!Array.isArray(holdoutRepos) && !(holdoutRepos instanceof Set)) {
    throw new TypeError('ingestOutcomeCorpus: holdoutRepos must be an Array or Set');
  }
  for (const slug of holdoutRepos) {
    if (!isNonEmpty(slug)) throw new TypeError('ingestOutcomeCorpus: holdoutRepos entries must be non-empty strings');
    set.add(normSlug(slug));
  }
  return set;
}

function resolveDuplicate(prev, next) {
  const pr = VERDICT_SEVERITY[prev.verdict];
  const nr = VERDICT_SEVERITY[next.verdict];
  const verdict = nr > pr ? next.verdict : pr > nr ? prev.verdict
    : (prev.verdict === 'real' || next.verdict === 'real' ? 'real' : prev.verdict);
  const fixVerified = !isTpVerdict(verdict) ? false
    : (prev.fixVerified === false || next.fixVerified === false) ? false
      : (prev.fixVerified === true || next.fixVerified === true ? true : undefined);
  return {
    ...prev,
    verdict,
    ...(fixVerified !== undefined ? { fixVerified } : {}),
    patternShape: pickPatternShape(prev.patternShape, next.patternShape),
    judgedOn: prev.judgedOn <= next.judgedOn ? prev.judgedOn : next.judgedOn,
  };
}

function ensureBucket(buckets, ruleId) {
  if (!buckets.has(ruleId)) {
    buckets.set(ruleId, {
      ruleId, records: [], rawCount: 0, keptCount: 0, cappedTpCount: 0,
      holdoutRejected: 0, holdoutContaminated: false, notChecked: 0, distinctRepos: 0,
    });
  }
  return buckets.get(ruleId);
}

function validateRecord(row, rawRuleId, rawRepo) {
  if (!row || typeof row !== 'object') return ['non-object record'];
  const errs = [];
  if (!rawRuleId) errs.push('missing ruleId');
  else if (isUnsafeKey(rawRuleId)) errs.push('unsafe ruleId');
  else if (hasNullByte(rawRuleId)) errs.push('ruleId contains NUL byte');
  if (!rawRepo) errs.push('missing repoSlug');
  else if (hasNullByte(rawRepo)) errs.push('repoSlug contains NUL byte');
  if (!isNonEmpty(row.fingerprint)) errs.push('missing fingerprint');
  else if (hasNullByte(row.fingerprint)) errs.push('fingerprint contains NUL byte');
  if (typeof row.verdict !== 'string' || !VALID_VERDICTS.has(row.verdict)) errs.push('invalid verdict');
  if (!isValidDate(row.judgedOn)) errs.push('invalid judgedOn');
  if (row.fixVerified !== undefined && typeof row.fixVerified !== 'boolean') errs.push('invalid fixVerified');
  if (row.patternShape !== undefined && row.patternShape !== null && typeof row.patternShape !== 'string') errs.push('invalid patternShape');
  return errs;
}

/**
 * 1. Corpus builder: ingests verified outcome records, deduplicates by
 * (ruleId, repoSlug, fingerprint), caps verified TP per (ruleId, repoSlug) <= 2
 * while never capping FPs or unverified fixes, fails closed on holdout repos,
 * and counts malformed rows under `notChecked`.
 */
function ingestOutcomeCorpus(records, opts = {}) {
  const maxTpPerRepo = opts.maxTpPerRepo === undefined ? DEFAULT_MAX_TP_PER_REPO : opts.maxTpPerRepo;
  if (!Number.isInteger(maxTpPerRepo) || maxTpPerRepo < 1) {
    throw new RangeError(`ingestOutcomeCorpus: maxTpPerRepo must be a positive integer (got ${maxTpPerRepo})`);
  }
  const holdoutSet = toHoldoutSet(opts.holdoutRepos);
  if (!Array.isArray(records)) {
    return {
      ...STAGE0_HEADER, totalInput: 0, kept: [], byRule: Object.create(null), duplicatesRemoved: 0, cappedTpCount: 0,
      holdoutRejected: 0, holdoutContaminated: false, holdoutReposHit: [],
      notChecked: 1, unattributedNotChecked: 1, notCheckedReasons: ['corpus input must be an array'],
    };
  }
  const notCheckedReasons = []; const holdoutReposHit = new Set();
  const buckets = new Map(); const deduped = new Map();
  let duplicatesRemoved = 0; let notChecked = 0; let unattributedNotChecked = 0;
  let holdoutRejected = 0; let unattributedHoldout = false;

  for (let i = 0; i < records.length; i += 1) {
    const row = records[i];
    const rawRuleId = row && typeof row === 'object' && isNonEmpty(row.ruleId) ? row.ruleId.trim() : null;
    const safeRuleId = rawRuleId && !isUnsafeKey(rawRuleId) && !hasNullByte(rawRuleId) ? rawRuleId : null;
    const rawRepo = row && typeof row === 'object' && isNonEmpty(row.repoSlug) ? normSlug(row.repoSlug) : null;
    if (rawRepo && holdoutSet.has(rawRepo)) {
      holdoutRejected += 1; holdoutReposHit.add(rawRepo);
      if (safeRuleId) { const b = ensureBucket(buckets, safeRuleId); b.holdoutRejected += 1; b.holdoutContaminated = true; }
      else unattributedHoldout = true;
      continue;
    }
    const errors = validateRecord(row, rawRuleId, rawRepo);
    if (errors.length > 0) {
      notChecked += 1;
      if (safeRuleId) ensureBucket(buckets, safeRuleId).notChecked += 1;
      else unattributedNotChecked += 1;
      if (notCheckedReasons.length < 25) notCheckedReasons.push(`row[${i}]: ${errors.join(', ')}`);
      continue;
    }
    const rec = {
      ruleId: safeRuleId, repoSlug: rawRepo, fingerprint: row.fingerprint.trim(), verdict: row.verdict,
      ...(row.fixVerified !== undefined ? { fixVerified: row.fixVerified } : {}),
      patternShape: isNonEmpty(row.patternShape) ? row.patternShape.trim() : null, judgedOn: row.judgedOn.trim(),
    };
    const key = JSON.stringify([rec.ruleId, rec.repoSlug, rec.fingerprint]);
    if (deduped.has(key)) { duplicatesRemoved += 1; deduped.set(key, resolveDuplicate(deduped.get(key), rec)); }
    else deduped.set(key, rec);
  }

  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const ordered = [...deduped.values()].sort((a, b) => (
    cmp(a.ruleId, b.ruleId) || cmp(a.judgedOn, b.judgedOn) || cmp(a.repoSlug, b.repoSlug) || cmp(a.fingerprint, b.fingerprint)
  ));
  const kept = []; const tpCounts = new Map(); let cappedTpCount = 0;
  for (const rec of ordered) {
    const bucket = ensureBucket(buckets, rec.ruleId);
    bucket.rawCount += 1;
    if (isVerifiedTp(rec)) {
      const capKey = JSON.stringify([rec.ruleId, rec.repoSlug]);
      const seen = tpCounts.get(capKey) || 0;
      if (seen >= maxTpPerRepo) { cappedTpCount += 1; bucket.cappedTpCount += 1; continue; }
      tpCounts.set(capKey, seen + 1);
    }
    bucket.records.push(rec); bucket.keptCount += 1; kept.push(rec);
  }
  const byRule = Object.create(null);
  for (const ruleId of [...buckets.keys()].sort()) {
    const b = buckets.get(ruleId);
    if (unattributedHoldout) b.holdoutContaminated = true;
    b.distinctRepos = new Set(b.records.filter(isVerifiedTp).map((r) => r.repoSlug)).size;
    byRule[ruleId] = b;
  }
  return {
    ...STAGE0_HEADER, totalInput: records.length, kept, byRule, duplicatesRemoved, cappedTpCount,
    holdoutRejected, holdoutContaminated: holdoutRejected > 0 || unattributedHoldout,
    holdoutReposHit: [...holdoutReposHit].sort(), notChecked, unattributedNotChecked, notCheckedReasons,
  };
}

function dominantPatternShape(records) {
  const counts = new Map();
  for (const r of records) {
    if (r && typeof r === 'object' && isNonEmpty(r.patternShape)) {
      const shape = r.patternShape.trim();
      counts.set(shape, (counts.get(shape) || 0) + 1);
    }
  }
  if (counts.size === 0) return null;
  return [...counts.entries()].sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1))[0][0];
}

/**
 * 2. Outcome reward scorer: deterministic local reward (+1 verified TP/fix,
 * -5 verified FP, 0 unsure/not-checked) + exact precision lower bound via
 * `reconciledLowerBound` from `src/core/rule-standing.js`.
 */
function scoreOutcomeRewards(corpus) {
  if (!corpus || typeof corpus !== 'object' || !corpus.byRule || typeof corpus.byRule !== 'object') {
    throw new TypeError('scoreOutcomeRewards: corpus from ingestOutcomeCorpus is required');
  }
  const globalUnattributed = corpus.unattributedNotChecked === undefined ? 0 : Number(corpus.unattributedNotChecked);
  const byRule = Object.create(null);
  let totalUnknownVerdicts = 0;

  for (const ruleId of Object.keys(corpus.byRule).sort()) {
    if (!isNonEmpty(ruleId) || ruleId.trim() !== ruleId || isUnsafeKey(ruleId) || hasNullByte(ruleId)) {
      throw new TypeError(`scoreOutcomeRewards: invalid or unsafe ruleId key (${JSON.stringify(ruleId)})`);
    }
    const bucket = corpus.byRule[ruleId];
    if (!bucket || typeof bucket !== 'object') {
      throw new TypeError(`scoreOutcomeRewards: bucket for ruleId ${JSON.stringify(ruleId)} must be an object`);
    }
    const records = bucket.records === undefined ? [] : bucket.records;
    if (!Array.isArray(records)) {
      throw new TypeError(`scoreOutcomeRewards: bucket.records for ruleId ${JSON.stringify(ruleId)} must be an array`);
    }
    let tp = 0; let fp = 0; let unsure = 0; let verifiedFixes = 0; let unverifiedFixes = 0; let unknownVerdicts = 0; let reward = 0;
    const tpRepos = new Set();

    for (const r of records) {
      if (!r || typeof r !== 'object') { unknownVerdicts += 1; reward += REWARD_WEIGHTS.notChecked; continue; }
      if (isTpVerdict(r.verdict)) {
        if (!isNonEmpty(r.repoSlug) || hasNullByte(r.repoSlug)) { unknownVerdicts += 1; reward += REWARD_WEIGHTS.notChecked; }
        else if (r.fixVerified === false) { unverifiedFixes += 1; reward += REWARD_WEIGHTS.notChecked; }
        else { tp += 1; if (r.fixVerified === true) verifiedFixes += 1; reward += REWARD_WEIGHTS.verifiedTp; tpRepos.add(normSlug(r.repoSlug)); }
      } else if (r.verdict === 'false-positive') { fp += 1; reward += REWARD_WEIGHTS.verifiedFp; }
      else if (r.verdict === 'unsure') { unsure += 1; reward += REWARD_WEIGHTS.unsure; }
      else { unknownVerdicts += 1; reward += REWARD_WEIGHTS.notChecked; }
    }

    totalUnknownVerdicts += unknownVerdicts;
    const n = tp + fp + unsure;
    const ruleNotChecked = (bucket.notChecked === undefined ? 0 : Number(bucket.notChecked)) + globalUnattributed + unknownVerdicts;
    byRule[ruleId] = {
      ruleId, requiresPaidModel: false, patternShape: dominantPatternShape(records),
      n, tp, fp, unsure, verifiedFixes, unverifiedFixes, notChecked: ruleNotChecked,
      unverifiedCount: ruleNotChecked + unverifiedFixes, distinctRepos: tpRepos.size,
      cappedTpCount: bucket.cappedTpCount === undefined ? 0 : Number(bucket.cappedTpCount),
      holdoutRejected: bucket.holdoutRejected === undefined ? 0 : Number(bucket.holdoutRejected),
      holdoutContaminated: Boolean(bucket.holdoutContaminated), reward,
      meanReward: n > 0 ? round4(reward / n) : null, fpRate: n > 0 ? round4(fp / n) : null,
      lowerBound: round4(reconciledLowerBound(tp, n)),
    };
  }

  return {
    ...STAGE0_HEADER, notChecked: (corpus.notChecked === undefined ? 0 : Number(corpus.notChecked)) + totalUnknownVerdicts,
    holdoutContaminated: Boolean(corpus.holdoutContaminated), byRule,
  };
}

function validateGatePolicy(opts) {
  if (opts !== undefined && !isPlainObject(opts)) {
    throw new TypeError('evaluateStage0Gate: policy options must be a plain object');
  }
  const src = opts === undefined ? {} : opts;
  const pick = (k) => (Object.prototype.hasOwnProperty.call(src, k) && src[k] !== undefined ? src[k] : DEFAULT_GATE_POLICY[k]);
  const p = {
    minSamples: pick('minSamples'),
    minLowerBound: pick('minLowerBound'),
    maxFpRate: pick('maxFpRate'),
    minDistinctRepos: pick('minDistinctRepos'),
  };
  if (!Number.isSafeInteger(p.minSamples) || p.minSamples < DEFAULT_GATE_POLICY.minSamples) {
    throw new RangeError(`evaluateStage0Gate: minSamples must be a safe integer >= ${DEFAULT_GATE_POLICY.minSamples}`);
  }
  if (typeof p.minLowerBound !== 'number' || !Number.isFinite(p.minLowerBound) || p.minLowerBound < DEFAULT_GATE_POLICY.minLowerBound || p.minLowerBound > 1) {
    throw new RangeError(`evaluateStage0Gate: minLowerBound must be within [${DEFAULT_GATE_POLICY.minLowerBound}, 1]`);
  }
  if (typeof p.maxFpRate !== 'number' || !Number.isFinite(p.maxFpRate) || p.maxFpRate < 0 || p.maxFpRate > DEFAULT_GATE_POLICY.maxFpRate) {
    throw new RangeError(`evaluateStage0Gate: maxFpRate must be within [0, ${DEFAULT_GATE_POLICY.maxFpRate}]`);
  }
  if (!Number.isSafeInteger(p.minDistinctRepos) || p.minDistinctRepos < DEFAULT_GATE_POLICY.minDistinctRepos) {
    throw new RangeError(`evaluateStage0Gate: minDistinctRepos must be a safe integer >= ${DEFAULT_GATE_POLICY.minDistinctRepos}`);
  }
  return p;
}

function readCount(obj, key, invalid) {
  const v = obj[key];
  if (v === undefined) return 0;
  if (!isNonNegInt(v)) { invalid.push(`invalid ${key}: must be a non-negative safe integer`); return null; }
  return v;
}

/** 3. Fail-closed eval gate returning { decision: 'PROMOTE'|'HOLD'|'REJECT', reasons, metrics, thresholds }. */
function evaluateStage0Gate(candidate, opts = {}) {
  const policy = validateGatePolicy(opts);
  const ruleId = candidate && typeof candidate === 'object' && isNonEmpty(candidate.ruleId) ? candidate.ruleId.trim() : null;
  if (!ruleId || isUnsafeKey(ruleId) || hasNullByte(ruleId)) {
    return { decision: 'REJECT', reasons: ['invalid candidate object or unsafe/missing ruleId'], metrics: null, thresholds: policy };
  }
  const invalid = [];
  const tp = readCount(candidate, 'tp', invalid);
  const fp = readCount(candidate, 'fp', invalid);
  const unsure = readCount(candidate, 'unsure', invalid);
  const distinctRepos = readCount(candidate, 'distinctRepos', invalid);
  const notChecked = readCount(candidate, 'notChecked', invalid);
  const unverifiedFixes = readCount(candidate, 'unverifiedFixes', invalid);
  const explicitUnverified = readCount(candidate, 'unverifiedCount', invalid);
  const holdoutRejected = readCount(candidate, 'holdoutRejected', invalid);
  const rawN = candidate.n === undefined ? null : readCount(candidate, 'n', invalid);
  if (invalid.length > 0) return { decision: 'REJECT', reasons: invalid, metrics: null, thresholds: policy };

  const sumN = tp + fp + unsure;
  const n = candidate.n === undefined ? sumN : rawN;
  const unverifiedSum = notChecked + unverifiedFixes;
  if (!Number.isSafeInteger(sumN) || n !== sumN) invalid.push(`inconsistent sample count: n (${n}) !== tp + fp + unsure (${sumN})`);
  if (distinctRepos > tp) invalid.push(`inconsistent distinctRepos (${distinctRepos}) exceeds tp (${tp})`);
  if (!Number.isSafeInteger(unverifiedSum)) invalid.push('unverified count overflow');
  const expectedReward = tp * REWARD_WEIGHTS.verifiedTp + fp * REWARD_WEIGHTS.verifiedFp + unsure * REWARD_WEIGHTS.unsure;
  if (!Number.isFinite(expectedReward)) invalid.push('non-finite expected reward');
  if (candidate.reward !== undefined && (typeof candidate.reward !== 'number' || !Number.isFinite(candidate.reward) || candidate.reward !== expectedReward)) {
    invalid.push(`inconsistent or non-finite reward (${candidate.reward} !== expected ${expectedReward})`);
  }
  if (invalid.length > 0) return { decision: 'REJECT', reasons: invalid, metrics: null, thresholds: policy };

  const unverifiedCount = Math.max(explicitUnverified, unverifiedSum);
  const holdoutContaminated = Boolean(candidate.holdoutContaminated) || holdoutRejected > 0;
  const rawLowerBound = reconciledLowerBound(tp, n);
  const rawFpRate = n > 0 ? fp / n : null;
  const lowerBound = round4(rawLowerBound);
  const fpRate = round4(rawFpRate);
  const reward = expectedReward;
  const metrics = { ruleId, n, tp, fp, unsure, distinctRepos, unverifiedCount, holdoutContaminated, reward, fpRate, lowerBound };

  const reject = []; const hold = [];
  if (holdoutContaminated) reject.push('holdout contamination detected (fail-closed)');
  if (rawFpRate !== null && rawFpRate > policy.maxFpRate) reject.push(`fpRate ${rawFpRate} exceeds ceiling ${policy.maxFpRate}`);
  if (n > 0 && reward < 0) reject.push(`negative outcome reward (${reward})`);
  if (n >= policy.minSamples && (rawLowerBound === null || !Number.isFinite(rawLowerBound) || rawLowerBound < policy.minLowerBound)) {
    reject.push(`precision lower bound ${rawLowerBound} below threshold ${policy.minLowerBound}`);
  }
  if (unverifiedCount > 0) hold.push(`unverified/not-checked items present (${unverifiedCount}); three-state honesty forbids pass`);
  if (n < policy.minSamples) hold.push(`insufficient samples: ${n} < ${policy.minSamples}`);
  if (distinctRepos < policy.minDistinctRepos) hold.push(`insufficient distinct repos: ${distinctRepos} < ${policy.minDistinctRepos}`);
  if (n < policy.minSamples && (rawLowerBound === null || !Number.isFinite(rawLowerBound) || rawLowerBound < policy.minLowerBound)) {
    hold.push(`precision lower bound ${rawLowerBound} below threshold ${policy.minLowerBound}`);
  }
  const decision = reject.length > 0 ? 'REJECT' : hold.length > 0 ? 'HOLD' : 'PROMOTE';
  return { decision, reasons: [...reject, ...hold], metrics, thresholds: policy };
}

/** 4. Deterministic distillation: emits a candidate rule manifest ONLY for a verified PROMOTE verdict. */
function distillCandidateRule(candidate, gateResult) {
  const ruleId = candidate && typeof candidate === 'object' && isNonEmpty(candidate.ruleId) ? candidate.ruleId.trim() : null;
  if (!ruleId || isUnsafeKey(ruleId) || hasNullByte(ruleId)) throw new TypeError('distillCandidateRule: candidate with valid ruleId is required');
  if (!gateResult || typeof gateResult !== 'object' || gateResult.decision !== 'PROMOTE') {
    throw new Error(`distillCandidateRule: refusing to distill non-PROMOTE verdict (${(gateResult && gateResult.decision) || 'MISSING'})`);
  }
  if (gateResult.thresholds !== undefined && !isPlainObject(gateResult.thresholds)) {
    throw new TypeError('distillCandidateRule: gateResult.thresholds must be a plain object when provided');
  }
  if (gateResult.metrics !== undefined && !isPlainObject(gateResult.metrics)) {
    throw new TypeError('distillCandidateRule: gateResult.metrics must be a plain object when provided');
  }
  const recheck = evaluateStage0Gate(candidate, gateResult.thresholds);
  if (recheck.decision !== 'PROMOTE') throw new Error(`distillCandidateRule: candidate failed fail-closed recheck (${recheck.decision}: ${recheck.reasons.join('; ')})`);
  if (gateResult.metrics && gateResult.metrics.ruleId !== undefined) {
    if (!isNonEmpty(gateResult.metrics.ruleId) || gateResult.metrics.ruleId.trim() !== recheck.metrics.ruleId) {
      throw new Error(`distillCandidateRule: gateResult.metrics.ruleId mismatch (${gateResult.metrics.ruleId} !== ${recheck.metrics.ruleId})`);
    }
  }
  const patternShape = isNonEmpty(candidate.patternShape) ? candidate.patternShape.trim() : null;
  const manifestDigest = crypto.createHash('sha256').update(JSON.stringify({ ...STAGE0_HEADER, ruleId, patternShape, metrics: recheck.metrics })).digest('hex');
  return { ...STAGE0_HEADER, ruleId, patternShape, manifestDigest, metrics: recheck.metrics, gate: { decision: recheck.decision, reasons: [], thresholds: recheck.thresholds } };
}

/** End-to-end deterministic Stage 0 pipeline (zero paid model calls). */
function runStage0Pipeline(records, opts = {}) {
  const corpus = ingestOutcomeCorpus(records, opts);
  const scores = scoreOutcomeRewards(corpus);
  const gates = Object.create(null); const distilled = Object.create(null);
  for (const ruleId of Object.keys(scores.byRule).sort()) {
    const candidate = scores.byRule[ruleId];
    const gate = evaluateStage0Gate(candidate, opts.gatePolicy);
    gates[ruleId] = gate;
    if (gate.decision === 'PROMOTE') distilled[ruleId] = distillCandidateRule(candidate, gate);
  }
  return { ...STAGE0_HEADER, corpus, scores, gates, distilled };
}

module.exports = {
  STAGE0_SCHEMA_VERSION, STAGE0_NAME, DEFAULT_MAX_TP_PER_REPO, REWARD_WEIGHTS, DEFAULT_GATE_POLICY,
  ingestOutcomeCorpus, scoreOutcomeRewards, evaluateStage0Gate, distillCandidateRule, runStage0Pipeline,
};
