'use strict';

/**
 * Signed Rules-of-Engagement (RoE) Scope Authorization & Multi-Framework
 * Compliance Readiness Engine (`src/core/compliance-engagement.js`).
 */

const crypto = require('node:crypto');
const { dssePae, DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const ROE_PREDICATE_TYPE = 'https://gatetest.io/attestations/compliance-engagement-roe/v1';
const SCHEMA_VERSION = '1.0.0';
const MAX_ENGAGEMENT_DAYS = 365;
const MAX_ENGAGEMENT_MS = MAX_ENGAGEMENT_DAYS * 86400000;
const ALLOWED_DEFENSIVE_MODES = Object.freeze(['static-ast', 'passive-posture', 'local-staging-auth', 'sbom-vex', 'supply-chain']);
const ALLOWED_MODE_SET = new Set(ALLOWED_DEFENSIVE_MODES);
const IMMUTABLE_FORBIDDEN_ACTIONS = Object.freeze(['exploit-payloads', 'denial-of-service', 'credential-stuffing', 'unauthorized-third-party-scanning']);
const EVIDENCE_KEYS = Object.freeze(['staticAudit', 'webPosture', 'stagingIntegrity', 'sbomVex', 'attestationsVerified', 'roeVerified']);
const EVIDENCE_LABELS = Object.freeze({
  staticAudit: 'Static AST/CFG Security Audit',
  webPosture: 'Passive Web Security Posture',
  stagingIntegrity: 'Staging Auth & Integrity Verification',
  sbomVex: 'CycloneDX SBOM / VEX Reachability',
  attestationsVerified: 'Ed25519 DSSE Merge Attestations',
  roeVerified: 'Signed RoE Scope Authorization',
});
const COMPLIANCE_FRAMEWORKS = Object.freeze([
  ['SOC2', 'SOC 2 Type II (Trust Services Criteria)', [
    ['CC6.1', 'Logical Access & Authorized Scope Governance', ['roeVerified', 'stagingIntegrity']],
    ['CC7.1', 'Security Monitoring & Vulnerability Detection', ['staticAudit', 'webPosture']],
    ['CC8.1', 'Change Management & Signed Provenance', ['attestationsVerified', 'sbomVex']],
  ]],
  ['ISO27001', 'ISO/IEC 27001:2022 (Annex A Controls)', [
    ['A.8.25', 'Secure Development Lifecycle Verification', ['staticAudit', 'stagingIntegrity']],
    ['A.8.8', 'Technical Vulnerability & Component Management', ['sbomVex', 'webPosture']],
    ['A.8.15', 'Cryptographic Auditability & Engagement Scope', ['attestationsVerified', 'roeVerified']],
  ]],
  ['PCI-DSS-4.0', 'PCI DSS v4.0', [
    ['Req-6.2/6.3', 'Bespoke Software Security & Software Inventory', ['staticAudit', 'sbomVex']],
    ['Req-6.4/11.3', 'Web Posture & Authorized Scoped Assessment', ['webPosture', 'roeVerified']],
    ['Req-10.2/11.5', 'Staging Integrity & Signed Change Receipts', ['stagingIntegrity', 'attestationsVerified']],
  ]],
  ['HIPAA', 'HIPAA Security Rule (45 CFR Part 164)', [
    ['164.308(a)(1)', 'Risk Analysis & Documented Authorization', ['roeVerified', 'staticAudit']],
    ['164.312(a)/(c)', 'Access Control & Data Integrity Verification', ['stagingIntegrity', 'attestationsVerified']],
    ['164.312(e)', 'Transmission Security & Dependency Hygiene', ['webPosture', 'sbomVex']],
  ]],
  ['EU-CRA', 'EU Cyber Resilience Act', [
    ['Annex-I.1', 'Secure-by-Design Static & Staging Integrity', ['staticAudit', 'stagingIntegrity']],
    ['Annex-I.2', 'SBOM, VEX & Vulnerability Handling Posture', ['sbomVex', 'webPosture']],
    ['Art-13', 'Signed Conformity Evidence & Authorized Scope', ['attestationsVerified', 'roeVerified']],
  ]],
  ['EU-AI-ACT', 'EU AI Act (Regulation 2024/1689)', [
    ['Art-9', 'Risk Management & Authorized Evaluation Scope', ['roeVerified', 'staticAudit']],
    ['Art-11/12', 'Technical Inventory & Signed Record-Keeping', ['sbomVex', 'attestationsVerified']],
    ['Art-15', 'Robustness, Integrity & Cybersecurity Posture', ['webPosture', 'stagingIntegrity']],
  ]],
].map(([id, name, rows]) => ({ id, name, controls: rows.map(([controlId, title, evidenceKeys]) => ({ controlId, title, evidenceKeys })) })));

const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const REPO_ID_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/;

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const failVerify = (reason, status = 'BLOCKED') => ({ ok: false, status, reason });
const denyTarget = (reason) => ({ authorized: false, reason });
const scopeSubjectName = (id) => `engagement/${id}`;
const isValidDomainLabels = (host, min) => { const p = host.split('.'); return p.length >= min && p.every((l) => DNS_LABEL_RE.test(l)); };

function safeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length > 0 && bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || b64.length === 0 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function requireText(val, field) {
  if (typeof val !== 'string' || val.trim().length === 0) throw new Error(`${field} must be a non-empty string`);
  return val.trim();
}

function parseIsoUtc(val, field) {
  const s = requireText(val, field);
  if (!ISO_UTC_RE.test(s)) throw new Error(`${field} must be an ISO-8601 UTC timestamp ending in Z`);
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) throw new Error(`${field} is not a valid timestamp`);
  return { iso: new Date(ms).toISOString(), ms };
}

function normalizeScopeDomain(raw) {
  if (typeof raw !== 'string') throw new Error('authorizedTargets.domains entries must be strings');
  const t = raw.trim().toLowerCase().replace(/\.$/, '');
  if (!t || t.includes('://') || t.includes('/') || t.includes(':')) throw new Error(`Invalid domain entry "${raw}"`);
  if (t.startsWith('*.')) {
    const base = t.slice(2);
    if (!isValidDomainLabels(base, 2)) throw new Error(`Invalid wildcard domain "${raw}"`);
    return `*.${base}`;
  }
  if (t.includes('*') || !isValidDomainLabels(t, 2)) throw new Error(`Invalid domain entry "${raw}"`);
  return t;
}

function normalizeRepoId(raw) {
  const s = requireText(raw, 'authorizedTargets.repos[]');
  if (!REPO_ID_RE.test(s) || s.includes('..')) throw new Error(`Invalid repo identifier "${raw}"`);
  return s;
}

function normalizeAuthorizingOfficer(val) {
  if (typeof val === 'string') return requireText(val, 'authorizingOfficer');
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const out = { name: requireText(val.name, 'authorizingOfficer.name') };
    if (typeof val.title === 'string' && val.title.trim()) out.title = val.title.trim();
    if (typeof val.email === 'string' && val.email.trim()) out.email = val.email.trim().toLowerCase();
    return out;
  }
  throw new Error('authorizingOfficer must be a non-empty string or officer object');
}

function normalizeAllowedModes(modes) {
  if (!Array.isArray(modes) || modes.length === 0) throw new Error('allowedModes must be a non-empty array');
  const seen = new Set();
  for (const m of modes) {
    if (typeof m !== 'string' || !ALLOWED_MODE_SET.has(m)) {
      throw new Error(`Disallowed engagement mode "${String(m)}"; permitted defensive modes: ${ALLOWED_DEFENSIVE_MODES.join(', ')}`);
    }
    seen.add(m);
  }
  return [...seen].sort();
}

function normalizeForbiddenActions(inputActions) {
  if (inputActions !== undefined && !Array.isArray(inputActions)) throw new Error('forbiddenActions must be an array');
  const merged = new Set(IMMUTABLE_FORBIDDEN_ACTIONS);
  for (const item of inputActions || []) if (typeof item === 'string' && item.trim()) merged.add(item.trim());
  return [...merged];
}

/** Build and validate a deterministic, attorney-ready Rules-of-Engagement scope manifest. */
function createEngagementScope(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Engagement scope input must be an object');
  const engagementId = requireText(input.engagementId, 'engagementId');
  const clientLegalName = requireText(input.clientLegalName, 'clientLegalName');
  const authorizingOfficer = normalizeAuthorizingOfficer(input.authorizingOfficer);
  const counselSignoffRef = requireText(input.counselSignoffRef, 'counselSignoffRef');
  const rawTargets = input.authorizedTargets;
  if (!rawTargets || typeof rawTargets !== 'object' || Array.isArray(rawTargets)) throw new Error('authorizedTargets must be an object');

  const domains = [...new Set((Array.isArray(rawTargets.domains) ? rawTargets.domains : []).map(normalizeScopeDomain))].sort();
  const repos = [...new Set((Array.isArray(rawTargets.repos) ? rawTargets.repos : []).map(normalizeRepoId))].sort();
  const stagingLoopbackOnly = rawTargets.stagingLoopbackOnly === undefined ? true : Boolean(rawTargets.stagingLoopbackOnly);
  if (domains.length === 0 && repos.length === 0 && !stagingLoopbackOnly) {
    throw new Error('authorizedTargets must specify at least one domain, repo, or stagingLoopbackOnly=true');
  }
  const allowedModes = normalizeAllowedModes(input.allowedModes);
  const forbiddenActions = normalizeForbiddenActions(input.forbiddenActions);
  const from = parseIsoUtc(input.validFrom, 'validFrom');
  const until = parseIsoUtc(input.validUntil, 'validUntil');
  if (until.ms <= from.ms) throw new Error('validUntil must be strictly after validFrom');
  if (until.ms - from.ms > MAX_ENGAGEMENT_MS) throw new Error(`Engagement window exceeds maximum allowed duration of ${MAX_ENGAGEMENT_DAYS} days`);

  return {
    schemaVersion: SCHEMA_VERSION, engagementId, clientLegalName, authorizingOfficer, counselSignoffRef,
    authorizedTargets: { domains, repos, stagingLoopbackOnly },
    allowedModes, forbiddenActions, validFrom: from.iso, validUntil: until.iso,
  };
}

/** Sign an RoE scope manifest as an Ed25519 DSSE v1 envelope wrapping an in-toto Statement v1. */
function signEngagementScope(scopeOrInput, privateKeyPem, opts = {}) {
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const scope = createEngagementScope(scopeOrInput);
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const issuedAt = opts.issuedAt ? parseIsoUtc(opts.issuedAt, 'issuedAt').iso : scope.validFrom;
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: scopeSubjectName(scope.engagementId), digest: { sha256: sha256Hex(canonicalJson(scope)) } }],
    predicateType: ROE_PREDICATE_TYPE,
    predicate: { issuedAt, scope },
  };
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] };
}

function validateScopeStatement(statement, nowMs) {
  if (!statement || typeof statement !== 'object' || Array.isArray(statement)) return { err: 'Decoded DSSE payload is not a JSON object' };
  if (statement._type !== IN_TOTO_STATEMENT_TYPE) return { err: `Invalid in-toto _type "${statement._type}"` };
  if (statement.predicateType !== ROE_PREDICATE_TYPE) return { err: `Invalid predicateType "${statement.predicateType}"` };
  if (!Array.isArray(statement.subject) || statement.subject.length === 0) return { err: 'in-toto statement missing subject' };
  const rawScope = statement.predicate && statement.predicate.scope;
  if (!rawScope || typeof rawScope !== 'object') return { err: 'in-toto statement missing predicate.scope' };
  for (const reqForbidden of IMMUTABLE_FORBIDDEN_ACTIONS) {
    if (!Array.isArray(rawScope.forbiddenActions) || !rawScope.forbiddenActions.includes(reqForbidden)) {
      return { err: `RoE scope missing mandatory forbidden action "${reqForbidden}"` };
    }
  }
  let scope;
  try { scope = createEngagementScope(rawScope); } catch (err) { return { err: `Invalid RoE scope: ${err.message}` }; }
  const subject = statement.subject[0];
  const expectedDigest = sha256Hex(canonicalJson(rawScope));
  if (!subject || subject.name !== scopeSubjectName(scope.engagementId) || !subject.digest || !safeEqualText(subject.digest.sha256, expectedDigest)) {
    return { err: 'in-toto subject digest does not match signed RoE scope' };
  }
  if (nowMs < Date.parse(scope.validFrom)) return { err: `Engagement scope is not yet active (validFrom=${scope.validFrom})` };
  if (nowMs > Date.parse(scope.validUntil)) return { err: `Engagement scope has expired (validUntil=${scope.validUntil})` };
  return { scope, digest: expectedDigest };
}

/** Verify an Ed25519 DSSE v1 RoE scope envelope fail-closed. */
function verifyEngagementScope(envelope, publicKeyPem, opts = {}) {
  if (!publicKeyPem) return failVerify('No trusted Ed25519 public key provided', 'NOT CHECKED');
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return failVerify('Envelope must be a valid DSSE object');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return failVerify(`Unsupported DSSE payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return failVerify('DSSE payload is missing or invalid canonical base64');
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return failVerify('DSSE envelope missing signatures array');

  let pubKey;
  let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return failVerify(`Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return failVerify(`Invalid public key PEM: ${err.message}`); }

  const matching = envelope.signatures.filter((s) => s && typeof s === 'object' && safeEqualText(s.keyid, expectedKeyId));
  if (matching.length === 0) return failVerify('DSSE signature keyid does not match trusted public key');
  const pae = dssePae(envelope.payloadType, payloadBuf);
  let sigOk = false;
  for (const entry of matching) {
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try { if (crypto.verify(null, pae, pubKey, sigBuf)) { sigOk = true; break; } } catch (err) { return failVerify(`Ed25519 verification error: ${err.message}`); }
  }
  if (!sigOk) return failVerify('DSSE Ed25519 cryptographic signature verification failed');

  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return failVerify(`Decoded DSSE payload is not valid JSON: ${err.message}`); }
  let now;
  try { now = parseIsoUtc(opts.nowIso || opts.now || new Date().toISOString(), 'now'); } catch (err) { return failVerify(err.message); }
  const checked = validateScopeStatement(statement, now.ms);
  if (checked.err) return failVerify(checked.err);
  return {
    ok: true, status: 'PASSED', reason: `Signed RoE scope "${checked.scope.engagementId}" verified`,
    keyId: expectedKeyId, subjectSha256: checked.digest, verifiedAt: now.iso, scope: checked.scope, statement,
  };
}

function extractCandidateDomain(rawTarget) {
  const s = String(rawTarget || '').trim();
  if (!s) return null;
  if (s.includes('://')) {
    try {
      const parsed = new URL(s);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      return parsed.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
    } catch (err) { return err ? null : null; }
  }
  return (s.includes('/') || s.includes(':')) ? null : s.toLowerCase().replace(/\.$/, '');
}

function isDomainInScope(candidate, allowedDomains) {
  if (!candidate || candidate.includes('*') || !isValidDomainLabels(candidate, 2)) return false;
  for (const pattern of allowedDomains) {
    if (pattern.startsWith('*.')) {
      const suffix = `.${pattern.slice(2)}`;
      if (candidate.endsWith(suffix) && candidate.length > suffix.length && isValidDomainLabels(candidate.slice(0, candidate.length - suffix.length), 1)) return true;
    } else if (candidate === pattern) return true;
  }
  return false;
}

/** Deterministically enforce target domain/repo, defensive mode, and active window fail-closed. */
function isTargetAuthorized(verifiedScope, target, mode, nowIso) {
  if (!verifiedScope || typeof verifiedScope !== 'object') return denyTarget('Missing verified engagement scope');
  if (Object.prototype.hasOwnProperty.call(verifiedScope, 'ok') && verifiedScope.ok !== true) {
    return denyTarget(`Engagement scope not verified: ${verifiedScope.reason || 'invalid'}`);
  }
  let scope;
  try { scope = createEngagementScope(verifiedScope.scope && typeof verifiedScope.scope === 'object' ? verifiedScope.scope : verifiedScope); } catch (err) { return denyTarget(`Invalid engagement scope: ${err.message}`); }
  if (typeof mode !== 'string' || !ALLOWED_MODE_SET.has(mode)) return denyTarget(`Mode "${String(mode)}" is not a permitted defensive mode`);
  if (!scope.allowedModes.includes(mode)) return denyTarget(`Mode "${mode}" is not authorized under engagement "${scope.engagementId}"`);
  let now;
  try { now = parseIsoUtc(nowIso || new Date().toISOString(), 'nowIso'); } catch (err) { return denyTarget(err.message); }
  if (now.ms < Date.parse(scope.validFrom)) return denyTarget(`Engagement "${scope.engagementId}" is not yet active (validFrom=${scope.validFrom})`);
  if (now.ms > Date.parse(scope.validUntil)) return denyTarget(`Engagement "${scope.engagementId}" has expired (validUntil=${scope.validUntil})`);

  const tgt = typeof target === 'string'
    ? (target.includes('/') && !target.includes('://') ? { repo: target.trim() } : { domain: target.trim() })
    : (target && typeof target === 'object' ? target : null);
  if (!tgt || (!tgt.domain && !tgt.url && !tgt.repo)) return denyTarget('Target must specify a domain, URL, or repository identifier');

  const matchedBy = [];
  if (tgt.repo !== undefined) {
    const repo = String(tgt.repo || '').trim();
    if (!scope.authorizedTargets.repos.includes(repo)) return denyTarget(`Repository "${repo}" is outside authorized scope`);
    matchedBy.push(`repo:${repo}`);
  }
  const rawDom = tgt.domain !== undefined ? tgt.domain : tgt.url;
  if (rawDom !== undefined) {
    const host = extractCandidateDomain(rawDom);
    if (!host) return denyTarget(`Target "${String(rawDom)}" is not a valid domain or HTTP(S) URL`);
    if (host === '127.0.0.1' || host === '::1' || host === 'localhost') {
      if (mode !== 'local-staging-auth' || !scope.authorizedTargets.stagingLoopbackOnly) return denyTarget(`Loopback host "${host}" is only permitted in local-staging-auth mode`);
      matchedBy.push(`loopback:${host}`);
    } else if (!isDomainInScope(host, scope.authorizedTargets.domains)) return denyTarget(`Domain "${host}" is outside authorized scope`);
    else matchedBy.push(`domain:${host}`);
  }
  return { authorized: true, reason: `Authorized under engagement "${scope.engagementId}" (${matchedBy.join(', ')})`, engagementId: scope.engagementId, mode, matchedBy };
}

function normalizeEvidenceState(raw) {
  if (raw === undefined || raw === null) return { status: 'NOT CHECKED', detail: 'No evidence supplied' };
  if (typeof raw === 'boolean') return { status: raw ? 'PASSED' : 'BLOCKED', detail: raw ? 'Verified' : 'Failed' };
  if (typeof raw === 'string') {
    const u = raw.trim().toUpperCase().replace(/_/g, ' ');
    if (u === 'PASSED' || u === 'PASS') return { status: 'PASSED', detail: 'Passed' };
    if (u === 'BLOCKED' || u === 'FAIL' || u === 'FAILED') return { status: 'BLOCKED', detail: 'Blocked' };
    if (u === 'ADVISORY' || u === 'WARN' || u === 'WARNING') return { status: 'ADVISORY', detail: 'Advisory findings present' };
    return { status: 'NOT CHECKED', detail: 'Not checked' };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { status: 'NOT CHECKED', detail: 'Unsupported evidence format' };
  const blocking = Number(raw.blocking || raw.blockingCount || raw.blockingFailures || 0);
  const advisory = Number(raw.advisory || raw.advisoryCount || raw.warnings || 0);
  const st = typeof raw.status === 'string' ? raw.status.trim().toUpperCase().replace(/_/g, ' ') : '';
  const detail = typeof raw.detail === 'string' ? raw.detail : (typeof raw.reason === 'string' ? raw.reason : '');
  if (blocking > 0 || st === 'BLOCKED' || st === 'FAIL' || st === 'FAILED') return { status: 'BLOCKED', detail: detail || `${blocking || 1} blocking finding(s)` };
  if (raw.reportOnly === true || raw.nothingChecked === true || raw.budgetLimited === true || raw.interrupted) return { status: 'NOT CHECKED', detail: detail || 'Incomplete or report-only run cannot attest PASSED' };
  if (st === 'NOT CHECKED' || st === 'SKIPPED') return { status: 'NOT CHECKED', detail: detail || 'Not checked' };
  if (raw.ok === false || raw.passed === false || raw.verified === false) return { status: 'BLOCKED', detail: detail || 'Verification failed' };
  if (st === 'ADVISORY' || st === 'WARNING' || advisory > 0) return { status: 'ADVISORY', detail: detail || `${advisory || 1} advisory finding(s)` };
  if (st === 'PASSED' || st === 'PASS' || raw.ok === true || raw.passed === true || raw.verified === true) return { status: 'PASSED', detail: detail || 'Verified' };
  return { status: 'NOT CHECKED', detail: detail || 'Insufficient evidence' };
}

const rollupStatuses = (s) => (s.includes('BLOCKED') ? 'BLOCKED' : s.includes('NOT CHECKED') ? 'NOT CHECKED' : s.includes('ADVISORY') ? 'ADVISORY' : (s.length > 0 ? 'PASSED' : 'NOT CHECKED'));
const tallyStatus = (c, st) => { if (st === 'PASSED') c.passed += 1; else if (st === 'BLOCKED') c.blocked += 1; else if (st === 'ADVISORY') c.advisory += 1; else c.notChecked += 1; };

/** Build a 6-framework compliance readiness dossier with strict four-state honesty. */
function buildComplianceReadinessDossier(evidence = {}, opts = {}) {
  const normalizedEvidence = {};
  for (const key of EVIDENCE_KEYS) normalizedEvidence[key] = { label: EVIDENCE_LABELS[key], ...normalizeEvidenceState(evidence ? evidence[key] : undefined) };
  const frameworks = [];
  const byFramework = {};
  const counts = { totalFrameworks: COMPLIANCE_FRAMEWORKS.length, passed: 0, blocked: 0, advisory: 0, notChecked: 0 };

  for (const fw of COMPLIANCE_FRAMEWORKS) {
    const fwCounts = { passed: 0, blocked: 0, advisory: 0, notChecked: 0 };
    const controls = fw.controls.map((ctrl) => {
      const status = rollupStatuses(ctrl.evidenceKeys.map((k) => normalizedEvidence[k].status));
      tallyStatus(fwCounts, status);
      return {
        controlId: ctrl.controlId, title: ctrl.title, evidenceKeys: [...ctrl.evidenceKeys], status,
        missingEvidence: ctrl.evidenceKeys.filter((k) => normalizedEvidence[k].status === 'NOT CHECKED'),
        blockingEvidence: ctrl.evidenceKeys.filter((k) => normalizedEvidence[k].status === 'BLOCKED'),
      };
    });
    const fwStatus = rollupStatuses(controls.map((c) => c.status));
    tallyStatus(counts, fwStatus);
    const entry = { id: fw.id, name: fw.name, status: fwStatus, controls, summary: fwCounts };
    frameworks.push(entry);
    byFramework[fw.id] = entry;
  }

  const s = opts.verifiedScope && opts.verifiedScope.scope ? opts.verifiedScope.scope : opts.scope;
  const engagement = s && s.engagementId
    ? { engagementId: s.engagementId, clientLegalName: s.clientLegalName, counselSignoffRef: s.counselSignoffRef, validFrom: s.validFrom, validUntil: s.validUntil }
    : null;
  return {
    schemaVersion: SCHEMA_VERSION, generatedAt: opts.generatedAt || new Date().toISOString(),
    engagement, overallStatus: rollupStatuses(frameworks.map((f) => f.status)),
    evidence: normalizedEvidence, frameworks, byFramework, summary: counts,
    disclaimer: 'Deterministic engineering readiness evidence only; not legal advice or formal third-party audit certification.',
  };
}

/** Render a vendor-neutral Markdown compliance readiness dossier for counsel and auditors. */
function renderComplianceReadinessMarkdown(dossier) {
  if (!dossier || !Array.isArray(dossier.frameworks)) throw new TypeError('Valid compliance readiness dossier object is required');
  const lines = ['# Compliance Readiness Dossier', '', `- **Overall Status:** \`${dossier.overallStatus}\``, `- **Generated (UTC):** ${dossier.generatedAt}`];
  if (dossier.engagement) {
    const e = dossier.engagement;
    lines.push(`- **Engagement ID:** \`${e.engagementId}\``, `- **Client:** ${e.clientLegalName}`, `- **Counsel Sign-Off Ref:** \`${e.counselSignoffRef}\``, `- **Authorized Window:** ${e.validFrom} to ${e.validUntil}`);
  }
  lines.push('', '## Verification Evidence Pillars', '', '| Pillar | Status | Detail |', '| --- | --- | --- |');
  for (const key of EVIDENCE_KEYS) {
    const ev = (dossier.evidence && dossier.evidence[key]) || { label: EVIDENCE_LABELS[key], status: 'NOT CHECKED', detail: '' };
    lines.push(`| ${ev.label} (\`${key}\`) | \`${ev.status}\` | ${ev.detail || '-'} |`);
  }
  lines.push('', '## Framework Readiness Summary', '', '| Framework | Status | Passed | Blocked | Advisory | Not Checked |', '| --- | --- | ---: | ---: | ---: | ---: |');
  for (const fw of dossier.frameworks) lines.push(`| ${fw.id} — ${fw.name} | \`${fw.status}\` | ${fw.summary.passed} | ${fw.summary.blocked} | ${fw.summary.advisory} | ${fw.summary.notChecked} |`);
  lines.push('', '## Control Matrix');
  for (const fw of dossier.frameworks) {
    lines.push('', `### ${fw.id} (${fw.status})`, '', '| Control | Title | Evidence | Status |', '| --- | --- | --- | --- |');
    for (const c of fw.controls) lines.push(`| ${c.controlId} | ${c.title} | ${c.evidenceKeys.join(', ')} | \`${c.status}\` |`);
  }
  lines.push('', `> ${dossier.disclaimer}`, '');
  return lines.join('\n');
}

module.exports = {
  ROE_PREDICATE_TYPE, ALLOWED_DEFENSIVE_MODES, IMMUTABLE_FORBIDDEN_ACTIONS, MAX_ENGAGEMENT_DAYS,
  EVIDENCE_KEYS, COMPLIANCE_FRAMEWORKS,
  createEngagementScope, signEngagementScope, verifyEngagementScope,
  isTargetAuthorized, buildComplianceReadinessDossier, renderComplianceReadinessMarkdown,
};
