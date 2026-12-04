'use strict';
/**
 * ADR-024 Server & Runtime Contract Verifier (GT-F.164): shared Firecracker
 * microVM isolation, Tetragon 95% precision lower-bound >= 0.95 promotion gate,
 * consented server checks, ADR-017 AND-gate verdicts, and read-only repo audit.
 */

const fs = require('fs');
const path = require('path');
const { computeStanding, PROVEN_BOUND, WARNING_BOUND } = require('./rule-standing');

const VALID_CONSUMERS = new Set(['detonation', 'sandboxed-probe', 'server-check']);
const ALLOWED_SERVER_SCOPES = new Set(['ssh', 'firewall', 'suid-capabilities', 'kernel-age']);
const ALLOWED_PROOF_METHODS = new Set(['owned', 'dns-txt', 'well-known']);
const HOST_CREDENTIAL_SEGMENTS = [
  '/.ssh', '/etc/shadow', '/var/lib/gatetest', '/opt/gatetest',
  'docker.sock', 'containerd.sock', '.env', 'credentials', 'secrets',
];
const HOST_HARDENING_DIRS = ['auditd', 'ci-runner', 'fail2ban', 'needrestart', 'nftables', 'polkit', 'ssh', 'sysctl'];
const LIMITS = { minVcpu: 1, maxVcpu: 8, minMemMib: 128, maxMemMib: 8192 };
const MIN_TETRAGON_JUDGED = 200;
const MIN_TETRAGON_DAYS = 30;

const isNonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;
const isNonNegInt = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function isSha256Hex(val) {
  if (typeof val !== 'string' || val.length !== 64) return false;
  for (let i = 0; i < 64; i += 1) {
    const c = val.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function buildFlywheelVerdict(opts) {
  const rubricPassed = Boolean(opts.rubricPassed);
  const deterministicControlPair = Boolean(opts.deterministicControlPair);
  const humanAccepted = Boolean(opts.humanAccepted);
  return {
    schema: 'verdict.v1',
    origin: `runtime/${opts.source}`,
    source: opts.source,
    subject: opts.subject,
    policy_id: opts.policyId,
    state: opts.status,
    conditions: opts.conditions || [],
    adr017AndGate: {
      rubricPassed,
      deterministicControlPair,
      humanAccepted,
      admitted: opts.status !== 'NOT CHECKED' && rubricPassed && (deterministicControlPair || humanAccepted),
      queueOnly: true,
    },
  };
}

function validateMounts(profile, violations) {
  if (profile.hostCredentialsMounted === true) violations.push('host credentials must never be mounted into microVM');
  if (profile.mounts === undefined) return;
  if (!Array.isArray(profile.mounts)) { violations.push('mounts must be an array'); return; }
  for (const m of profile.mounts) {
    if (!m || typeof m !== 'object') { violations.push('mount entry must be an object'); continue; }
    const combined = `${m.hostPath || ''}|${m.guestPath || ''}`.toLowerCase();
    const hit = HOST_CREDENTIAL_SEGMENTS.find((seg) => combined.includes(seg));
    if (hit) violations.push(`forbidden host credential mount matching "${hit}"`);
    if (m.readOnly === false || m.writable === true) violations.push(`host mount "${m.hostPath || 'unknown'}" must be read-only`);
  }
}

function validateEgress(consumer, profile, violations) {
  const mode = typeof profile.egress === 'string'
    ? profile.egress
    : (profile.egressPolicy && typeof profile.egressPolicy === 'object' ? profile.egressPolicy.mode : profile.egressPolicy);
  const allowlist = Array.isArray(profile.egressAllowlist)
    ? profile.egressAllowlist
    : (profile.egressPolicy && Array.isArray(profile.egressPolicy.allowlist) ? profile.egressPolicy.allowlist : []);
  if (consumer === 'detonation') {
    if (mode !== 'none') violations.push('detonation microVM requires egress policy "none"');
    return;
  }
  if (mode === 'none') return;
  if (mode !== 'allowlist') { violations.push(`${consumer || 'microVM'} requires egress policy "allowlist" or "none"`); return; }
  if (allowlist.length === 0) { violations.push('allowlist egress policy requires at least one explicit destination'); return; }
  for (const dest of allowlist) {
    if (!isNonEmpty(dest) || dest.includes('*') || dest === '0.0.0.0/0' || dest === '::/0') {
      violations.push(`egress allowlist destination "${dest}" must not be empty or wildcard`);
    }
  }
}

function verifyMicroVmProfile(profile) {
  if (!profile || typeof profile !== 'object') {
    return {
      status: 'NOT CHECKED', passed: false, consumer: null, violations: ['microVM profile missing or invalid'],
      verdict: buildFlywheelVerdict({ source: 'detonation', subject: 'unknown', policyId: 'adr-024.microvm', status: 'NOT CHECKED' }),
    };
  }
  const violations = [];
  if (!VALID_CONSUMERS.has(profile.consumer)) violations.push(`invalid consumer "${profile.consumer}"`);
  if (!isNonEmpty(profile.kernelImage) || !isSha256Hex(profile.kernelSha256)) violations.push('kernelImage and 64-hex kernelSha256 required');
  if (!isNonEmpty(profile.rootfsImage) || !isSha256Hex(profile.rootfsSha256)) violations.push('rootfsImage and 64-hex rootfsSha256 required');
  if (!Number.isInteger(profile.vcpu) || profile.vcpu < LIMITS.minVcpu || profile.vcpu > LIMITS.maxVcpu) violations.push(`vcpu must be ${LIMITS.minVcpu}..${LIMITS.maxVcpu}`);
  if (!Number.isInteger(profile.memMib) || profile.memMib < LIMITS.minMemMib || profile.memMib > LIMITS.maxMemMib) violations.push(`memMib must be ${LIMITS.minMemMib}..${LIMITS.maxMemMib}`);
  const rootfsOk = profile.rootfsMode === 'read-only' || profile.rootfsMode === 'ephemeral-overlay'
    || (profile.rootfsMode === undefined && (profile.readOnlyRootfs === true || profile.ephemeralOverlay === true));
  if (!rootfsOk) violations.push('rootfs must be read-only or ephemeral-overlay');
  if (profile.noContainerFallback !== true) violations.push('noContainerFallback must be true (fail-closed; no shared container downgrade)');
  if (profile.useJailer === false) violations.push('Firecracker jailer must not be disabled');
  validateMounts(profile, violations);
  validateEgress(profile.consumer, profile, violations);

  const status = violations.length === 0 ? 'PASSED' : 'BLOCKED';
  const source = profile.consumer === 'server-check' ? 'server' : 'detonation';
  return {
    status, passed: violations.length === 0, consumer: profile.consumer || null, violations,
    verdict: buildFlywheelVerdict({
      source, subject: profile.id || profile.rootfsImage || 'microvm-profile', policyId: 'adr-024.microvm-isolation',
      status, conditions: ['firecracker-microvm', 'no-container-fallback'],
      rubricPassed: violations.length === 0, deterministicControlPair: profile.escapeDrillPassed !== false && violations.length === 0,
      humanAccepted: profile.humanAccepted === true,
    }),
  };
}

function tetragonNotChecked(subject, reason) {
  return {
    status: 'NOT CHECKED', decision: 'NOT CHECKED', recommendedMode: 'audit-only', canEnforce: false,
    lowerBound: null, n: 0, threshold: PROVEN_BOUND, minJudged: MIN_TETRAGON_JUDGED, reasons: [reason],
    verdict: buildFlywheelVerdict({ source: 'runtime', subject, policyId: 'adr-024.tetragon', status: 'NOT CHECKED' }),
  };
}

function evaluateTetragonPolicyPromotion(policyRecord) {
  if (!policyRecord || typeof policyRecord !== 'object') return tetragonNotChecked('unknown', 'policy record missing or invalid');
  const engine = policyRecord.engine === undefined ? 'tetragon' : policyRecord.engine;
  const unjudgedSkips = policyRecord.unjudgedSkips === undefined ? 0 : policyRecord.unjudgedSkips;
  const valid = isNonNegInt(policyRecord.tp) && isNonNegInt(policyRecord.fp) && isNonNegInt(unjudgedSkips)
    && (policyRecord.tp + policyRecord.fp > 0) && engine === 'tetragon';
  if (!valid) return tetragonNotChecked(policyRecord.policyId || 'unknown', 'valid tetragon engine and integer tp/fp/unjudgedSkips required');

  const n = policyRecord.tp + policyRecord.fp;
  const standing = computeStanding({
    rule: policyRecord.policyId || 'tetragon-policy',
    tp: policyRecord.tp,
    fp: policyRecord.fp,
    controlPairs: policyRecord.controlPairPassed === false ? 0 : 1,
  });
  const reasons = [];
  if (policyRecord.killSwitchActive === true) reasons.push('shield kill switch is active; locked to audit-only');
  if (unjudgedSkips > 0) reasons.push(`unjudgedSkips (${unjudgedSkips}) must be 0 before promotion`);
  if (n < MIN_TETRAGON_JUDGED) reasons.push(`judged sample (${n}) below ADR-024 floor (${MIN_TETRAGON_JUDGED})`);
  if (policyRecord.consecutiveDays !== undefined && (!isNonNegInt(policyRecord.consecutiveDays) || policyRecord.consecutiveDays < MIN_TETRAGON_DAYS)) {
    reasons.push(`consecutiveDays (${policyRecord.consecutiveDays}) below ADR-024 floor (${MIN_TETRAGON_DAYS})`);
  }
  if (standing.standing !== 'proven') reasons.push(`95% precision lower bound (${standing.lowerBound}) below ${PROVEN_BOUND}`);
  if (standing.lowerBound !== null && standing.lowerBound < WARNING_BOUND) {
    reasons.push(`precision below warning floor (${WARNING_BOUND}); alerts suppressed`);
  }

  const promotable = reasons.length === 0;
  return {
    status: promotable ? 'PASSED' : 'BLOCKED', decision: promotable ? 'PROMOTABLE' : 'AUDIT_ONLY',
    recommendedMode: promotable ? 'enforce' : 'audit-only', canEnforce: promotable,
    lowerBound: standing.lowerBound, standing: standing.standing, n, tp: policyRecord.tp, fp: policyRecord.fp,
    unjudgedSkips, threshold: PROVEN_BOUND, minJudged: MIN_TETRAGON_JUDGED, reasons,
    verdict: buildFlywheelVerdict({
      source: 'runtime', subject: policyRecord.policyId || 'tetragon-policy',
      policyId: `adr-024.tetragon.${policyRecord.policyId || 'policy'}`, status: promotable ? 'PASSED' : 'BLOCKED',
      conditions: ['tetragon-ebpf', 'audit-only-default'], rubricPassed: promotable,
      deterministicControlPair: policyRecord.controlPairPassed !== false && promotable, humanAccepted: policyRecord.humanAccepted === true,
    }),
  };
}

function verifyConsentedServerCheck(checkSpec, options) {
  if (!checkSpec || typeof checkSpec !== 'object') {
    return {
      status: 'NOT CHECKED', passed: false, violations: ['server check specification missing or invalid'],
      verdict: buildFlywheelVerdict({ source: 'server', subject: 'unknown', policyId: 'adr-024.server-check', status: 'NOT CHECKED' }),
    };
  }
  const consent = checkSpec.consent && typeof checkSpec.consent === 'object' ? checkSpec.consent : checkSpec;
  const violations = [];
  if (!isNonEmpty(consent.consentId)) violations.push('written consentId is required');
  if (!isNonEmpty(consent.targetHost)) violations.push('targetHost is required');
  if (consent.proofMethod !== undefined && !ALLOWED_PROOF_METHODS.has(consent.proofMethod)) {
    violations.push(`unsupported consent proofMethod "${consent.proofMethod}"`);
  }
  if (consent.revoked === true || checkSpec.killSwitchActive === true) violations.push('consent revoked or kill switch active');
  const nowMs = options && options.now ? Date.parse(options.now) : Date.now();
  const expiresMs = isNonEmpty(consent.expiresAt) ? Date.parse(consent.expiresAt) : Number.NaN;
  if (!Number.isFinite(expiresMs)) violations.push('valid ISO expiresAt timestamp is required');
  else if (expiresMs <= nowMs) violations.push('consent record is expired');

  const scopes = Array.isArray(checkSpec.scopes) ? checkSpec.scopes : (Array.isArray(consent.scopes) ? consent.scopes : []);
  if (scopes.length === 0) violations.push('at least one defensive check scope is required');
  for (const s of scopes) {
    if (!ALLOWED_SERVER_SCOPES.has(s)) violations.push(`scope "${s}" is outside defensive ADR-024 allowlist`);
  }
  if (checkSpec.readOnly === false || checkSpec.destructive === true) violations.push('server pen-checks must be read-only and non-destructive');
  const status = violations.length > 0 ? 'BLOCKED' : (checkSpec.executionStatus === 'NOT CHECKED' ? 'NOT CHECKED' : 'PASSED');
  return {
    status, passed: status === 'PASSED', consentId: consent.consentId || null, targetHost: consent.targetHost || null, scopes, violations,
    verdict: buildFlywheelVerdict({
      source: 'server', subject: consent.targetHost || 'unknown-host', policyId: 'adr-024.consented-server-check',
      status, conditions: ['written-consent', 'read-only-defensive'], rubricPassed: status === 'PASSED',
      deterministicControlPair: checkSpec.controlPairPassed === true, humanAccepted: checkSpec.humanAccepted === true,
    }),
  };
}

function auditManifestComponent(filePath, verifier, missingReason) {
  if (!fs.existsSync(filePath)) return { status: 'NOT CHECKED', manifestPath: filePath, reason: missingReason };
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const result = verifier(data);
    return { status: result.status, manifestPath: filePath, result };
  } catch (err) {
    return { status: 'NOT CHECKED', manifestPath: filePath, reason: `parse error: ${err && err.message ? err.message : 'invalid JSON'}` };
  }
}

function auditRepoRuntimeLayer(repoRoot) {
  if (!isNonEmpty(repoRoot) || !fs.existsSync(repoRoot)) {
    return { status: 'NOT CHECKED', repoRoot: repoRoot || null, reason: 'repoRoot does not exist', components: {}, summary: { passed: 0, blocked: 0, notChecked: 1 } };
  }
  const root = path.resolve(repoRoot);
  const adr024DocPresent = fs.existsSync(path.join(root, 'docs', 'plans', 'ADR-024-server-runtime.md'));
  const hostHardeningDirs = HOST_HARDENING_DIRS.filter((d) => fs.existsSync(path.join(root, 'infra', d)));
  const components = {
    firecracker: auditManifestComponent(path.join(root, 'infra', 'firecracker', 'profile.json'), verifyMicroVmProfile, 'no Firecracker microVM manifest present (ADR-024 Stage 0)'),
    tetragon: auditManifestComponent(path.join(root, 'infra', 'tetragon', 'policy-standing.json'), evaluateTetragonPolicyPromotion, 'no Tetragon policy standing manifest present (ADR-024 Stage 0)'),
    serverChecks: auditManifestComponent(path.join(root, 'infra', 'server-checks', 'consent.json'), verifyConsentedServerCheck, 'no consented server-check manifest present (ADR-024 Stage 0)'),
  };
  const states = Object.values(components).map((c) => c.status);
  const summary = {
    passed: states.filter((s) => s === 'PASSED').length,
    blocked: states.filter((s) => s === 'BLOCKED').length,
    notChecked: states.filter((s) => s === 'NOT CHECKED').length,
  };
  const status = summary.blocked > 0 ? 'BLOCKED' : (summary.notChecked > 0 ? 'NOT CHECKED' : 'PASSED');
  return { status, repoRoot: root, adr024DocPresent, hostHardeningDirs, components, summary };
}

module.exports = {
  VALID_CONSUMERS, ALLOWED_SERVER_SCOPES, MIN_TETRAGON_JUDGED, MIN_TETRAGON_DAYS,
  verifyMicroVmProfile, evaluateTetragonPolicyPromotion, verifyConsentedServerCheck, auditRepoRuntimeLayer,
};
