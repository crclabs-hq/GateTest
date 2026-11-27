'use strict';

/**
 * Declarative Enterprise Policy-as-Code & Monotonic Org Policy Engine.
 * Enforces fail-closed schema validation, monotonic Org->Repo inheritance
 * (tighten-only), 4-state compliance evaluation, and O_NOFOLLOW file loading.
 */

const fs = require('node:fs');
const path = require('node:path');

const POLICY_SCHEMA_VERSION = '1.0.0';
const MAX_POLICY_BYTES = 256 * 1024;
const MAX_LIST_ITEMS = 256;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

const VALID_TIERS = new Set(['tier-0-critical', 'tier-1-prod', 'tier-2-internal']);
const TIER_STRICTNESS = Object.freeze({ 'tier-0-critical': 3, 'tier-1-prod': 2, 'tier-2-internal': 1 });
const VALID_NOT_CHECKED_ACTIONS = new Set(['block', 'warn']);
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_POLICY_KEYS = new Set([
  'schemaVersion', 'orgId', 'tier', 'minStandingBound', 'maxFpRate', 'requireAttestation',
  'allowedSignerKeyIds', 'forbiddenLicenseCategories', 'forbiddenRuleIds', 'requiredProvers',
  'notCheckedAction', 'maxBaselineTtlDays', 'zeroEgress',
]);
const LIST_FIELDS = [
  ['allowedSignerKeyIds', 'INVALID_ALLOWED_SIGNERS'],
  ['forbiddenLicenseCategories', 'INVALID_FORBIDDEN_LICENSES'],
  ['forbiddenRuleIds', 'INVALID_FORBIDDEN_RULES'],
  ['requiredProvers', 'INVALID_REQUIRED_PROVERS'],
];
const MONOTONIC_SETS = [
  ['forbiddenLicenseCategories', 'WEAKEN_FORBIDDEN_LICENSES'],
  ['forbiddenRuleIds', 'WEAKEN_FORBIDDEN_RULES'],
  ['requiredProvers', 'WEAKEN_REQUIRED_PROVERS'],
];
const ORG_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const DEFAULT_ENTERPRISE_POLICY = Object.freeze({
  schemaVersion: POLICY_SCHEMA_VERSION, orgId: 'default-enterprise', tier: 'tier-1-prod',
  minStandingBound: 0.95, maxFpRate: 0.05, requireAttestation: true,
  allowedSignerKeyIds: Object.freeze([]), forbiddenLicenseCategories: Object.freeze(['strong-copyleft']),
  forbiddenRuleIds: Object.freeze([]), requiredProvers: Object.freeze(['cfg-taint', 'ast-php', 'ast-python']),
  notCheckedAction: 'block', maxBaselineTtlDays: 30, zeroEgress: true,
});

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function findPrototypePollutionKey(value, seen = new Set(), prefix = '') {
  if (!value || typeof value !== 'object' || seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findPrototypePollutionKey(value[i], seen, `${prefix}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return prefix || '<non-plain-prototype>';
  for (const key of Object.getOwnPropertyNames(value)) {
    const next = prefix ? `${prefix}.${key}` : key;
    if (FORBIDDEN_PROTO_KEYS.has(key)) return next;
    const hit = findPrototypePollutionKey(value[key], seen, next);
    if (hit) return hit;
  }
  return null;
}

function validateStringList(list, field, errors, code) {
  if (!Array.isArray(list)) {
    errors.push({ field, code, message: `${field} must be an array of non-empty strings` });
    return null;
  }
  if (list.length > MAX_LIST_ITEMS) {
    errors.push({ field, code, message: `${field} exceeds maximum length of ${MAX_LIST_ITEMS}` });
    return null;
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < list.length; i += 1) {
    if (typeof list[i] !== 'string' || list[i].trim().length === 0) {
      errors.push({ field, code, message: `${field}[${i}] must be a non-empty string` });
      return null;
    }
    const item = list[i].trim();
    if (!seen.has(item)) { seen.add(item); out.push(item); }
  }
  return out;
}

function freezePolicy(p) {
  return Object.freeze({
    schemaVersion: p.schemaVersion, orgId: p.orgId, tier: p.tier,
    minStandingBound: p.minStandingBound, maxFpRate: p.maxFpRate, requireAttestation: p.requireAttestation,
    allowedSignerKeyIds: Object.freeze([...p.allowedSignerKeyIds]),
    forbiddenLicenseCategories: Object.freeze([...p.forbiddenLicenseCategories]),
    forbiddenRuleIds: Object.freeze([...p.forbiddenRuleIds]),
    requiredProvers: Object.freeze([...p.requiredProvers]),
    notCheckedAction: p.notCheckedAction, maxBaselineTtlDays: p.maxBaselineTtlDays, zeroEgress: p.zeroEgress,
  });
}

function validateOrgPolicy(policy) {
  const errors = [];
  const fail = (field, code, message) => errors.push({ field, code, message });
  if (!isPlainObject(policy)) {
    fail('$', 'INVALID_POLICY_OBJECT', 'policy must be a plain object');
    return { valid: false, errors, policy: null };
  }
  const polluted = findPrototypePollutionKey(policy);
  if (polluted) {
    fail(polluted, 'PROTOTYPE_POLLUTION_KEY', `forbidden key "${polluted}" rejected`);
    return { valid: false, errors, policy: null };
  }
  for (const key of Object.keys(policy)) {
    if (!ALLOWED_POLICY_KEYS.has(key)) fail(key, 'UNKNOWN_FIELD', `unknown policy field "${key}"`);
  }
  if (policy.schemaVersion !== POLICY_SCHEMA_VERSION) fail('schemaVersion', 'INVALID_SCHEMA_VERSION', `schemaVersion must be "${POLICY_SCHEMA_VERSION}"`);
  if (typeof policy.orgId !== 'string' || !ORG_ID_RE.test(policy.orgId.trim())) fail('orgId', 'INVALID_ORG_ID', 'orgId must be a valid non-empty identifier');
  if (typeof policy.tier !== 'string' || !VALID_TIERS.has(policy.tier)) fail('tier', 'INVALID_TIER', 'tier must be tier-0-critical, tier-1-prod, or tier-2-internal');
  if (typeof policy.minStandingBound !== 'number' || !Number.isFinite(policy.minStandingBound) || policy.minStandingBound < 0.95 || policy.minStandingBound > 1.0) {
    fail('minStandingBound', 'INVALID_MIN_STANDING_BOUND', 'minStandingBound must be within [0.95, 1.0]');
  }
  if (typeof policy.maxFpRate !== 'number' || !Number.isFinite(policy.maxFpRate) || policy.maxFpRate < 0 || policy.maxFpRate > 0.05) {
    fail('maxFpRate', 'INVALID_MAX_FP_RATE', 'maxFpRate must be within [0, 0.05]');
  }
  if (typeof policy.requireAttestation !== 'boolean') fail('requireAttestation', 'INVALID_REQUIRE_ATTESTATION', 'requireAttestation must be a boolean');
  const lists = {};
  for (const [field, code] of LIST_FIELDS) lists[field] = validateStringList(policy[field], field, errors, code);
  if (typeof policy.notCheckedAction !== 'string' || !VALID_NOT_CHECKED_ACTIONS.has(policy.notCheckedAction)) {
    fail('notCheckedAction', 'INVALID_NOT_CHECKED_ACTION', 'notCheckedAction must be "block" or "warn"');
  }
  if (!Number.isInteger(policy.maxBaselineTtlDays) || policy.maxBaselineTtlDays < 1 || policy.maxBaselineTtlDays > 90) {
    fail('maxBaselineTtlDays', 'INVALID_MAX_BASELINE_TTL', 'maxBaselineTtlDays must be an integer within [1, 90]');
  }
  if (policy.zeroEgress !== true) fail('zeroEgress', 'ZERO_EGRESS_REQUIRED', 'zeroEgress must be strictly true');
  if (errors.length > 0) return { valid: false, errors, policy: null };
  return { valid: true, errors: [], policy: freezePolicy({ ...policy, orgId: policy.orgId.trim(), ...lists, zeroEgress: true }) };
}

function mergeMonotonicSetField(parentList, childRaw, field, code, errors, weakeningViolations) {
  if (childRaw === undefined) return [...parentList];
  const childList = validateStringList(childRaw, field, errors, `INVALID_${field.toUpperCase()}`);
  if (!childList) return [...parentList];
  const childSet = new Set(childList);
  const removed = parentList.filter((item) => !childSet.has(item));
  if (removed.length > 0) {
    weakeningViolations.push({
      field, code, parentValue: [...parentList], childValue: childList, removed,
      message: `child override attempted to remove parent ${field} entries: ${removed.join(', ')}`,
    });
  }
  return [...new Set([...parentList, ...childList])];
}

function mergePoliciesMonotonic(orgPolicy, repoOverride) {
  const parentCheck = validateOrgPolicy(orgPolicy);
  if (!parentCheck.valid) return { valid: false, accepted: false, effectivePolicy: null, weakeningViolations: [], errors: parentCheck.errors };
  const parent = parentCheck.policy;
  if (repoOverride === undefined || repoOverride === null) {
    return { valid: true, accepted: true, effectivePolicy: freezePolicy(parent), weakeningViolations: [], errors: [] };
  }
  const errors = [];
  const weakeningViolations = [];
  const err = (field, code, message) => errors.push({ field, code, message });
  const weaken = (field, code, parentValue, childValue, message) => weakeningViolations.push({ field, code, parentValue, childValue, message });
  if (!isPlainObject(repoOverride)) {
    err('$', 'INVALID_OVERRIDE_OBJECT', 'repoOverride must be a plain object');
    return { valid: false, accepted: false, effectivePolicy: null, weakeningViolations, errors };
  }
  const polluted = findPrototypePollutionKey(repoOverride);
  if (polluted) {
    err(polluted, 'PROTOTYPE_POLLUTION_KEY', `forbidden key "${polluted}" rejected in override`);
    return { valid: false, accepted: false, effectivePolicy: null, weakeningViolations, errors };
  }
  for (const key of Object.keys(repoOverride)) if (!ALLOWED_POLICY_KEYS.has(key)) err(key, 'UNKNOWN_FIELD', `unknown override field "${key}"`);

  const eff = { ...parent };
  if (repoOverride.schemaVersion !== undefined && repoOverride.schemaVersion !== parent.schemaVersion) err('schemaVersion', 'INVALID_SCHEMA_VERSION', `override schemaVersion must match "${parent.schemaVersion}"`);
  if (repoOverride.orgId !== undefined && (typeof repoOverride.orgId !== 'string' || !ORG_ID_RE.test(repoOverride.orgId.trim()))) err('orgId', 'INVALID_ORG_ID', 'override orgId must be a valid identifier');
  if (repoOverride.tier !== undefined) {
    if (typeof repoOverride.tier !== 'string' || !VALID_TIERS.has(repoOverride.tier)) err('tier', 'INVALID_TIER', 'invalid override tier');
    else if (TIER_STRICTNESS[repoOverride.tier] < TIER_STRICTNESS[parent.tier]) weaken('tier', 'WEAKEN_TIER', parent.tier, repoOverride.tier, `cannot downgrade tier from "${parent.tier}" to "${repoOverride.tier}"`);
    else eff.tier = repoOverride.tier;
  }
  if (repoOverride.minStandingBound !== undefined) {
    const v = repoOverride.minStandingBound;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1.0) err('minStandingBound', 'INVALID_MIN_STANDING_BOUND', 'override minStandingBound must be within [0, 1.0]');
    else if (v < parent.minStandingBound) weaken('minStandingBound', 'WEAKEN_MIN_STANDING_BOUND', parent.minStandingBound, v, `cannot lower minStandingBound from ${parent.minStandingBound} to ${v}`);
    else eff.minStandingBound = v;
  }
  if (repoOverride.maxFpRate !== undefined) {
    const v = repoOverride.maxFpRate;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) err('maxFpRate', 'INVALID_MAX_FP_RATE', 'override maxFpRate must be within [0, 1]');
    else if (v > parent.maxFpRate) weaken('maxFpRate', 'WEAKEN_MAX_FP_RATE', parent.maxFpRate, v, `cannot raise maxFpRate from ${parent.maxFpRate} to ${v}`);
    else eff.maxFpRate = v;
  }
  if (repoOverride.requireAttestation !== undefined) {
    if (typeof repoOverride.requireAttestation !== 'boolean') err('requireAttestation', 'INVALID_REQUIRE_ATTESTATION', 'override requireAttestation must be a boolean');
    else if (parent.requireAttestation && !repoOverride.requireAttestation) weaken('requireAttestation', 'WEAKEN_REQUIRE_ATTESTATION', true, false, 'cannot disable requireAttestation when org policy requires it');
    else eff.requireAttestation = repoOverride.requireAttestation;
  }
  if (repoOverride.allowedSignerKeyIds !== undefined) {
    const childSigners = validateStringList(repoOverride.allowedSignerKeyIds, 'allowedSignerKeyIds', errors, 'INVALID_ALLOWED_SIGNERS');
    if (childSigners) {
      const parentSet = new Set(parent.allowedSignerKeyIds);
      if (parent.allowedSignerKeyIds.length === 0) eff.allowedSignerKeyIds = childSigners;
      else if (childSigners.length === 0 || childSigners.some((k) => !parentSet.has(k))) {
        weaken('allowedSignerKeyIds', 'WEAKEN_ALLOWED_SIGNERS', [...parent.allowedSignerKeyIds], childSigners, 'cannot clear or widen parent allowedSignerKeyIds allowlist');
      } else eff.allowedSignerKeyIds = childSigners;
    }
  }
  for (const [field, code] of MONOTONIC_SETS) eff[field] = mergeMonotonicSetField(parent[field], repoOverride[field], field, code, errors, weakeningViolations);
  if (repoOverride.notCheckedAction !== undefined) {
    if (typeof repoOverride.notCheckedAction !== 'string' || !VALID_NOT_CHECKED_ACTIONS.has(repoOverride.notCheckedAction)) err('notCheckedAction', 'INVALID_NOT_CHECKED_ACTION', 'override notCheckedAction must be "block" or "warn"');
    else if (parent.notCheckedAction === 'block' && repoOverride.notCheckedAction === 'warn') weaken('notCheckedAction', 'WEAKEN_NOT_CHECKED_ACTION', 'block', 'warn', 'cannot soften notCheckedAction from "block" to "warn"');
    else eff.notCheckedAction = repoOverride.notCheckedAction;
  }
  if (repoOverride.maxBaselineTtlDays !== undefined) {
    const v = repoOverride.maxBaselineTtlDays;
    if (!Number.isInteger(v) || v < 1) err('maxBaselineTtlDays', 'INVALID_MAX_BASELINE_TTL', 'override maxBaselineTtlDays must be a positive integer');
    else if (v > parent.maxBaselineTtlDays) weaken('maxBaselineTtlDays', 'WEAKEN_MAX_BASELINE_TTL', parent.maxBaselineTtlDays, v, `cannot raise maxBaselineTtlDays from ${parent.maxBaselineTtlDays} to ${v}`);
    else eff.maxBaselineTtlDays = v;
  }
  if (repoOverride.zeroEgress !== undefined) {
    if (typeof repoOverride.zeroEgress !== 'boolean') err('zeroEgress', 'INVALID_ZERO_EGRESS', 'override zeroEgress must be a boolean');
    else if (repoOverride.zeroEgress === false) weaken('zeroEgress', 'WEAKEN_ZERO_EGRESS', true, false, 'cannot disable zeroEgress in child repository policy');
  }
  if (errors.length > 0) return { valid: false, accepted: false, effectivePolicy: null, weakeningViolations, errors };
  return { valid: true, accepted: weakeningViolations.length === 0, effectivePolicy: freezePolicy(eff), weakeningViolations, errors: [] };
}

function extractSignerKeyId(att) {
  if (!att || typeof att !== 'object') return null;
  const sig0 = Array.isArray(att.signatures) && att.signatures[0] && typeof att.signatures[0] === 'object' ? att.signatures[0] : null;
  const cand = att.signerKeyId || att.keyId || (att.signer && att.signer.keyId) || (sig0 && (sig0.keyid || sig0.keyId));
  return typeof cand === 'string' && cand.trim() ? cand.trim() : null;
}

function collectExecutedProvers(evidence) {
  const executed = new Set();
  const skipStates = new Set(['not-checked', 'not_checked', 'not checked', 'skipped', 'error']);
  for (const list of [evidence.provers, evidence.executedProvers, evidence.proversRun, evidence.modules]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string' && item.trim()) executed.add(item.trim());
      else if (item && typeof item === 'object') {
        const name = item.name || item.id || item.prover || item.module;
        if (typeof name === 'string' && name.trim() && !skipStates.has(String(item.status || 'ok').toLowerCase())) executed.add(name.trim());
      }
    }
  }
  return executed;
}

function collectLicenseCategories(evidence) {
  const hits = [];
  const push = (cat, pkg) => { if (typeof cat === 'string' && cat.trim()) hits.push({ category: cat.trim().toLowerCase(), component: pkg || null }); };
  for (const cat of (Array.isArray(evidence.licenseCategories) ? evidence.licenseCategories : [])) push(cat, null);
  for (const list of [evidence.licenses, evidence.sbom && evidence.sbom.licenses, evidence.aibom && evidence.aibom.licenses]) {
    if (!Array.isArray(list)) continue;
    for (const e of list) {
      if (typeof e === 'string') push(e, null);
      else if (e && typeof e === 'object') push(e.category || e.licenseCategory, e.component || e.package || e.name);
    }
  }
  const comps = evidence.components || (evidence.sbom && evidence.sbom.components) || (evidence.aibom && evidence.aibom.components);
  if (Array.isArray(comps)) for (const c of comps) if (c && typeof c === 'object') push(c.licenseCategory || c.category, c.name || c.purl);
  return hits;
}

function evaluateScanAgainstPolicy(scanEvidence, effectivePolicy) {
  const policyCheck = validateOrgPolicy(effectivePolicy);
  if (!policyCheck.valid) {
    return {
      verdict: 'BLOCKED', passed: false, blocked: true, policyTier: null, orgId: null,
      violations: [{ code: 'INVALID_POLICY', severity: 'blocking', field: '$', message: 'effectivePolicy failed schema validation', detail: policyCheck.errors }],
      summary: { blockingViolations: 1, advisoryViolations: 0, notCheckedDetected: false },
    };
  }
  const policy = policyCheck.policy;
  const violations = [];
  const addV = (code, severity, field, message, detail = null) => violations.push({ code, severity, field, message, detail });

  if (!isPlainObject(scanEvidence) || findPrototypePollutionKey(scanEvidence)) {
    const sev = policy.notCheckedAction === 'block' ? 'blocking' : 'advisory';
    addV('MISSING_SCAN_EVIDENCE', sev, '$', 'scanEvidence must be a valid plain object without forbidden keys');
    const verdict = sev === 'blocking' ? 'BLOCKED' : 'NOT CHECKED';
    return {
      verdict, passed: false, blocked: verdict === 'BLOCKED', policyTier: policy.tier, orgId: policy.orgId, violations,
      summary: { blockingViolations: sev === 'blocking' ? 1 : 0, advisoryViolations: sev === 'advisory' ? 1 : 0, notCheckedDetected: true },
    };
  }
  if (scanEvidence.zeroEgress === false || scanEvidence.airgap === false || scanEvidence.networkEgressDetected === true) {
    addV('ZERO_EGRESS_VIOLATED', 'blocking', 'zeroEgress', 'scan evidence reported network egress under zeroEgress policy');
  }
  const executedProvers = collectExecutedProvers(scanEvidence);
  for (const reqProver of policy.requiredProvers) {
    if (!executedProvers.has(reqProver)) addV('MISSING_REQUIRED_PROVER', 'blocking', 'requiredProvers', `required prover "${reqProver}" did not execute`, { prover: reqProver });
  }
  const att = scanEvidence.attestation;
  const signerKeyId = extractSignerKeyId(att);
  if (policy.requireAttestation) {
    if (!att || typeof att !== 'object') addV('ATTESTATION_MISSING', 'blocking', 'requireAttestation', 'required cryptographic merge attestation is missing');
    else if (att.verified === false || att.valid === false || att.signed === false) addV('ATTESTATION_INVALID', 'blocking', 'requireAttestation', 'cryptographic merge attestation failed verification');
    else if (!signerKeyId) addV('ATTESTATION_UNSIGNED', 'blocking', 'requireAttestation', 'attestation does not carry a signer keyId');
    else if (policy.allowedSignerKeyIds.length > 0 && !policy.allowedSignerKeyIds.includes(signerKeyId)) addV('ATTESTATION_UNTRUSTED_SIGNER', 'blocking', 'allowedSignerKeyIds', `attestation signer "${signerKeyId}" is not in allowedSignerKeyIds`, { signerKeyId });
  } else if (att && policy.allowedSignerKeyIds.length > 0 && signerKeyId && !policy.allowedSignerKeyIds.includes(signerKeyId)) {
    addV('ATTESTATION_UNTRUSTED_SIGNER', 'blocking', 'allowedSignerKeyIds', `attestation signer "${signerKeyId}" is not in allowedSignerKeyIds`, { signerKeyId });
  }
  const forbiddenLicenses = new Set(policy.forbiddenLicenseCategories.map((c) => c.toLowerCase()));
  const seenLic = new Set();
  for (const hit of collectLicenseCategories(scanEvidence)) {
    const key = `${hit.category}:${hit.component || ''}`;
    if (forbiddenLicenses.has(hit.category) && !seenLic.has(key)) {
      seenLic.add(key);
      addV('FORBIDDEN_LICENSE_CATEGORY', 'blocking', 'forbiddenLicenseCategories', `forbidden license category "${hit.category}" detected`, hit);
    }
  }
  const forbiddenRules = new Set(policy.forbiddenRuleIds);
  const allFindings = [...(scanEvidence.findings || []), ...(scanEvidence.blockingFindings || []), ...(scanEvidence.advisoryFindings || [])];
  const seenRules = new Set();
  for (const f of allFindings) {
    const rid = f && typeof f === 'object' ? (f.ruleId || f.rule) : null;
    if (typeof rid === 'string' && forbiddenRules.has(rid) && !seenRules.has(rid)) {
      seenRules.add(rid);
      addV('FORBIDDEN_RULE_TRIGGERED', 'blocking', 'forbiddenRuleIds', `forbidden rule "${rid}" triggered`, { ruleId: rid });
    }
  }
  const rawVerdict = String(scanEvidence.verdict || '').trim().toUpperCase().replace(/_/g, ' ');
  const countOf = (arr, sumVal) => (Array.isArray(arr) ? arr.length : 0) || Number(sumVal) || 0;
  const blockingCount = countOf(scanEvidence.blockingFindings, scanEvidence.summary && scanEvidence.summary.blockingCount);
  if (blockingCount > 0 || rawVerdict === 'BLOCKED') addV('SCAN_BLOCKING_FINDINGS', 'blocking', 'findings', `scan reported ${blockingCount || 1} blocking finding(s)`);
  const standingRecords = [
    ...(scanEvidence.standing && typeof scanEvidence.standing === 'object' ? [{ ruleId: 'aggregate', ...scanEvidence.standing }] : []),
    ...(Array.isArray(scanEvidence.ruleStandings) ? scanEvidence.ruleStandings.filter((r) => r && typeof r === 'object') : []),
  ];
  for (const rec of standingRecords) {
    const bound = rec.minLowerBound ?? rec.lowerBound ?? rec.bound;
    if (typeof bound === 'number' && Number.isFinite(bound) && bound < policy.minStandingBound) {
      addV('STANDING_BOUND_BELOW_FLOOR', 'blocking', 'minStandingBound', `standing bound ${bound} is below policy floor ${policy.minStandingBound}`, { ruleId: rec.ruleId || null, bound });
    }
    const fpRate = rec.maxFpRate ?? rec.fpRate;
    if (typeof fpRate === 'number' && Number.isFinite(fpRate) && fpRate > policy.maxFpRate) {
      addV('FP_RATE_EXCEEDS_CEILING', 'blocking', 'maxFpRate', `false-positive rate ${fpRate} exceeds policy ceiling ${policy.maxFpRate}`, { ruleId: rec.ruleId || null, fpRate });
    }
  }
  const suppressions = scanEvidence.suppressions || (scanEvidence.baseline && scanEvidence.baseline.suppressions);
  if (Array.isArray(suppressions)) {
    for (const sup of suppressions) {
      if (!sup || typeof sup !== 'object') continue;
      let ttlDays = typeof sup.ttlDays === 'number' ? sup.ttlDays : null;
      if (ttlDays === null && sup.createdAt && sup.expiresAt) {
        const diffMs = Date.parse(sup.expiresAt) - Date.parse(sup.createdAt);
        if (Number.isFinite(diffMs)) ttlDays = diffMs / 86400000;
      }
      if (ttlDays !== null && ttlDays > policy.maxBaselineTtlDays) {
        addV('BASELINE_TTL_EXCEEDED', 'blocking', 'maxBaselineTtlDays', `baseline suppression TTL (${ttlDays}d) exceeds maxBaselineTtlDays (${policy.maxBaselineTtlDays}d)`, { id: sup.id || null, ttlDays });
      }
    }
  }
  const hasNotChecked = rawVerdict === 'NOT CHECKED' || countOf(scanEvidence.notChecked, scanEvidence.summary && scanEvidence.summary.notCheckedCount) > 0;
  if (hasNotChecked) {
    if (policy.notCheckedAction === 'block') addV('NOT_CHECKED_ESCALATED', 'blocking', 'notCheckedAction', 'NOT CHECKED scan escalated to BLOCKED under policy notCheckedAction="block"');
    else addV('NOT_CHECKED_ADVISORY', 'advisory', 'notCheckedAction', 'scan reported NOT CHECKED items under policy notCheckedAction="warn"');
  }
  const advisoryCount = countOf(scanEvidence.advisoryFindings, scanEvidence.summary && scanEvidence.summary.advisoryCount);
  const blockingViolations = violations.filter((v) => v.severity === 'blocking').length;
  const advisoryViolations = violations.filter((v) => v.severity === 'advisory').length;
  const verdict = blockingViolations > 0 ? 'BLOCKED' : (hasNotChecked ? 'NOT CHECKED' : (rawVerdict === 'ADVISORY' || advisoryCount > 0 || advisoryViolations > 0 ? 'ADVISORY' : 'PASSED'));
  return {
    verdict, passed: verdict === 'PASSED', blocked: verdict === 'BLOCKED', policyTier: policy.tier, orgId: policy.orgId, violations,
    summary: { blockingViolations, advisoryViolations, notCheckedDetected: hasNotChecked },
  };
}

function loadFail(code, absPath, field, errCode, message) {
  return { ok: false, code, path: absPath, policy: null, errors: [{ field, code: errCode, message }] };
}

function loadPolicyFileSafe(filePath, options = {}) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    return loadFail('EINVAL', null, 'filePath', 'INVALID_PATH', 'policy filePath must be a non-empty string');
  }
  const absPath = path.resolve(filePath);
  let fd;
  try { fd = fs.openSync(absPath, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    const code = err && err.code ? err.code : 'ERR_OPEN';
    return loadFail(code, absPath, 'filePath', code === 'ELOOP' ? 'SYMLINK_REJECTED' : 'FILE_OPEN_FAILED',
      code === 'ELOOP' ? 'symlinked policy file rejected (O_NOFOLLOW)' : `failed to open policy file (${code}): ${err.message}`);
  }
  let rawText;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return loadFail('ENOTFILE', absPath, 'filePath', 'NOT_REGULAR_FILE', 'policy path is not a regular file');
    if (stat.size > MAX_POLICY_BYTES) return loadFail('EFBIG', absPath, 'filePath', 'POLICY_FILE_TOO_LARGE', `policy file exceeds ${MAX_POLICY_BYTES} byte limit`);
    const buf = fs.readFileSync(fd);
    if (buf.length > MAX_POLICY_BYTES) return loadFail('EFBIG', absPath, 'filePath', 'POLICY_FILE_TOO_LARGE', `policy file exceeds ${MAX_POLICY_BYTES} byte limit`);
    rawText = buf.toString('utf8');
  } catch (err) {
    const code = err && err.code ? err.code : 'ERR_READ';
    return loadFail(code, absPath, 'filePath', 'FILE_READ_FAILED', `failed to read policy file (${code}): ${err.message}`);
  } finally {
    try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
  }
  let parsed;
  try { parsed = JSON.parse(rawText); } catch (err) {
    return loadFail('EJSON', absPath, '$', 'INVALID_JSON', `invalid policy JSON: ${err.message}`);
  }
  if (options && options.mode === 'override') {
    if (!isPlainObject(parsed)) return loadFail('EINVALID', absPath, '$', 'INVALID_OVERRIDE_OBJECT', 'override file must contain a JSON object');
    const polluted = findPrototypePollutionKey(parsed);
    if (polluted) return loadFail('EPROTO', absPath, polluted, 'PROTOTYPE_POLLUTION_KEY', `forbidden key "${polluted}" rejected`);
    return { ok: true, code: 'OK', path: absPath, policy: parsed, errors: [] };
  }
  const validation = validateOrgPolicy(parsed);
  if (!validation.valid) return { ok: false, code: 'EINVALID', path: absPath, policy: null, errors: validation.errors };
  return { ok: true, code: 'OK', path: absPath, policy: validation.policy, errors: [] };
}

module.exports = {
  POLICY_SCHEMA_VERSION, MAX_POLICY_BYTES, DEFAULT_ENTERPRISE_POLICY,
  validateOrgPolicy, mergePoliciesMonotonic, evaluateScanAgainstPolicy, loadPolicyFileSafe,
};
