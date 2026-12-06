'use strict';
/**
 * Applies field-measured demotions (the Fifty, move 08) and GT-S.16
 * telemetry-poisoning guards (Doctrine 16) to a finding's severity:
 *   - A rule silenced above the retirement rate with sufficient findings
 *     across at least MIN_DISTINCT_ORGS distinct organizations can be demoted
 *     from error to warning.
 *   - Telemetry can ONLY demote, never promote.
 *   - Protected security families (secrets, supply-chain, injection) can
 *     NEVER be demoted below 'warning'.
 *
 * One definition, imported once — src/core/runner.js's `addCheck`, the single
 * place every module's severity is finalised. Loading is defensive: a missing,
 * empty, or malformed file means zero demotions, never a thrown error.
 */

const fs = require('fs');
const path = require('path');
const { classRuleId, isPooledClass } = require('./rule-identity');
const { PROTECTED_FAMILIES, protectedFamilyFor } = require('./rule-standing');

const DEFAULT_PATH = path.join(__dirname, '..', '..', 'data', 'rule-demotions.json');
const MIN_DISTINCT_ORGS = 5;
const MIN_SILENCED_RATE = 0.2;
const MIN_FINDINGS_FLOOR = 50;
const PROTECTED_DEMOTION_FAMILIES = Object.freeze(Object.keys(PROTECTED_FAMILIES));

const SEVERITY_RANK = Object.freeze({ error: 3, warning: 2, info: 1, not_checked: 0, off: 0, disabled: 0 });
const SEVERITY_ALIAS = Object.freeze({ blocking: 'error', advisory: 'warning', 'not-checked': 'not_checked' });

const PROTECTED_LEAD_FAMILY = Object.freeze({
  secrets: 'secrets', secret: 'secrets', secretrotation: 'secrets', credentials: 'secrets',
  supplychain: 'supply-chain', dependencies: 'supply-chain', dependency: 'supply-chain',
  sbom: 'supply-chain', cvefeed: 'supply-chain', lockfile: 'supply-chain',
  injection: 'injection', sqlinjection: 'injection', sqli: 'injection', xss: 'injection',
  ssrf: 'injection', xxe: 'injection', commandinjection: 'injection', cmdinjection: 'injection',
  nosqlinjection: 'injection', ldapinjection: 'injection', pathtraversal: 'injection',
  authbypass: 'injection', promptinjection: 'injection', promptsafety: 'injection',
  crossfiletaint: 'injection', rce: 'injection', ssti: 'injection',
});

let _cache = null;
let _cachedPath = null;

function _load(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const data = JSON.parse(raw);
    const demotions = (data && typeof data === 'object' && data.demotions && typeof data.demotions === 'object')
      ? data.demotions
      : {};
    return {
      demotions,
      generatedAt: (data && data.generatedAt) || null,
      status: (data && data.status) || 'ok',
    };
  } catch {
    return { demotions: {}, generatedAt: null, status: 'unavailable' };
  }
}

/** Loaded demotion table, cached per file path. */
function loadDemotions(filePath = DEFAULT_PATH) {
  if (_cache && _cachedPath === filePath) return _cache;
  _cache = _load(filePath);
  _cachedPath = filePath;
  return _cache;
}

/** Test-only: clears the cache so a rewritten fixture file is re-read. */
function _resetCache() {
  _cache = null;
  _cachedPath = null;
}

function normalizeSeverity(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  const canonical = SEVERITY_ALIAS[key] || key;
  return Object.prototype.hasOwnProperty.call(SEVERITY_RANK, canonical) ? canonical : null;
}

function normalizeToken(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function nonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function countOrgCollection(collection) {
  const unique = new Set();
  for (const item of collection) {
    if (typeof item === 'string' && item.trim().length > 0) unique.add(item.trim());
    else if (typeof item === 'number' && Number.isFinite(item)) unique.add(String(item));
  }
  return unique.size;
}

function resolveDistinctOrgs(entry) {
  if (!entry || typeof entry !== 'object') return { present: false, count: 0 };
  for (const field of ['distinctOrgs', 'orgCount', 'orgs', 'orgIds']) {
    if (!Object.prototype.hasOwnProperty.call(entry, field)) continue;
    const val = entry[field];
    if (Array.isArray(val) || val instanceof Set) return { present: true, count: countOrgCollection(val) };
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return { present: true, count: Math.floor(val) };
    return { present: true, count: 0 };
  }
  return { present: false, count: 0 };
}

/**
 * Returns the canonical protected security family ('secrets' | 'supply-chain' | 'injection')
 * for a rule id / module / defect class, or null if not protected.
 */
function getProtectedSecurityFamily(ruleId, opts = {}) {
  if (opts && typeof opts.family === 'string') {
    const raw = opts.family.trim().toLowerCase();
    if (PROTECTED_DEMOTION_FAMILIES.includes(raw)) return raw;
    const mapped = PROTECTED_LEAD_FAMILY[normalizeToken(raw)];
    if (mapped) return mapped;
  }
  const lead = String(ruleId || '').split(':')[0];
  const fromStanding = protectedFamilyFor({
    module: (opts && opts.module) || lead,
    rule: ruleId,
    cls: opts && opts.cls,
  });
  if (fromStanding) return fromStanding;
  return PROTECTED_LEAD_FAMILY[normalizeToken(lead)]
    || PROTECTED_LEAD_FAMILY[normalizeToken(opts && opts.module)]
    || null;
}

/** True when the rule belongs to a protected security family (never demoted below warning). */
function isProtectedSecurityFamily(ruleId, opts = {}) {
  return getProtectedSecurityFamily(ruleId, opts) !== null;
}

function resolveTelemetryMetrics(input) {
  const silences = nonNegativeNumber(input.silences) ?? nonNegativeNumber(input.silenced);
  const fired = nonNegativeNumber(input.fired);
  const explicitSample = nonNegativeNumber(input.sampleSize);
  const sampleSize = explicitSample !== null
    ? explicitSample
    : (silences !== null ? silences + (fired ?? 0) : null);
  const explicitRate = typeof input.silencedRate === 'number' && Number.isFinite(input.silencedRate)
    ? input.silencedRate
    : null;
  const silencedRate = explicitRate !== null
    ? explicitRate
    : (silences !== null && sampleSize !== null && sampleSize > 0 ? silences / sampleSize : null);
  return { sampleSize, silencedRate };
}

function resolveGuardThresholds(opts = {}) {
  return {
    minDistinctOrgs: Number.isInteger(opts.minDistinctOrgs) && opts.minDistinctOrgs >= 1 ? opts.minDistinctOrgs : MIN_DISTINCT_ORGS,
    minSilencedRate: typeof opts.minSilencedRate === 'number' && Number.isFinite(opts.minSilencedRate) ? opts.minSilencedRate : MIN_SILENCED_RATE,
    minSampleSize: Number.isInteger(opts.minSampleSize) && opts.minSampleSize >= 0 ? opts.minSampleSize : MIN_FINDINGS_FLOOR,
  };
}

/**
 * Pure GT-S.16 telemetry demotion evaluator enforcing:
 *   1. Demote-only invariant (telemetry can never promote upward).
 *   2. Distinct-org floor (at least MIN_DISTINCT_ORGS independent orgs).
 *   3. Sample-size and silenced-rate thresholds.
 *   4. Protected-family ceiling (secrets, supply-chain, injection never below 'warning').
 */
function evaluateTelemetryDemotion(input, opts = {}) {
  const { minDistinctOrgs, minSilencedRate, minSampleSize } = resolveGuardThresholds(opts);
  const base = (overrides) => ({ allowed: false, demoted: false, clamped: false, minDistinctOrgs, ...overrides });
  if (!input || typeof input !== 'object') {
    return base({ severity: 'error', from: 'error', to: 'error', reason: 'invalid_input', protectedFamily: null, distinctOrgs: 0 });
  }
  const currentSeverity = normalizeSeverity(input.currentSeverity ?? input.from ?? 'error');
  const targetSeverity = normalizeSeverity(input.targetSeverity ?? input.to ?? 'warning');
  const ruleId = typeof input.ruleId === 'string' ? input.ruleId : (typeof input.id === 'string' ? input.id : '');
  const protectedFamily = getProtectedSecurityFamily(ruleId, input);
  const distinctOrgs = resolveDistinctOrgs(input).count;
  const keep = (reason, extra = {}) => base({
    severity: currentSeverity || 'error', from: currentSeverity || 'error', to: currentSeverity || 'error',
    reason, protectedFamily, distinctOrgs, ...extra,
  });

  if (!currentSeverity || !targetSeverity) return keep('invalid_severity');
  if (!ruleId) return keep('invalid_rule_id');
  if (isPooledClass(ruleId)) return keep('pooled_class');
  if (SEVERITY_RANK[targetSeverity] > SEVERITY_RANK[currentSeverity]) return keep('promotion_forbidden');
  if (distinctOrgs < minDistinctOrgs) return keep('org_floor_unmet');

  const { sampleSize, silencedRate } = resolveTelemetryMetrics(input);
  if (sampleSize !== null && sampleSize < minSampleSize) return keep('sample_size_below_floor', { sampleSize, silencedRate });
  if (silencedRate === null || silencedRate <= minSilencedRate) return keep('silenced_rate_below_threshold', { sampleSize, silencedRate });

  if (protectedFamily && SEVERITY_RANK[targetSeverity] < SEVERITY_RANK.warning) {
    if (SEVERITY_RANK[currentSeverity] <= SEVERITY_RANK.warning) return keep('protected_family_floor', { clamped: true, sampleSize, silencedRate });
    return base({
      allowed: true, demoted: true, clamped: true, severity: 'warning', from: currentSeverity, to: 'warning',
      reason: 'protected_family_floor', protectedFamily, distinctOrgs, sampleSize, silencedRate,
    });
  }
  if (SEVERITY_RANK[targetSeverity] === SEVERITY_RANK[currentSeverity]) return keep('no_change', { sampleSize, silencedRate });
  return base({
    allowed: true, demoted: true, clamped: false, severity: targetSeverity, from: currentSeverity, to: targetSeverity,
    reason: 'demoted', protectedFamily, distinctOrgs, sampleSize, silencedRate,
  });
}

/**
 * Demotes one rule's severity if it is on the active list and clears all
 * telemetry-poisoning guards. Only 'error' -> 'warning' transitions are ever
 * applied; promotions, sub-warning protected targets, pooled classes, and
 * entries below the distinct-org floor are refused.
 */
function applyDemotion(ruleId, severity, opts = {}) {
  if (!ruleId) return { severity, demotion: null };
  const table = opts.demotions || loadDemotions(opts.demotionsPath).demotions;
  const key = [ruleId, classRuleId(ruleId)].find((id) => id && !isPooledClass(id) && table && table[id]);
  const entry = key && table[key];
  if (!entry) return { severity, demotion: null };

  const curSev = normalizeSeverity(severity);
  const targetSev = normalizeSeverity(entry.to);
  if (curSev && targetSev && SEVERITY_RANK[targetSev] > SEVERITY_RANK[curSev]) {
    return { severity, demotion: null, reason: 'promotion_forbidden' };
  }
  if (severity !== 'error') return { severity, demotion: null };

  const protectedFamily = getProtectedSecurityFamily(ruleId, {
    module: opts.module, cls: opts.cls, family: entry.protectedFamily,
  });
  if (protectedFamily && targetSev && SEVERITY_RANK[targetSev] < SEVERITY_RANK.warning) {
    return { severity, demotion: null, reason: 'protected_family_floor' };
  }
  if (entry.to !== 'warning') return { severity, demotion: null };

  const orgInfo = resolveDistinctOrgs(entry);
  const minDistinctOrgs = Number.isInteger(opts.minDistinctOrgs) && opts.minDistinctOrgs >= 1
    ? opts.minDistinctOrgs
    : MIN_DISTINCT_ORGS;
  const enforceOrgs = Boolean(opts.requireOrgProvenance)
    || orgInfo.present
    || Object.prototype.hasOwnProperty.call(entry, 'silences')
    || Object.prototype.hasOwnProperty.call(entry, 'silenced');
  if (enforceOrgs && orgInfo.count < minDistinctOrgs) {
    return { severity, demotion: null, reason: 'org_floor_unmet' };
  }

  const demotion = {
    from: entry.from || severity,
    to: entry.to,
    reason: entry.reason || 'field silence data',
    silencedRate: entry.silencedRate,
    sampleSize: entry.sampleSize,
  };
  if (orgInfo.present) demotion.distinctOrgs = orgInfo.count;
  if (protectedFamily) demotion.protectedFamily = protectedFamily;
  return { severity: entry.to, demotion };
}

/** How many rules are on the active demotion list right now — the one CLI line. */
function activeDemotionCount(filePath = DEFAULT_PATH) {
  const { demotions } = loadDemotions(filePath);
  return Object.keys(demotions).length;
}

module.exports = {
  loadDemotions,
  applyDemotion,
  activeDemotionCount,
  evaluateTelemetryDemotion,
  getProtectedSecurityFamily,
  isProtectedSecurityFamily,
  MIN_DISTINCT_ORGS,
  PROTECTED_DEMOTION_FAMILIES,
  _resetCache,
  DEFAULT_PATH,
};
