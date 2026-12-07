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
const DEFAULT_GATE_POLICY = Object.freeze({ minSamples: 73, minLowerBound: PROVEN_BOUND, maxFpRate: 0.05, minDistinctRepos: 50 });

const VALID_VERDICTS = new Set(['real', 'false-positive', 'acceptable', 'unsure']);
const VERDICT_SEVERITY = Object.freeze({ 'false-positive': 3, unsure: 2, real: 1, acceptable: 1 });
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;

const round4 = (x) => (x === null || !Number.isFinite(x) ? null : Math.round(x * 10000) / 10000);
const normSlug = (s) => String(s).trim().toLowerCase();
const isNonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;
const isValidDate = (v) => isNonEmpty(v) && ISO_DATE_RE.test(v.trim()) && Number.isFinite(Date.parse(v.trim()));
const isTpVerdict = (v) => v === 'real' || v === 'acceptable';

function toHoldoutSet(holdoutRepos) {
  const set = new Set();
  if (!holdoutRepos) return set;
  for (const slug of holdoutRepos) if (isNonEmpty(slug)) set.add(normSlug(slug));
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
    patternShape: prev.patternShape || next.patternShape || null,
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

function validateRecord(row, validRuleId, rawRepo) {
  if (!row || typeof row !== 'object') return ['non-object record'];
  const errs = [];
  if (!validRuleId) errs.push('missing ruleId');
  if (!rawRepo) errs.push('missing repoSlug');
  if (!isNonEmpty(row.fingerprint)) errs.push('missing fingerprint');
  if (typeof row.verdict !== 'string' || !VALID_VERDICTS.has(row.verdict)) errs.push('invalid verdict');
  if (!isValidDate(row.judgedOn)) errs.push('invalid judgedOn');
  if (row.fixVerified !== undefined && typeof row.fixVerified !== 'boolean') errs.push('invalid fixVerified');
  if (row.patternShape !== undefined && row.patternShape !== null && typeof row.patternShape !== 'string') errs.push('invalid patternShape');
  return errs;
}

/**
 * 1. Corpus builder: ingests verified outcome records, deduplicates by
 * (ruleId, repoSlug, fingerprint), caps TP per (ruleId, repoSlug) <= 2 while
 * never capping FPs, fails closed on holdout repos, and counts malformed rows
 * under `notChecked`.
 */
function ingestOutcomeCorpus(records, opts = {}) {
  const maxTpPerRepo = opts.maxTpPerRepo === undefined ? DEFAULT_MAX_TP_PER_REPO : opts.maxTpPerRepo;
  if (!Number.isInteger(maxTpPerRepo) || maxTpPerRepo < 1) {
    throw new RangeError(`ingestOutcomeCorpus: maxTpPerRepo must be a positive integer (got ${maxTpPerRepo})`);
  }
  if (!Array.isArray(records)) {
    return {
      ...STAGE0_HEADER, totalInput: 0, kept: [], byRule: {}, duplicatesRemoved: 0, cappedTpCount: 0,
      holdoutRejected: 0, holdoutContaminated: false, holdoutReposHit: [],
      notChecked: 1, unattributedNotChecked: 1, notCheckedReasons: ['corpus input must be an array'],
    };
  }
  const holdoutSet = toHoldoutSet(opts.holdoutRepos);
  const notCheckedReasons = []; const holdoutReposHit = new Set();
  const buckets = new Map(); const deduped = new Map();
  let duplicatesRemoved = 0; let notChecked = 0; let unattributedNotChecked = 0;
  let holdoutRejected = 0; let unattributedHoldout = false;

  for (let i = 0; i < records.length; i += 1) {
    const row = records[i];
    const validRuleId = row && typeof row === 'object' && isNonEmpty(row.ruleId) ? row.ruleId.trim() : null;
    const rawRepo = row && typeof row === 'object' && isNonEmpty(row.repoSlug) ? normSlug(row.repoSlug) : null;
    if (rawRepo && holdoutSet.has(rawRepo)) {
      holdoutRejected += 1; holdoutReposHit.add(rawRepo);
      if (validRuleId) { const b = ensureBucket(buckets, validRuleId); b.holdoutRejected += 1; b.holdoutContaminated = true; }
      else unattributedHoldout = true;
      continue;
    }
    const errors = validateRecord(row, validRuleId, rawRepo);
    if (errors.length > 0) {
      notChecked += 1;
      if (validRuleId) ensureBucket(buckets, validRuleId).notChecked += 1;
      else unattributedNotChecked += 1;
      if (notCheckedReasons.length < 25) notCheckedReasons.push(`row[${i}]: ${errors.join(', ')}`);
      continue;
    }
    const rec = {
      ruleId: validRuleId, repoSlug: rawRepo, fingerprint: row.fingerprint.trim(), verdict: row.verdict,
      ...(row.fixVerified !== undefined ? { fixVerified: row.fixVerified } : {}),
      patternShape: isNonEmpty(row.patternShape) ? row.patternShape.trim() : null, judgedOn: row.judgedOn.trim(),
    };
    const key = `${rec.ruleId}\u0000${rec.repoSlug}\u0000${rec.fingerprint}`;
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
    if (isTpVerdict(rec.verdict)) {
      const capKey = `${rec.ruleId}\u0000${rec.repoSlug}`;
      const seen = tpCounts.get(capKey) || 0;
      if (seen >= maxTpPerRepo) { cappedTpCount += 1; bucket.cappedTpCount += 1; continue; }
      tpCounts.set(capKey, seen + 1);
    }
    bucket.records.push(rec); bucket.keptCount += 1; kept.push(rec);
  }
  const byRule = {};
  for (const ruleId of [...buckets.keys()].sort()) {
    const b = buckets.get(ruleId);
    if (unattributedHoldout) b.holdoutContaminated = true;
    b.distinctRepos = new Set(b.records.filter((r) => isTpVerdict(r.verdict)).map((r) => r.repoSlug)).size;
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
  for (const r of records) if (r.patternShape) counts.set(r.patternShape, (counts.get(r.patternShape) || 0) + 1);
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
  const globalUnattributed = Number(corpus.unattributedNotChecked || 0);
  const byRule = {};

  for (const ruleId of Object.keys(corpus.byRule).sort()) {
    const bucket = corpus.byRule[ruleId];
    let tp = 0; let fp = 0; let unsure = 0; let verifiedFixes = 0; let unverifiedFixes = 0; let reward = 0;
    const tpRepos = new Set();

    for (const r of bucket.records || []) {
      if (isTpVerdict(r.verdict)) {
        if (r.fixVerified === false) { unverifiedFixes += 1; reward += REWARD_WEIGHTS.notChecked; }
        else { tp += 1; if (r.fixVerified === true) verifiedFixes += 1; reward += REWARD_WEIGHTS.verifiedTp; tpRepos.add(r.repoSlug); }
      } else if (r.verdict === 'false-positive') { fp += 1; reward += REWARD_WEIGHTS.verifiedFp; }
      else if (r.verdict === 'unsure') { unsure += 1; reward += REWARD_WEIGHTS.unsure; }
    }

    const n = tp + fp + unsure;
    const ruleNotChecked = Number(bucket.notChecked || 0) + globalUnattributed;
    byRule[ruleId] = {
      ruleId, requiresPaidModel: false, patternShape: dominantPatternShape(bucket.records || []),
      n, tp, fp, unsure, verifiedFixes, unverifiedFixes, notChecked: ruleNotChecked,
      unverifiedCount: ruleNotChecked + unverifiedFixes, distinctRepos: tpRepos.size,
      cappedTpCount: Number(bucket.cappedTpCount || 0), holdoutRejected: Number(bucket.holdoutRejected || 0),
      holdoutContaminated: Boolean(bucket.holdoutContaminated), reward,
      meanReward: n > 0 ? round4(reward / n) : null, fpRate: n > 0 ? round4(fp / n) : null,
      lowerBound: round4(reconciledLowerBound(tp, n)),
    };
  }

  return {
    ...STAGE0_HEADER, notChecked: Number(corpus.notChecked || 0),
    holdoutContaminated: Boolean(corpus.holdoutContaminated), byRule,
  };
}

function validateGatePolicy(opts = {}) {
  const p = { ...DEFAULT_GATE_POLICY, ...opts };
  if (!Number.isInteger(p.minSamples) || p.minSamples < MIN_JUDGED) throw new RangeError(`evaluateStage0Gate: minSamples must be >= ${MIN_JUDGED}`);
  if (typeof p.minLowerBound !== 'number' || !Number.isFinite(p.minLowerBound) || p.minLowerBound < PROVEN_BOUND || p.minLowerBound > 1) throw new RangeError(`evaluateStage0Gate: minLowerBound must be within [${PROVEN_BOUND}, 1]`);
  if (typeof p.maxFpRate !== 'number' || !Number.isFinite(p.maxFpRate) || p.maxFpRate < 0 || p.maxFpRate > 0.05) throw new RangeError('evaluateStage0Gate: maxFpRate must be within [0, 0.05]');
  if (!Number.isInteger(p.minDistinctRepos) || p.minDistinctRepos < MIN_DISTINCT_REPOS) throw new RangeError(`evaluateStage0Gate: minDistinctRepos must be >= ${MIN_DISTINCT_REPOS}`);
  return p;
}

/** 3. Fail-closed eval gate returning { decision: 'PROMOTE'|'HOLD'|'REJECT', reasons, metrics, thresholds }. */
function evaluateStage0Gate(candidate, opts = {}) {
  const policy = validateGatePolicy(opts);
  if (!candidate || typeof candidate !== 'object' || !isNonEmpty(candidate.ruleId)) {
    return { decision: 'REJECT', reasons: ['invalid candidate object or missing ruleId'], metrics: null, thresholds: policy };
  }
  const tp = Number(candidate.tp || 0); const fp = Number(candidate.fp || 0); const unsure = Number(candidate.unsure || 0);
  const n = candidate.n !== undefined ? Number(candidate.n) : tp + fp + unsure;
  const distinctRepos = Number(candidate.distinctRepos || 0);
  const unverifiedCount = Number(candidate.unverifiedCount != null ? candidate.unverifiedCount : (candidate.notChecked || 0));
  const holdoutContaminated = Boolean(candidate.holdoutContaminated);
  const lowerBound = round4(reconciledLowerBound(tp, n));
  const fpRate = n > 0 ? round4(fp / n) : null;
  const reward = candidate.reward !== undefined ? Number(candidate.reward) : (tp * REWARD_WEIGHTS.verifiedTp + fp * REWARD_WEIGHTS.verifiedFp);
  const metrics = { ruleId: candidate.ruleId, n, tp, fp, unsure, distinctRepos, unverifiedCount, holdoutContaminated, reward, fpRate, lowerBound };

  const reject = []; const hold = [];
  if (holdoutContaminated) reject.push('holdout contamination detected (fail-closed)');
  if (fpRate !== null && fpRate > policy.maxFpRate) reject.push(`fpRate ${fpRate} exceeds ceiling ${policy.maxFpRate}`);
  if (n > 0 && reward < 0) reject.push(`negative outcome reward (${reward})`);
  if (n >= policy.minSamples && (lowerBound === null || lowerBound < policy.minLowerBound)) reject.push(`precision lower bound ${lowerBound} below threshold ${policy.minLowerBound}`);
  if (unverifiedCount > 0) hold.push(`unverified/not-checked items present (${unverifiedCount}); three-state honesty forbids pass`);
  if (n < policy.minSamples) hold.push(`insufficient samples: ${n} < ${policy.minSamples}`);
  if (distinctRepos < policy.minDistinctRepos) hold.push(`insufficient distinct repos: ${distinctRepos} < ${policy.minDistinctRepos}`);
  if (n < policy.minSamples && (lowerBound === null || lowerBound < policy.minLowerBound)) hold.push(`precision lower bound ${lowerBound} below threshold ${policy.minLowerBound}`);
  const decision = reject.length > 0 ? 'REJECT' : hold.length > 0 ? 'HOLD' : 'PROMOTE';
  return { decision, reasons: [...reject, ...hold], metrics, thresholds: policy };
}

/** 4. Deterministic distillation: emits a candidate rule manifest ONLY for a verified PROMOTE verdict. */
function distillCandidateRule(candidate, gateResult) {
  if (!candidate || typeof candidate !== 'object' || !isNonEmpty(candidate.ruleId)) throw new TypeError('distillCandidateRule: candidate with ruleId is required');
  if (!gateResult || typeof gateResult !== 'object' || gateResult.decision !== 'PROMOTE') {
    throw new Error(`distillCandidateRule: refusing to distill non-PROMOTE verdict (${(gateResult && gateResult.decision) || 'MISSING'})`);
  }
  const recheck = evaluateStage0Gate(candidate, gateResult.thresholds || {});
  if (recheck.decision !== 'PROMOTE') throw new Error(`distillCandidateRule: candidate failed fail-closed recheck (${recheck.decision}: ${recheck.reasons.join('; ')})`);
  const ruleId = candidate.ruleId.trim();
  const patternShape = isNonEmpty(candidate.patternShape) ? candidate.patternShape.trim() : null;
  const manifestDigest = crypto.createHash('sha256').update(JSON.stringify({ ...STAGE0_HEADER, ruleId, patternShape, metrics: recheck.metrics })).digest('hex');
  return { ...STAGE0_HEADER, ruleId, patternShape, manifestDigest, metrics: recheck.metrics, gate: { decision: recheck.decision, reasons: [], thresholds: recheck.thresholds } };
}

/** End-to-end deterministic Stage 0 pipeline (zero paid model calls). */
function runStage0Pipeline(records, opts = {}) {
  const corpus = ingestOutcomeCorpus(records, opts);
  const scores = scoreOutcomeRewards(corpus);
  const gates = {}; const distilled = {};
  for (const ruleId of Object.keys(scores.byRule).sort()) {
    const candidate = scores.byRule[ruleId];
    const gate = evaluateStage0Gate(candidate, opts.gatePolicy || {});
    gates[ruleId] = gate;
    if (gate.decision === 'PROMOTE') distilled[ruleId] = distillCandidateRule(candidate, gate);
  }
  return { ...STAGE0_HEADER, corpus, scores, gates, distilled };
}

module.exports = {
  STAGE0_SCHEMA_VERSION, STAGE0_NAME, DEFAULT_MAX_TP_PER_REPO, REWARD_WEIGHTS, DEFAULT_GATE_POLICY,
  ingestOutcomeCorpus, scoreOutcomeRewards, evaluateStage0Gate, distillCandidateRule, runStage0Pipeline,
};
