'use strict';

/**
 * EU AI Act Governance, Human-Oversight & Conformity Dossier Engine.
 * Pure, deterministic Regulation (EU) 2024/1689 readiness evaluator with strict
 * four-state honesty (`PASSED` | `BLOCKED` | `ADVISORY` | `NOT CHECKED`),
 * trust-context oversight logging, CycloneDX 1.6 AIBOM verification, and
 * Ed25519 DSSE v1 / in-toto v1 signing. Zero external deps, vendor-neutral copy.
 */

const crypto = require('crypto');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey, verifyMergeAttestation } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const { TRUST, disclosureSentence, totalOf } = require('./trust-context');

const SCHEMA_VERSION = 'gatetest.eu-ai-act-conformity.v1';
const REGULATION_ID = 'Regulation (EU) 2024/1689';
const EU_AI_ACT_PREDICATE_TYPE = 'https://gatetest.io/attestations/eu-ai-act-conformity/v1';
const VALID_RISK_TIERS = Object.freeze(['minimal', 'limited', 'gpai', 'high-risk']);
const VALID_VERDICTS = Object.freeze(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const ARTICLE_ORDER = Object.freeze(['ART-11', 'ART-12', 'ART-14', 'ART-15', 'ART-53']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const MUTABLE_VERSION_RE = /^(?:latest|main|master|head|unpinned|unspecified|canary|nightly|\*|)$/i;
const BOUNDARY_MODULE_RE = /(?:prompt[-_]?safety|agent[-_]?boundary|mcp[-_]?schema|mcp[-_]?pin|ai[-_]?guard)/i;

const defArticle = (id, article, title, regulationRef, summary, requiredEvidence) => Object.freeze({
  id, article, title, regulationRef, summary, applicableTiers: VALID_RISK_TIERS, requiredEvidence: Object.freeze(requiredEvidence),
});

const EU_AI_ACT_ARTICLES = Object.freeze({
  'ART-11': defArticle('ART-11', 'Article 11', 'Technical Documentation & Model/Component Inventory', 'Regulation (EU) 2024/1689, Art. 11 & Annex IV',
    'Requires a strict CycloneDX 1.6 AIBOM inventory with verifiable canonical SHA-256 digest and zero uncataloged drift.', ['aibom', 'cyclonedx-1.6-digest', 'inventory']),
  'ART-12': defArticle('ART-12', 'Article 12', 'Automatic Record-Keeping & Cryptographic Audit Trail', 'Regulation (EU) 2024/1689, Art. 12',
    'Requires offline-verifiable Ed25519 DSSE v1 merge attestations providing tamper-evident lifecycle record-keeping.', ['dsse-ed25519-attestations', 'trusted-public-key']),
  'ART-14': defArticle('ART-14', 'Article 14', 'Human Oversight & Review Accountability', 'Regulation (EU) 2024/1689, Art. 14',
    'Maps trust-context integrity and accountable human review sign-offs so no unreviewed high-risk AI component bypasses oversight.', ['oversight-reviews', 'trust-context']),
  'ART-15': defArticle('ART-15', 'Article 15', 'Accuracy, Robustness & Cybersecurity Controls', 'Regulation (EU) 2024/1689, Art. 15',
    'Requires zero blocking deterministic AST/CFG security findings and passing prompt and agent execution boundary checks.', ['ast-cfg-security-summary', 'prompt-agent-boundary-checks']),
  'ART-53': defArticle('ART-53', 'Article 53', 'GPAI Model Transparency & Supply-Chain Provenance', 'Regulation (EU) 2024/1689, Art. 53 & Annex XI',
    'Requires cataloged, SHA-256-pinned model weights, prompt templates, dataset refs, and agent tool manifests with zero shadow AI components.', ['model-weights', 'prompt-templates', 'dataset-refs', 'agent-tool-manifests']),
});

const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const escapeMd = (v) => String(v === null || v === undefined ? '' : v).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
const failVerify = (reason, status = 'invalid') => ({ ok: false, status, reason });

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a.toLowerCase(), 'utf8'); const bb = Buffer.from(b.toLowerCase(), 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || b64.length === 0 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function isNotCheckedMarker(val) {
  if (val === null || val === undefined) return true;
  if (typeof val === 'string') return /^NOT[_ ]CHECKED$/i.test(val.trim());
  return isPlainObj(val) && typeof val.status === 'string' && /^NOT[_ ]CHECKED$/i.test(val.status.trim());
}

function resolveRiskTier(inputs, opts) {
  const raw = (inputs && inputs.riskTier) || (opts && opts.riskTier) || 'high-risk';
  const tier = String(raw).toLowerCase().trim();
  if (!VALID_RISK_TIERS.includes(tier)) throw new TypeError(`Invalid EU AI Act riskTier "${raw}"; expected one of: ${VALID_RISK_TIERS.join(', ')}`);
  return tier;
}

function extractDigest(item) {
  if (!isPlainObj(item)) return null;
  const vals = [item.sha256, item.digest, item.hash, item.pin,
    ...(Array.isArray(item.hashes) ? item.hashes.filter((h) => h && String(h.alg || '').toUpperCase() === 'SHA-256').map((h) => h.content) : []),
    ...(Array.isArray(item.properties) ? item.properties.filter((p) => p && /sha256|digest/i.test(String(p.name || ''))).map((p) => p.value) : [])];
  for (const raw of vals) {
    if (typeof raw !== 'string') continue;
    const hex = raw.replace(/^sha256:/i, '').trim();
    if (SHA256_HEX_RE.test(hex)) return hex.toLowerCase();
  }
  return null;
}

function inferAssetKind(rawKind, bomType) {
  const k = String(rawKind || '').toLowerCase().trim();
  if (/weight|checkpoint|safetensor|gguf|model/.test(k) || bomType === 'machine-learning-model') return 'model-weight';
  if (/prompt|instruction/.test(k)) return 'prompt-template';
  if (/dataset|corpus|training[-_]?data/.test(k)) return 'dataset-ref';
  if (/tool|mcp|manifest/.test(k) || bomType === 'application') return 'agent-tool-manifest';
  return /library|sdk|orchestration|vector/.test(k) || bomType === 'library' ? 'ai-library' : 'model-weight';
}

function collectInventoryAssets(aibomDoc, inventory, riskTier) {
  const byKey = new Map(); const aibomKeys = new Set();
  const strictTier = riskTier === 'high-risk' || riskTier === 'gpai';
  const upsert = (raw, defaultKind, source) => {
    if (!isPlainObj(raw)) return;
    const propCat = Array.isArray(raw.properties) ? raw.properties.find((p) => p && p.name === 'gatetest:aibom:category') : null;
    const kind = inferAssetKind(raw.kind || raw.category || (propCat && propCat.value) || defaultKind, raw.type);
    const name = String(raw.name || raw.id || raw.modelId || raw.path || 'unnamed-component').trim();
    const id = String(raw.id || raw['bom-ref'] || `${kind}:${name}`).trim();
    const key = `${kind}:${name.toLowerCase()}`;
    const digest = extractDigest(raw);
    const shadow = raw.shadow === true || raw.unapproved === true || raw.approved === false || raw.cataloged === false;
    const verPinned = typeof raw.version === 'string' && !MUTABLE_VERSION_RE.test(raw.version.trim());
    const pinned = raw.pinned !== false && (Boolean(digest) || (kind === 'ai-library' && verPinned) || (raw.pinned === true && verPinned));
    const highRisk = raw.highRisk === true || raw.riskLevel === 'high' || (strictTier && kind !== 'ai-library') || shadow;
    if (source === 'aibom') aibomKeys.add(key);
    const prev = byKey.get(key);
    if (!prev) byKey.set(key, { id, name, kind, version: raw.version ? String(raw.version) : null, digest, pinned, shadow, highRisk, source, missingFromAibom: false });
    else {
      prev.digest = prev.digest || digest; prev.pinned = Boolean(prev.pinned || pinned) && raw.pinned !== false;
      prev.shadow = Boolean(prev.shadow || shadow); prev.highRisk = Boolean(prev.highRisk || highRisk);
      prev.source = prev.source === source ? source : 'both'; if (raw.id) prev.id = String(raw.id);
    }
  };
  if (aibomDoc && Array.isArray(aibomDoc.components)) for (const c of aibomDoc.components) upsert(c, null, 'aibom');
  if (Array.isArray(inventory)) for (const item of inventory) upsert(item, null, 'inventory');
  else if (isPlainObj(inventory)) {
    const groups = [
      [inventory.modelWeights || inventory.weights, 'model-weight'], [inventory.models, 'model-weight'],
      [inventory.promptTemplates || inventory.prompts, 'prompt-template'], [inventory.datasetRefs || inventory.datasets, 'dataset-ref'],
      [inventory.agentToolManifests || inventory.agentTools || inventory.tools, 'agent-tool-manifest'], [inventory.components, null],
    ];
    for (const [list, kind] of groups) if (Array.isArray(list)) for (const item of list) upsert(item, kind, 'inventory');
  }
  const assets = [...byKey.values()];
  if (aibomDoc && Array.isArray(aibomDoc.components)) {
    for (const a of assets) if (a.source === 'inventory' && !aibomKeys.has(`${a.kind}:${a.name.toLowerCase()}`)) { a.missingFromAibom = true; a.shadow = true; a.highRisk = true; }
  }
  return assets.sort((a, b) => a.id.localeCompare(b.id));
}

function evaluateArt11(rawAibom, inventory, riskTier) {
  const mk = (status, summary, extra = {}) => ({ status, aibomDoc: null, aibomDigest: null, notCheckedEntries: [], summary, findings: [], notCheckedReason: null, ...extra });
  if (isNotCheckedMarker(rawAibom)) return mk('NOT CHECKED', 'CycloneDX 1.6 AIBOM omitted; technical documentation could not be verified.', { notCheckedReason: 'AIBOM evidence omitted' });
  const aibomDoc = isPlainObj(rawAibom.document) ? rawAibom.document : (isPlainObj(rawAibom.bom) ? rawAibom.bom : rawAibom);
  const expectedDigest = typeof rawAibom.expectedSha256 === 'string' ? rawAibom.expectedSha256 : (isPlainObj(rawAibom.document) && typeof rawAibom.sha256 === 'string' ? rawAibom.sha256 : null);
  if (!isPlainObj(aibomDoc) || aibomDoc.bomFormat !== 'CycloneDX' || String(aibomDoc.specVersion) !== '1.6' || !Array.isArray(aibomDoc.components)) {
    return mk('BLOCKED', 'AIBOM does not conform to CycloneDX 1.6 schema.', { findings: ['Malformed or non-CycloneDX 1.6 AIBOM payload'] });
  }
  const aibomDigest = sha256Hex(canonicalJson(aibomDoc));
  if (expectedDigest && !safeHexEqual(aibomDigest, expectedDigest.replace(/^sha256:/i, '').trim())) {
    return mk('BLOCKED', 'AIBOM canonical SHA-256 digest mismatch.', { aibomDoc, aibomDigest, findings: ['AIBOM canonical SHA-256 digest mismatch'] });
  }
  const props = (aibomDoc.metadata && Array.isArray(aibomDoc.metadata.properties)) ? aibomDoc.metadata.properties : [];
  const notCheckedEntries = props.filter((p) => p && p.name === 'gatetest:aibom:not-checked').map((p) => String(p.value));
  if (notCheckedEntries.length > 0) return mk('NOT CHECKED', `AIBOM recorded ${notCheckedEntries.length} unchecked path(s).`, { aibomDoc, aibomDigest, notCheckedEntries, notCheckedReason: `AIBOM contains ${notCheckedEntries.length} not-checked entry(ies)` });
  const drift = collectInventoryAssets(aibomDoc, inventory, riskTier).filter((a) => a.missingFromAibom || a.shadow);
  if (drift.length > 0) {
    return mk(riskTier === 'high-risk' || riskTier === 'gpai' ? 'BLOCKED' : 'ADVISORY', `${drift.length} uncataloged or shadow AI component(s) diverge from the CycloneDX 1.6 AIBOM.`,
      { aibomDoc, aibomDigest, findings: drift.map((a) => `Uncataloged AI component "${a.name}" (${a.kind})`) });
  }
  return mk('PASSED', `CycloneDX 1.6 AIBOM verified (${aibomDoc.components.length} components, sha256=${aibomDigest.slice(0, 16)}...).`, { aibomDoc, aibomDigest });
}

function verifyOneAttestation(entry, fallbackKeys, expectedBindings) {
  const envelope = isPlainObj(entry) && isPlainObj(entry.envelope) ? entry.envelope : entry;
  const keys = [...(isPlainObj(entry) && entry.publicKeyPem ? [entry.publicKeyPem] : []), ...fallbackKeys].filter(Boolean);
  if (keys.length === 0) return { ok: false, status: 'not-checked', keyId: null, verdict: 'NOT_CHECKED', commitSha: null, repo: null, timestamp: null, reason: 'No trusted Ed25519 public key supplied for DSSE verification' };
  let lastRes = null;
  for (const k of keys) {
    const res = verifyMergeAttestation(envelope, k, expectedBindings);
    if (res.ok) {
      const pred = res.statement.predicate;
      return { ok: true, status: 'verified', keyId: res.keyId, verdict: res.verdict, commitSha: (pred.context && pred.context.commitSha) || null, repo: (pred.context && pred.context.repo) || null, timestamp: pred.timestamp || null, reason: res.reason };
    }
    lastRes = res;
  }
  return { ok: false, status: lastRes && lastRes.status === 'not-checked' ? 'not-checked' : 'tampered', keyId: null, verdict: 'BLOCKED', commitSha: null, repo: null, timestamp: null, reason: (lastRes && lastRes.reason) || 'DSSE Ed25519 verification failed' };
}

function evaluateArt12(rawAttestations, inputs, opts) {
  const mk = (status, summary, extra = {}) => ({ status, records: [], verifiedCount: 0, tamperedCount: 0, summary, findings: [], notCheckedReason: null, ...extra });
  if (isNotCheckedMarker(rawAttestations)) return mk('NOT CHECKED', 'DSSE merge attestations omitted; audit trail could not be verified.', { notCheckedReason: 'DSSE merge attestations omitted' });
  const envelopes = Array.isArray(rawAttestations) ? rawAttestations : (isPlainObj(rawAttestations) && Array.isArray(rawAttestations.envelopes) ? rawAttestations.envelopes : (isPlainObj(rawAttestations) && rawAttestations.payloadType ? [rawAttestations] : []));
  if (envelopes.length === 0) return mk('NOT CHECKED', 'Attestation list is empty; at least one verified Ed25519 DSSE attestation is required.', { notCheckedReason: 'Empty DSSE attestation list' });
  const rawKeys = [
    opts && opts.publicKeyPem, inputs && inputs.publicKeyPem, inputs && inputs.attestationPublicKeyPem, isPlainObj(rawAttestations) && rawAttestations.publicKeyPem,
    ...(Array.isArray(opts && opts.publicKeys) ? opts.publicKeys : []), ...(Array.isArray(inputs && inputs.publicKeys) ? inputs.publicKeys : []),
  ].filter(Boolean);
  const expected = ((opts && opts.expectedCommitSha) || (inputs && inputs.expectedCommitSha)) ? { commitSha: String((opts && opts.expectedCommitSha) || inputs.expectedCommitSha) } : {};
  const records = envelopes.map((env, index) => ({ index, ...verifyOneAttestation(env, rawKeys, expected) }));
  const tampered = records.filter((r) => r.status === 'tampered');
  const blocked = records.filter((r) => r.ok && r.verdict === 'BLOCKED');
  const unchecked = records.filter((r) => r.status === 'not-checked' || (r.ok && r.verdict === 'NOT_CHECKED'));
  const passed = records.filter((r) => r.ok && r.verdict === 'PASSED');
  if (tampered.length > 0) return mk('BLOCKED', `${tampered.length} DSSE attestation(s) failed Ed25519 signature verification.`, { records, verifiedCount: passed.length, tamperedCount: tampered.length, findings: tampered.map((r) => `Attestation #${r.index}: ${r.reason}`) });
  if (blocked.length > 0) return mk('BLOCKED', `${blocked.length} verified DSSE attestation(s) recorded BLOCKED.`, { records, verifiedCount: passed.length, findings: blocked.map((r) => `Attestation #${r.index} attested BLOCKED`) });
  if (unchecked.length > 0) return mk('NOT CHECKED', `${unchecked.length} DSSE attestation(s) could not be cryptographically verified or attested NOT_CHECKED.`, { records, verifiedCount: passed.length, notCheckedReason: unchecked[0].reason });
  return mk('PASSED', `Verified ${passed.length} Ed25519 DSSE v1 merge attestation(s) with PASSED verdict.`, { records, verifiedCount: passed.length });
}

function evaluateArt14(rawOversight, assets, art12, trustRecord, riskTier) {
  const trustMode = (trustRecord && trustRecord.mode) || 'unspecified';
  const softenedCount = trustRecord ? (Number.isInteger(trustRecord.total) ? trustRecord.total : totalOf(trustRecord.counts)) : 0;
  const trustDisclosure = trustRecord ? disclosureSentence(trustRecord) : null;
  const dsseGlobal = art12.tamperedCount > 0 ? 'tampered' : (art12.verifiedCount > 0 && art12.status === 'PASSED' ? 'verified' : 'not-checked');
  const firstVerifiedKey = (art12.records.find((r) => r.ok) || {}).keyId || null;
  if (isNotCheckedMarker(rawOversight)) {
    const oversightLog = assets.map((a) => ({
      assetId: a.id, assetName: a.name, kind: a.kind, highRisk: a.highRisk, shadow: a.shadow, reviewStatus: 'unreviewed',
      reviewer: null, reviewerRole: null, reviewedAt: null, trustMode, dsseStatus: dsseGlobal, dsseKeyId: firstVerifiedKey, compliant: false, reason: 'Human oversight review records omitted (NOT CHECKED)',
    }));
    return { status: 'NOT CHECKED', oversightLog, trustMode, softenedCount, trustDisclosure, summary: 'Human oversight review records omitted; Art. 14 could not be verified.', findings: [], notCheckedReason: 'Human oversight records omitted' };
  }
  const reviews = Array.isArray(rawOversight) ? rawOversight : (isPlainObj(rawOversight) && Array.isArray(rawOversight.reviews) ? rawOversight.reviews : []);
  const findReview = (asset) => reviews.find((r) => isPlainObj(r) && (String(r.assetId || r.target || r.component || r.assetName || '').trim() === asset.id || String(r.assetId || r.target || r.component || r.assetName || '').trim().toLowerCase() === asset.name.toLowerCase()));
  const blockers = []; const advisories = [];
  const oversightLog = assets.map((asset) => {
    const rev = findReview(asset);
    const reviewer = rev && typeof rev.reviewer === 'string' && rev.reviewer.trim() ? rev.reviewer.trim() : null;
    const automated = Boolean(rev && (rev.automated === true || /^(?:bot|automated|system)$/i.test(String(rev.reviewerType || ''))));
    const decision = rev ? String(rev.decision || rev.status || 'pending').toLowerCase().trim() : 'unreviewed';
    let dsseStatus = dsseGlobal; let dsseKeyId = firstVerifiedKey;
    if (rev && rev.attestationKeyId) {
      const matched = art12.records.find((r) => r.keyId && safeHexEqual(r.keyId, String(rev.attestationKeyId)));
      if (matched) { dsseStatus = matched.ok ? 'verified' : 'tampered'; dsseKeyId = matched.keyId; }
      else { dsseStatus = art12.tamperedCount > 0 || art12.verifiedCount > 0 ? 'tampered' : 'not-checked'; dsseKeyId = null; }
    }
    let compliant = false; let reason = 'Approved by accountable human reviewer';
    if (dsseStatus === 'tampered') { reason = 'Linked DSSE cryptographic attestation failed verification'; blockers.push(`${asset.id}: ${reason}`); }
    else if (!rev) { reason = asset.shadow ? 'Unreviewed shadow AI component bypasses human oversight' : 'Missing human oversight sign-off'; (asset.highRisk || asset.shadow || riskTier === 'high-risk' ? blockers : advisories).push(`${asset.id}: ${reason}`); }
    else if (automated || !reviewer) { reason = 'Sign-off lacks an accountable human reviewer identity'; blockers.push(`${asset.id}: ${reason}`); }
    else if (/^(?:rejected|blocked|changes-requested)$/.test(decision)) { reason = `Human reviewer recorded "${decision}"`; blockers.push(`${asset.id}: ${reason}`); }
    else if (decision !== 'approved' && decision !== 'passed') { reason = `Human review is still "${decision}"`; (asset.highRisk || riskTier === 'high-risk' ? blockers : advisories).push(`${asset.id}: ${reason}`); }
    else if (asset.shadow) { reason = 'Shadow AI component cannot pass oversight until cataloged in AIBOM'; blockers.push(`${asset.id}: ${reason}`); }
    else compliant = true;
    return {
      assetId: asset.id, assetName: asset.name, kind: asset.kind, highRisk: asset.highRisk, shadow: asset.shadow, reviewStatus: decision, reviewer,
      reviewerRole: (rev && rev.role) ? String(rev.role) : null, reviewedAt: (rev && (rev.reviewedAt || rev.timestamp)) ? String(rev.reviewedAt || rev.timestamp) : null,
      trustMode, dsseStatus, dsseKeyId, compliant, reason,
    };
  });
  if (trustMode === TRUST.UNTRUSTED && softenedCount > 0) (riskTier === 'high-risk' || riskTier === 'gpai' ? blockers : advisories).push(`Untrusted context withheld ${softenedCount} repository-committed softening rule(s); independent human clearance required`);
  if (blockers.length > 0) return { status: 'BLOCKED', oversightLog, trustMode, softenedCount, trustDisclosure, summary: `${blockers.length} human-oversight violation(s) detected.`, findings: blockers, notCheckedReason: null };
  if (advisories.length > 0) return { status: 'ADVISORY', oversightLog, trustMode, softenedCount, trustDisclosure, summary: `${advisories.length} human-oversight advisory item(s) recorded.`, findings: advisories, notCheckedReason: null };
  return { status: 'PASSED', oversightLog, trustMode, softenedCount, trustDisclosure, summary: `All ${oversightLog.length} tracked AI component(s) have accountable human oversight sign-offs (trust=${trustMode}).`, findings: [], notCheckedReason: null };
}

function evaluateBoundaryStatus(sec) {
  let checked = false; let failed = 0; let notChecked = false;
  for (const b of [sec.promptBoundaryChecks, sec.agentBoundaryChecks, sec.boundaryChecks].filter((v) => v !== undefined)) {
    if (isNotCheckedMarker(b) || (isPlainObj(b) && b.checked === false)) { notChecked = true; continue; }
    checked = true;
    if (b === false || (isPlainObj(b) && (/^(?:BLOCKED|FAILED)$/i.test(String(b.status || '')) || b.passed === false || (Number(b.blocking) || 0) > 0))) failed += 1;
  }
  for (const mod of (Array.isArray(sec.results) ? sec.results : [])) {
    if (!mod || !BOUNDARY_MODULE_RE.test(String(mod.module || ''))) continue;
    if (mod.status === 'skipped') { notChecked = true; continue; }
    checked = true;
    for (const c of (mod.checks || [])) if (c && !c.passed && !c.suppressed && (c.severity === 'error' || c.severity === 'critical' || c.blocking === true)) failed += 1;
  }
  return { checked, failed, notChecked };
}

function evaluateArt15(sec) {
  if (isNotCheckedMarker(sec) || !isPlainObj(sec)) return { status: 'NOT CHECKED', blockingCount: 0, advisoryCount: 0, boundaryChecked: false, summary: 'Security summary omitted; Art. 15 could not be verified.', findings: [], notCheckedReason: 'Security summary omitted' };
  let blocking = Number.isInteger(sec.blockingFindings) ? sec.blockingFindings : (Number.isInteger(sec.blockingFailures) ? sec.blockingFailures : 0);
  let advisory = Number.isInteger(sec.advisoryFindings) ? sec.advisoryFindings : 0;
  for (const f of [...(Array.isArray(sec.findings) ? sec.findings : []), ...(Array.isArray(sec.results) ? sec.results.flatMap((m) => (m && m.checks) || []) : [])]) {
    if (!isPlainObj(f) || f.passed || f.suppressed) continue;
    if (f.blocking === true || /^(?:error|critical)$/i.test(String(f.severity || '')) || f.standing === 'blocking') blocking += 1; else advisory += 1;
  }
  const boundary = evaluateBoundaryStatus(sec);
  const rawGate = String(sec.gateStatus || '').toUpperCase().trim();
  const dishonest = sec.reportOnly === true || sec.budgetLimited === true || Boolean(sec.interrupted) || sec.nothingChecked === true || rawGate === 'NOT CHECKED' || rawGate === 'NOT_CHECKED';
  if (blocking > 0 || boundary.failed > 0 || rawGate === 'BLOCKED' || sec.passed === false) {
    const reasons = [...(blocking > 0 ? [`${blocking} blocking AST/CFG security finding(s)`] : []), ...(boundary.failed > 0 ? [`${boundary.failed} prompt/agent boundary failure(s)`] : [])];
    if (reasons.length === 0) reasons.push('Security gate reported BLOCKED');
    return { status: 'BLOCKED', blockingCount: blocking, advisoryCount: advisory, boundaryChecked: boundary.checked, summary: `Art. 15 controls failed: ${reasons.join('; ')}.`, findings: reasons, notCheckedReason: null };
  }
  if (dishonest || !boundary.checked || boundary.notChecked) {
    const reason = dishonest ? 'Security scan was report-only, interrupted, budget-limited, or incomplete' : 'Prompt and agent execution boundary checks were not executed';
    return { status: 'NOT CHECKED', blockingCount: 0, advisoryCount: advisory, boundaryChecked: boundary.checked, summary: `${reason}; Art. 15 cannot be marked PASSED.`, findings: [], notCheckedReason: reason };
  }
  return advisory > 0
    ? { status: 'ADVISORY', blockingCount: 0, advisoryCount: advisory, boundaryChecked: true, summary: `Zero blocking AST/CFG findings (${advisory} advisory notice(s)).`, findings: [`${advisory} advisory security notice(s)`], notCheckedReason: null }
    : { status: 'PASSED', blockingCount: 0, advisoryCount: 0, boundaryChecked: true, summary: 'Zero blocking AST/CFG security findings and all prompt/agent boundary checks passed.', findings: [], notCheckedReason: null };
}

function evaluateArt53(assets, hasInv, art11, riskTier) {
  const counts = { modelWeights: 0, promptTemplates: 0, datasetRefs: 0, agentToolManifests: 0, aiLibraries: 0, shadowCount: 0, unpinnedCount: 0 };
  const kindMap = { 'model-weight': 'modelWeights', 'prompt-template': 'promptTemplates', 'dataset-ref': 'datasetRefs', 'agent-tool-manifest': 'agentToolManifests' };
  for (const a of assets) { counts[kindMap[a.kind] || 'aiLibraries'] += 1; if (a.shadow) counts.shadowCount += 1; if (!a.pinned) counts.unpinnedCount += 1; }
  if (!hasInv) return { status: 'NOT CHECKED', counts, summary: 'AIBOM and inventory omitted; supply-chain provenance could not be verified.', findings: [], notCheckedReason: 'AI supply-chain inventory omitted' };
  const shadowItems = assets.filter((a) => a.shadow); const unpinnedItems = assets.filter((a) => !a.pinned);
  if (shadowItems.length > 0) return { status: 'BLOCKED', counts, summary: `Detected ${shadowItems.length} shadow or unapproved AI component(s).`, findings: shadowItems.map((a) => `Shadow AI component "${a.name}" (${a.kind})`), notCheckedReason: null };
  if (unpinnedItems.length > 0) return { status: riskTier === 'high-risk' || riskTier === 'gpai' ? 'BLOCKED' : 'ADVISORY', counts, summary: `Detected ${unpinnedItems.length} unpinned AI component(s) lacking SHA-256 digests.`, findings: unpinnedItems.map((a) => `Unpinned AI component "${a.name}" (${a.kind})`), notCheckedReason: null };
  if (art11.notCheckedEntries.length > 0) return { status: 'NOT CHECKED', counts, summary: 'AIBOM scan skipped files; supply-chain provenance incomplete.', findings: [], notCheckedReason: 'Incomplete AIBOM scan coverage' };
  return { status: 'PASSED', counts, summary: `All ${assets.length} AI supply-chain component(s) are cataloged and SHA-256 pinned with zero shadow components.`, findings: [], notCheckedReason: null };
}

/** Evaluate EU AI Act (Regulation (EU) 2024/1689) conformity readiness with strict four-state honesty. */
function evaluateAiActReadiness(inputs = {}, opts = {}) {
  const raw = isPlainObj(inputs) ? inputs : {};
  const riskTier = resolveRiskTier(raw, opts);
  const art11 = evaluateArt11(raw.aibom, raw.inventory, riskTier);
  const assets = collectInventoryAssets(art11.aibomDoc, raw.inventory, riskTier);
  const art12 = evaluateArt12(raw.attestations, raw, opts);
  const trustRecord = raw.trustContext || raw.trust || (isPlainObj(raw.oversightReviews) && raw.oversightReviews.trustContext) || (isPlainObj(raw.securitySummary) && raw.securitySummary.trust) || null;
  const art14 = evaluateArt14(raw.oversightReviews, assets, art12, trustRecord, riskTier);
  const art15 = evaluateArt15(raw.securitySummary);
  const art53 = evaluateArt53(assets, !isNotCheckedMarker(raw.aibom) || !isNotCheckedMarker(raw.inventory), art11, riskTier);
  const evaluations = { 'ART-11': art11, 'ART-12': art12, 'ART-14': art14, 'ART-15': art15, 'ART-53': art53 };
  const articles = {}; const summary = { passed: 0, blocked: 0, advisory: 0, notChecked: 0, total: ARTICLE_ORDER.length };
  const blockers = []; const advisories = []; const notCheckedReasons = [];
  for (const id of ARTICLE_ORDER) {
    const meta = EU_AI_ACT_ARTICLES[id]; const ev = evaluations[id];
    articles[id] = { id, article: meta.article, title: meta.title, regulationRef: meta.regulationRef, status: ev.status, summary: ev.summary, findings: ev.findings };
    if (ev.status === 'PASSED') summary.passed += 1;
    else if (ev.status === 'BLOCKED') { summary.blocked += 1; for (const f of ev.findings) blockers.push(`${id}: ${f}`); }
    else if (ev.status === 'ADVISORY') { summary.advisory += 1; for (const f of ev.findings) advisories.push(`${id}: ${f}`); }
    else { summary.notChecked += 1; notCheckedReasons.push(`${id}: ${ev.notCheckedReason || ev.summary}`); }
  }
  const verdict = summary.blocked > 0 ? 'BLOCKED' : (summary.notChecked > 0 ? 'NOT CHECKED' : (summary.advisory > 0 ? 'ADVISORY' : 'PASSED'));
  return {
    schemaVersion: SCHEMA_VERSION, regulation: REGULATION_ID, evaluatedAt: String((opts && opts.evaluatedAt) || raw.evaluatedAt || new Date().toISOString()),
    systemName: String(raw.systemName || raw.repo || raw.repository || (opts && opts.repo) || 'unspecified-system'),
    commitSha: raw.commitSha || (opts && opts.commitSha) ? String(raw.commitSha || opts.commitSha) : null,
    riskTier, verdict, summary, aibomDigest: art11.aibomDigest, articles, oversightLog: art14.oversightLog, inventorySummary: art53.counts,
    auditTrail: { totalAttestations: art12.records.length, verifiedCount: art12.verifiedCount, tamperedCount: art12.tamperedCount, records: art12.records },
    trustContext: { mode: art14.trustMode, softenedCount: art14.softenedCount, disclosure: art14.trustDisclosure },
    blockers, advisories, notCheckedReasons,
  };
}

function validateDossierIntegrity(dossier) {
  if (!isPlainObj(dossier) || dossier.schemaVersion !== SCHEMA_VERSION) return `Invalid dossier schemaVersion "${dossier && dossier.schemaVersion}"`;
  if (!VALID_VERDICTS.includes(dossier.verdict)) return `Invalid dossier verdict "${dossier.verdict}"`;
  if (!VALID_RISK_TIERS.includes(dossier.riskTier)) return `Invalid dossier riskTier "${dossier.riskTier}"`;
  if (!isPlainObj(dossier.articles)) return 'Dossier missing articles map';
  let hasBlocked = false; let hasNotChecked = false;
  for (const id of ARTICLE_ORDER) {
    const a = dossier.articles[id];
    if (!isPlainObj(a) || !VALID_VERDICTS.includes(a.status)) return `Dossier article ${id} missing valid status`;
    if (a.status === 'BLOCKED') hasBlocked = true;
    if (a.status === 'NOT CHECKED') hasNotChecked = true;
  }
  return dossier.verdict === 'PASSED' && (hasBlocked || hasNotChecked) ? 'Four-state honesty violation: dossier cannot claim PASSED while an article is BLOCKED or NOT CHECKED' : null;
}

/** Sign an EU AI Act conformity dossier as an Ed25519 DSSE v1 / in-toto Statement v1 envelope. */
function signAiActDossier(dossier, privateKeyPem, opts = {}) {
  const err = validateDossierIntegrity(dossier);
  if (err) throw new Error(err);
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = typeof privateKeyPem === 'object' && privateKeyPem.type === 'private' ? privateKeyPem : crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const digest = { sha256: sha256Hex(canonicalJson(dossier)) };
  const commitSha = (opts && opts.commitSha) || dossier.commitSha;
  if (commitSha) digest.gitCommit = String(commitSha);
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: String((opts && opts.repo) || dossier.systemName || 'eu-ai-act-system'), digest }], predicateType: EU_AI_ACT_PREDICATE_TYPE, predicate: dossier };
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

/** Verify a signed EU AI Act conformity DSSE v1 Ed25519 envelope fail-closed. */
function verifyAiActDossier(envelope, publicKeyPem, expected = {}) {
  if (!isPlainObj(envelope)) return failVerify('Dossier envelope is not a JSON object');
  if (!publicKeyPem) return failVerify('No trusted Ed25519 public key supplied', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return failVerify(`Unsupported DSSE payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return failVerify('DSSE payload is missing or not canonical base64');
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return failVerify('DSSE envelope missing signatures array');
  let pubKey; let expectedKeyId;
  try {
    pubKey = typeof publicKeyPem === 'object' && publicKeyPem.type === 'public' ? publicKeyPem : crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return failVerify(`Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return failVerify(`Invalid public key PEM: ${err.message}`); }
  const matching = envelope.signatures.filter((s) => isPlainObj(s) && safeHexEqual(s.keyid, expectedKeyId));
  if (matching.length === 0) return failVerify(`DSSE keyid mismatch: no signature matches trusted key "${expectedKeyId}"`);
  const pae = dssePae(envelope.payloadType, payloadBuf);
  let verified = false;
  for (const entry of matching) {
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try { if (crypto.verify(null, pae, pubKey, sigBuf)) { verified = true; break; } } catch (err) { return failVerify(`Ed25519 verification error: ${err.message}`); }
  }
  if (!verified) return failVerify('DSSE Ed25519 signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return failVerify(`Decoded DSSE payload is not valid JSON: ${err.message}`); }
  if (!isPlainObj(statement) || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== EU_AI_ACT_PREDICATE_TYPE) return failVerify('Invalid in-toto statement type or EU AI Act predicateType');
  if (!Array.isArray(statement.subject) || statement.subject.length === 0 || !isPlainObj(statement.subject[0].digest)) return failVerify('in-toto statement missing subject digest');
  const dossierErr = validateDossierIntegrity(statement.predicate);
  if (dossierErr) return failVerify(dossierErr);
  const recomputedSha = sha256Hex(canonicalJson(statement.predicate));
  if (!safeHexEqual(statement.subject[0].digest.sha256, recomputedSha)) return failVerify('Subject SHA-256 digest does not match dossier predicate');
  if (expected.requireVerdict && statement.predicate.verdict !== expected.requireVerdict) return failVerify(`Verdict mismatch: required "${expected.requireVerdict}", got "${statement.predicate.verdict}"`);
  if (expected.commitSha && statement.subject[0].digest.gitCommit !== expected.commitSha) return failVerify(`Commit SHA mismatch: expected "${expected.commitSha}"`);
  return {
    ok: true, status: 'verified', keyId: expectedKeyId, keyid: expectedKeyId, verdict: statement.predicate.verdict, riskTier: statement.predicate.riskTier,
    dossierSha256: recomputedSha, statement, dossier: statement.predicate,
    reason: `DSSE v1 Ed25519 EU AI Act conformity dossier verified (keyid=${expectedKeyId}, verdict=${statement.predicate.verdict})`,
  };
}

/** Render a clean, vendor-neutral compliance officer and engineering Markdown report. */
function renderAiActMarkdown(dossier) {
  const err = validateDossierIntegrity(dossier);
  if (err) throw new Error(err);
  const inv = dossier.inventorySummary || {};
  const lines = [
    `# EU AI Act Conformity & Human-Oversight Dossier — ${dossier.verdict}`, '',
    `- **Regulation:** ${dossier.regulation}`, `- **System / Repository:** \`${escapeMd(dossier.systemName)}\``,
    `- **Commit SHA:** \`${escapeMd(dossier.commitSha || 'unrecorded')}\``, `- **Risk Tier:** \`${dossier.riskTier}\``,
    `- **Overall Verdict:** \`${dossier.verdict}\``, `- **CycloneDX 1.6 AIBOM SHA-256:** \`${escapeMd(dossier.aibomDigest || 'NOT CHECKED')}\``,
    `- **Evaluated At:** \`${escapeMd(dossier.evaluatedAt)}\``, '',
    '## Article Conformity Matrix', '', '| Article | Control Domain | Status | Summary |', '| --- | --- | --- | --- |',
    ...ARTICLE_ORDER.map((id) => { const a = dossier.articles[id]; return `| \`${a.id}\` | ${escapeMd(a.title)} | \`${a.status}\` | ${escapeMd(a.summary)} |`; }), '',
    '## Human Oversight & Accountability Log', '',
  ];
  if (Array.isArray(dossier.oversightLog) && dossier.oversightLog.length > 0) {
    lines.push('| Asset | Kind | High-Risk | Reviewer | Review Status | DSSE Trail | Compliant |', '| --- | --- | --- | --- | --- | --- | --- |',
      ...dossier.oversightLog.map((e) => `| \`${escapeMd(e.assetId)}\` | ${escapeMd(e.kind)} | ${e.highRisk ? 'yes' : 'no'} | ${escapeMd(e.reviewer || 'unassigned')} | \`${escapeMd(e.reviewStatus)}\` | \`${escapeMd(e.dsseStatus)}\` | ${e.compliant ? 'yes' : 'no'} |`), '');
  } else lines.push('No AI components recorded in the oversight log.', '');
  lines.push(
    '## Supply-Chain Provenance & Inventory Summary', '',
    `- **Model Weights:** ${inv.modelWeights || 0} | **Prompt Templates:** ${inv.promptTemplates || 0} | **Dataset Refs:** ${inv.datasetRefs || 0} | **Agent Tool Manifests:** ${inv.agentToolManifests || 0}`,
    `- **Shadow / Unapproved Components:** ${inv.shadowCount || 0} | **Unpinned Components:** ${inv.unpinnedCount || 0}`, '',
  );
  if (Array.isArray(dossier.blockers) && dossier.blockers.length > 0) lines.push('## Blocking Deficiencies', '', ...dossier.blockers.map((b) => `- ${escapeMd(b)}`), '');
  lines.push('## Coverage Honesty (NOT CHECKED)', '', ...(Array.isArray(dossier.notCheckedReasons) && dossier.notCheckedReasons.length > 0
    ? dossier.notCheckedReasons.map((r) => `- ${escapeMd(r)}`)
    : ['All five EU AI Act control articles were evaluated with zero `NOT CHECKED` gaps.']), '');
  lines.push(
    '## Cryptographic Audit Trail', '',
    `- **Verified DSSE Attestations:** ${dossier.auditTrail ? dossier.auditTrail.verifiedCount : 0} / ${dossier.auditTrail ? dossier.auditTrail.totalAttestations : 0} (Tampered: ${dossier.auditTrail ? dossier.auditTrail.tamperedCount : 0})`,
    `- **Dossier DSSE Predicate Type:** \`${EU_AI_ACT_PREDICATE_TYPE}\``, '',
  );
  return lines.join('\n');
}

module.exports = {
  SCHEMA_VERSION, REGULATION_ID, EU_AI_ACT_PREDICATE_TYPE, VALID_RISK_TIERS, VALID_VERDICTS, EU_AI_ACT_ARTICLES,
  evaluateAiActReadiness, signAiActDossier, verifyAiActDossier, renderAiActMarkdown,
};
