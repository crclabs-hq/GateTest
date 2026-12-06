'use strict';
/**
 * ADR-025 finding-label loop (GT-F.223): verifies signed per-merged-PR label batches,
 * aggregates demote-only field precision with org-floor and protected-family guards,
 * and builds a deterministic false-positive control-pair fix queue.
 */

const crypto = require('crypto');
const { wilsonLowerBound, protectedFamilyFor, PROVEN_BOUND } = require('./rule-standing');
const { knownMarker } = require('./finding-labels-contract');
const { FINDING_ID_RE } = require('./finding-label-id');

const REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const RULE_ID_RE = /^\S{1,200}$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const VALID_VERDICTS = new Set(['tp', 'fp', 'unsure']);
const MAX_BATCH_LABELS = 500;
const MAX_SAMPLE_EVIDENCE = 3;

const round4 = (n) => (n === null ? null : Math.round(n * 10000) / 10000);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function signLabelBatch(payload, secret) {
  if (!isPlainObject(payload) || typeof secret !== 'string' || !secret) {
    throw new Error('signLabelBatch requires a payload object and non-empty secret');
  }
  const body = { ...payload };
  delete body.signature;
  const mac = crypto.createHmac('sha256', secret).update(canonicalJson(body)).digest('hex');
  return { ...body, signature: `sha256=${mac}` };
}

function validateLabelEntry(entry, index) {
  const errs = [];
  const at = `labels[${index}]`;
  if (!isPlainObject(entry)) return [`${at}: must be an object`];
  const ruleId = entry.ruleId !== undefined ? entry.ruleId : entry.rule;
  const verdict = entry.verdict !== undefined ? entry.verdict : entry.label;
  if (typeof entry.findingId !== 'string' || !FINDING_ID_RE.test(entry.findingId)) errs.push(`${at}.findingId: invalid`);
  if (typeof ruleId !== 'string' || !RULE_ID_RE.test(ruleId)) errs.push(`${at}.ruleId: invalid`);
  if (!VALID_VERDICTS.has(verdict)) errs.push(`${at}.verdict: must be tp, fp, or unsure`);
  if (typeof entry.evidence !== 'string' || !entry.evidence.trim() || entry.evidence.length > 120) {
    errs.push(`${at}.evidence: non-empty string required`);
  } else {
    const ev = entry.evidence;
    const isFix = ev.startsWith('fix-');
    const isShield = ev === 'gatetestignore' || ev === 'error-ok' || ev.startsWith('inline-marker:');
    if ((verdict === 'tp' && isShield) || (verdict === 'fp' && isFix)) errs.push(`${at}.evidence: pairing mismatch`);
    if (ev.startsWith('inline-marker:') && !knownMarker(ev.slice('inline-marker:'.length))) {
      errs.push(`${at}.evidence: unknown inline marker`);
    }
  }
  if (typeof entry.orgId !== 'string' || !entry.orgId.trim() || entry.orgId.length > 100) {
    errs.push(`${at}.orgId: non-empty orgId required`);
  }
  return errs;
}

function validateAndNormalizeBatch(payload) {
  if (!isPlainObject(payload)) return { errors: ['batch: must be an object'], normalized: null };
  const errors = [];
  const repo = payload.repo !== undefined ? payload.repo : payload.repository;
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) errors.push('repo: must match owner/name');
  if (!Number.isInteger(payload.prNumber) || payload.prNumber < 1) errors.push('prNumber: must be integer >= 1');
  if (typeof payload.mergeSha !== 'string' || !SHA_RE.test(payload.mergeSha)) errors.push('mergeSha: 40-char hex required');
  if (!Array.isArray(payload.labels) || payload.labels.length < 1 || payload.labels.length > MAX_BATCH_LABELS) {
    errors.push(`labels: array of 1..${MAX_BATCH_LABELS} items required`);
  } else {
    payload.labels.forEach((entry, idx) => errors.push(...validateLabelEntry(entry, idx)));
  }
  if (errors.length > 0) return { errors, normalized: null };
  const labels = payload.labels.map((e) => ({
    findingId: e.findingId,
    ruleId: e.ruleId !== undefined ? e.ruleId : e.rule,
    verdict: e.verdict !== undefined ? e.verdict : e.label,
    evidence: e.evidence.trim(),
    orgId: e.orgId.trim().toLowerCase(),
    ...(e.module ? { module: String(e.module) } : {}),
    ...(e.cls ? { cls: String(e.cls) } : {}),
  }));
  return { errors: [], normalized: { repo, prNumber: payload.prNumber, mergeSha: payload.mergeSha, labels, verified: true } };
}

function checkSignature(canonicalPayload, signature, { secret, verifyHmac }) {
  if (typeof signature !== 'string' || !signature.trim()) return { ok: false, reason: 'missing_signature' };
  if (typeof verifyHmac === 'function') {
    try {
      return verifyHmac(canonicalPayload, signature, secret)
        ? { ok: true, reason: null }
        : { ok: false, reason: 'invalid_signature' };
    } catch (err) {
      return { ok: false, reason: `signature_verifier_error:${err && err.message ? err.message : 'failed'}` };
    }
  }
  if (typeof secret !== 'string' || !secret) return { ok: false, reason: 'missing_secret' };
  const rawSig = signature.startsWith('sha256=') ? signature.slice(7) : signature;
  if (!HEX64_RE.test(rawSig)) return { ok: false, reason: 'malformed_signature' };
  const expected = crypto.createHmac('sha256', secret).update(canonicalPayload).digest('hex');
  return safeEqualString(expected, rawSig.toLowerCase()) ? { ok: true, reason: null } : { ok: false, reason: 'invalid_signature' };
}

function verifySignedLabelBatch(batch, opts = {}) {
  if (!isPlainObject(batch)) {
    return { ok: false, valid: false, status: 'rejected', reason: 'malformed_batch', errors: ['batch: must be an object'], batch: null };
  }
  const sig = opts.signature !== undefined ? opts.signature : batch.signature;
  const payload = { ...batch };
  delete payload.signature;
  const sigResult = checkSignature(canonicalJson(payload), sig, opts);
  if (!sigResult.ok) {
    return { ok: false, valid: false, status: 'rejected', reason: sigResult.reason, errors: [sigResult.reason], batch: null };
  }
  const { errors, normalized } = validateAndNormalizeBatch(payload);
  if (errors.length > 0) {
    return { ok: false, valid: false, status: 'rejected', reason: 'malformed_entries', errors, batch: null };
  }
  return { ok: true, valid: true, status: 'verified', reason: null, errors: [], batch: normalized };
}

function unwrapVerifiedBatches(verifiedBatches) {
  if (!Array.isArray(verifiedBatches)) return null;
  const out = [];
  for (const item of verifiedBatches) {
    if (!isPlainObject(item) || item.ok === false || item.valid === false || item.status === 'rejected') return null;
    const candidate = isPlainObject(item.batch) ? item.batch : item;
    const { errors, normalized } = validateAndNormalizeBatch(candidate);
    if (errors.length > 0 || !normalized) return null;
    out.push(normalized);
  }
  return out;
}

function decideStandingAction(metrics, { minSample, minDistinctOrgs, wilsonBar, protectedHumanQueueOnly = false }) {
  const family = protectedFamilyFor({ module: metrics.module, rule: metrics.ruleId, cls: metrics.cls });
  const floor = family ? 'warning' : 'advisory';
  if (metrics.judgedN < minSample) {
    return { action: 'no_change', recommendedStanding: null, protectedFamily: family, demotionFloor: floor, reason: 'sample_below_floor' };
  }
  if (metrics.wilsonLower95 === null || metrics.wilsonLower95 >= wilsonBar) {
    return { action: 'no_change', recommendedStanding: null, protectedFamily: family, demotionFloor: floor, reason: 'precision_meets_bar_demote_only' };
  }
  if (family && protectedHumanQueueOnly) {
    return { action: 'queue_human_review', recommendedStanding: null, protectedFamily: family, demotionFloor: floor, reason: `protected_family_human_queue_only:${family}` };
  }
  if (metrics.distinctOrgs < minDistinctOrgs) {
    return { action: 'hold_org_floor_unmet', recommendedStanding: null, protectedFamily: family, demotionFloor: floor, reason: `org_floor_unmet(${metrics.distinctOrgs}<${minDistinctOrgs})` };
  }
  if (family) {
    return { action: 'demote_to_warning', recommendedStanding: 'warning', protectedFamily: family, demotionFloor: 'warning', reason: `protected_family_floor:${family}` };
  }
  return { action: 'demote_to_advisory', recommendedStanding: 'advisory', protectedFamily: null, demotionFloor: 'advisory', reason: 'field_precision_below_bar' };
}

function aggregateFieldPrecision(verifiedBatches, opts = {}) {
  const minSample = opts.minSample !== undefined ? opts.minSample : 10;
  const minDistinctOrgs = opts.minDistinctOrgs !== undefined ? opts.minDistinctOrgs : 5;
  const wilsonBar = opts.wilsonBar !== undefined ? opts.wilsonBar : PROVEN_BOUND;
  const maxPerRepoPerRule = opts.maxPerRepoPerRule !== undefined ? opts.maxPerRepoPerRule : null;
  const protectedHumanQueueOnly = opts.protectedHumanQueueOnly === true;
  const batches = unwrapVerifiedBatches(verifiedBatches);
  const badCap = maxPerRepoPerRule !== null && (!Number.isInteger(maxPerRepoPerRule) || maxPerRepoPerRule < 1);
  if (!batches || badCap || !(minSample >= 1) || !(minDistinctOrgs >= 1) || !(wilsonBar > 0 && wilsonBar <= 1)) {
    return { status: 'not_checked', reason: 'invalid_or_unverified_batches', rules: [], summary: { totalRules: 0, demoteRecommended: 0, heldOrgFloor: 0, protectedCapped: 0 } };
  }
  const byRule = new Map();
  const seen = new Set();
  const repoRuleCounts = new Map();
  for (const b of batches) {
    const repoKey = String(b.repo || '').toLowerCase();
    for (const l of b.labels) {
      const dedupKey = `${l.findingId}\u0000${l.evidence}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      if (!byRule.has(l.ruleId)) {
        byRule.set(l.ruleId, { ruleId: l.ruleId, tp: 0, fp: 0, unsure: 0, cappedLabels: 0, orgs: new Set(), module: l.module || null, cls: l.cls || null });
      }
      const acc = byRule.get(l.ruleId);
      if (maxPerRepoPerRule !== null) {
        const capKey = `${repoKey}\u0000${l.ruleId}`;
        const prev = repoRuleCounts.get(capKey) || 0;
        if (prev >= maxPerRepoPerRule) {
          acc.cappedLabels += 1;
          continue;
        }
        repoRuleCounts.set(capKey, prev + 1);
      }
      acc[l.verdict] += 1;
      acc.orgs.add(l.orgId);
      if (!acc.module && l.module) acc.module = l.module;
      if (!acc.cls && l.cls) acc.cls = l.cls;
    }
  }
  const rules = [...byRule.values()].sort((a, b) => a.ruleId.localeCompare(b.ruleId)).map((acc) => {
    const judgedN = acc.tp + acc.fp + acc.unsure;
    const distinctOrgs = acc.orgs.size;
    const fieldPrecision = judgedN > 0 ? round4(acc.tp / judgedN) : null;
    const wilsonLower95 = round4(wilsonLowerBound(acc.tp, judgedN));
    const decision = decideStandingAction(
      { ruleId: acc.ruleId, module: acc.module, cls: acc.cls, judgedN, distinctOrgs, wilsonLower95 },
      { minSample, minDistinctOrgs, wilsonBar, protectedHumanQueueOnly },
    );
    return {
      ruleId: acc.ruleId,
      tp: acc.tp,
      fp: acc.fp,
      unsure: acc.unsure,
      judgedN,
      distinctOrgs,
      fieldPrecision,
      wilsonLower95,
      ...(maxPerRepoPerRule !== null ? { cappedLabels: acc.cappedLabels } : {}),
      ...decision,
    };
  });
  const summary = {
    totalRules: rules.length,
    demoteRecommended: rules.filter((r) => r.action === 'demote_to_advisory' || r.action === 'demote_to_warning').length,
    heldOrgFloor: rules.filter((r) => r.action === 'hold_org_floor_unmet').length,
    protectedCapped: rules.filter((r) => r.action === 'demote_to_warning' || r.action === 'queue_human_review').length,
    ...(protectedHumanQueueOnly ? { humanQueueOnly: rules.filter((r) => r.action === 'queue_human_review').length } : {}),
  };
  return { status: 'ok', thresholds: { minSample, minDistinctOrgs, wilsonBar, ...(maxPerRepoPerRule !== null ? { maxPerRepoPerRule } : {}) }, rules, summary };
}

function classifyEvidence(evidence) {
  const raw = String(evidence || '').trim();
  if (raw === 'error-ok') return 'inline-marker:error-ok';
  if (raw === 'gatetestignore' || raw.startsWith('inline-marker:')) return raw;
  return raw.toLowerCase().replace(/\s+/g, '-').slice(0, 80);
}

function buildFalsePositiveFixQueue(verifiedBatches, opts = {}) {
  const minFpCount = opts.minFpCount !== undefined ? opts.minFpCount : 2;
  const batches = unwrapVerifiedBatches(verifiedBatches);
  if (!batches || !Number.isInteger(minFpCount) || minFpCount < 1) {
    return { status: 'not_checked', reason: 'invalid_or_unverified_batches', minFpCount, queue: [] };
  }
  const groups = new Map();
  const seen = new Set();
  for (const b of batches) {
    for (const l of b.labels) {
      if (l.verdict !== 'fp') continue;
      const dedupKey = `${l.findingId}\u0000${l.evidence}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      const evidenceClass = classifyEvidence(l.evidence);
      const key = `${l.ruleId}\u0000${evidenceClass}`;
      if (!groups.has(key)) groups.set(key, { ruleId: l.ruleId, evidenceClass, fpCount: 0, repos: new Set(), samples: new Set() });
      const g = groups.get(key);
      g.fpCount += 1;
      g.repos.add(b.repo);
      if (g.samples.size < MAX_SAMPLE_EVIDENCE) g.samples.add(l.evidence);
    }
  }
  const queue = [...groups.values()]
    .filter((g) => g.fpCount >= minFpCount)
    .map((g) => ({ ruleId: g.ruleId, evidenceClass: g.evidenceClass, fpCount: g.fpCount, distinctRepos: g.repos.size, sampleEvidence: [...g.samples].sort() }))
    .sort((a, b) => (b.fpCount - a.fpCount) || (b.distinctRepos - a.distinctRepos) || a.ruleId.localeCompare(b.ruleId) || a.evidenceClass.localeCompare(b.evidenceClass));
  return { status: 'ok', minFpCount, totalQueued: queue.length, queue };
}

function lookupMinted(mintedFindings, findingId) {
  if (!mintedFindings) return null;
  if (mintedFindings instanceof Map) return mintedFindings.get(findingId) || null;
  if (isPlainObject(mintedFindings) && Object.prototype.hasOwnProperty.call(mintedFindings, findingId)) {
    return mintedFindings[findingId];
  }
  return null;
}

function ingestSignedLabelBatches(rawBatches, opts = {}) {
  if (!Array.isArray(rawBatches) || rawBatches.length === 0) {
    return {
      status: 'not_checked',
      reason: 'no_batches_provided',
      accepted: 0,
      duplicate: 0,
      rejected: 0,
      rejectedBatches: [],
      rejectedLabels: [],
      precision: null,
      fixQueue: null,
    };
  }
  const hasMinted = opts.mintedFindings !== undefined && opts.mintedFindings !== null;
  const seen = new Set();
  const acceptedBatches = [];
  const rejectedBatches = [];
  const rejectedLabels = [];
  let accepted = 0;
  let duplicate = 0;

  rawBatches.forEach((raw, idx) => {
    const verified = verifySignedLabelBatch(raw, { secret: opts.secret, verifyHmac: opts.verifyHmac });
    if (!verified.ok) {
      rejectedBatches.push({ index: idx, reason: verified.reason, errors: verified.errors });
      return;
    }
    const keptLabels = [];
    for (const label of verified.batch.labels) {
      if (hasMinted) {
        const minted = lookupMinted(opts.mintedFindings, label.findingId);
        if (!minted || typeof minted !== 'object') {
          rejectedLabels.push({ batchIndex: idx, findingId: label.findingId, reason: 'unknown_finding_id' });
          continue;
        }
        const mintedRepo = String(minted.repo || minted.repository || '').trim().toLowerCase();
        if (!mintedRepo || mintedRepo !== verified.batch.repo.toLowerCase()) {
          rejectedLabels.push({
            batchIndex: idx,
            findingId: label.findingId,
            reason: mintedRepo ? 'cross_repo_finding_id' : 'missing_minted_repo',
          });
          continue;
        }
        const mintedRule = typeof minted.rule === 'string' && minted.rule.trim()
          ? minted.rule.trim()
          : (typeof minted.ruleId === 'string' && minted.ruleId.trim() ? minted.ruleId.trim() : '');
        if (!mintedRule || mintedRule !== label.ruleId) {
          rejectedLabels.push({
            batchIndex: idx,
            findingId: label.findingId,
            reason: mintedRule ? 'rule_mismatch' : 'missing_minted_rule',
          });
          continue;
        }
      }
      const dedupKey = `${label.findingId}\u0000${label.evidence}`;
      if (seen.has(dedupKey)) {
        duplicate += 1;
        continue;
      }
      seen.add(dedupKey);
      accepted += 1;
      keptLabels.push(label);
    }
    if (keptLabels.length > 0) {
      acceptedBatches.push({ ...verified.batch, labels: keptLabels });
    }
  });

  const rejected = rejectedBatches.length + rejectedLabels.length;
  const precision = aggregateFieldPrecision(acceptedBatches, {
    minSample: opts.minSample,
    minDistinctOrgs: opts.minDistinctOrgs,
    wilsonBar: opts.wilsonBar,
    maxPerRepoPerRule: opts.maxPerRepoPerRule,
    protectedHumanQueueOnly: opts.protectedHumanQueueOnly,
  });
  const fixQueue = buildFalsePositiveFixQueue(acceptedBatches, { minFpCount: opts.minFpCount });
  const status = rejected > 0 ? 'rejected' : 'ok';
  return { status, accepted, duplicate, rejected, rejectedBatches, rejectedLabels, precision, fixQueue };
}

module.exports = {
  canonicalJson, signLabelBatch, verifySignedLabelBatch,
  aggregateFieldPrecision, buildFalsePositiveFixQueue, classifyEvidence,
  ingestSignedLabelBatches,
};
