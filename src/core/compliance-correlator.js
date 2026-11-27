'use strict';

/**
 * Offline Deterministic Compliance Findings Correlator (`compliance-correlator.js`).
 * Merges external OASIS SARIF 2.1.0 logs, manual pentest findings, posture
 * checks, and GateTest AST/CFG findings into an Ed25519 DSSE-signed dossier.
 */

const crypto = require('crypto');
const { validateSarif210 } = require('./sarif-validator');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const SCHEMA_VERSION = '1.0.0';
const CORRELATED_PREDICATE_TYPE = 'https://gatetest.io/attestations/correlated-compliance-dossier/v1';
const SEVERITY_RANK = Object.freeze({ critical: 0, high: 1, medium: 2, low: 3, info: 4 });
const VALID_SEVERITIES = new Set(Object.keys(SEVERITY_RANK));
const SEVERITY_ALIASES = Object.freeze({ error: 'high', warning: 'medium', warn: 'medium', note: 'low', none: 'info' });
const VALID_MANUAL_STATUSES = new Set(['open', 'remediated', 'accepted']);
const VALID_VERDICTS = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);

const CWE_RE = /\bCWE-(\d{1,6})\b/i;
const HAS_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const TARGET_LINE_RE = /^(.+?):(\d+)$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const escMd = (v) => String(v === undefined || v === null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const strTrim = (v, fb = null) => (typeof v === 'string' && v.trim() ? v.trim() : fb);
const pushUnique = (arr, val) => { if (val !== undefined && val !== null && !arr.includes(val)) arr.push(val); };
const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const safeHexEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}
function normalizeArtifactPath(raw) {
  if (typeof raw !== 'string') return '';
  let out = raw.trim().replace(/\\/g, '/');
  while (out.startsWith('./')) out = out.slice(2);
  return out;
}
function extractCwe(...candidates) {
  for (const cand of candidates) {
    if (Array.isArray(cand)) { const nested = extractCwe(...cand); if (nested) return nested; }
    else if (typeof cand === 'string') { const m = CWE_RE.exec(cand); if (m) return `CWE-${m[1]}`; }
  }
  return null;
}
const normalizeSeverity = (raw, fb = 'medium') => { const low = strTrim(raw, '').toLowerCase(); return VALID_SEVERITIES.has(low) ? low : (SEVERITY_ALIASES[low] || fb); };

function severityFromSarif(result, rule) {
  const rp = (result && result.properties) || {};
  const dp = (rule && rule.properties) || {};
  if (typeof rp.severity === 'string' && VALID_SEVERITIES.has(rp.severity.toLowerCase())) return rp.severity.toLowerCase();
  const rawScore = rp['security-severity'] !== undefined ? rp['security-severity'] : dp['security-severity'];
  if (rawScore !== undefined && rawScore !== null && rawScore !== '') {
    const secScore = typeof rawScore === 'number' ? rawScore : parseFloat(String(rawScore));
    if (Number.isFinite(secScore) && secScore >= 0) return secScore >= 9.0 ? 'critical' : (secScore >= 7.0 ? 'high' : (secScore >= 4.0 ? 'medium' : (secScore > 0 ? 'low' : 'info')));
  }
  return normalizeSeverity(result && result.level, 'medium');
}

function computeFindingFingerprint(item) {
  const ruleId = String((item && item.ruleId) || '').trim();
  const normPath = normalizeArtifactPath((item && (item.file || item.target)) || '');
  const lineTok = item && Number.isInteger(item.line) && item.line >= 1 ? String(item.line) : '';
  const detail = item && item.cwe ? String(item.cwe).toUpperCase() : String((item && item.message) || '').trim().slice(0, 200);
  return sha256Hex([ruleId, normPath, lineTok, detail].join('|'));
}

const deriveStanding = (sev, explicit, status = 'open') => (status === 'remediated' || status === 'accepted')
  ? 'ADVISORY'
  : (explicit === 'BLOCKED' || explicit === 'ADVISORY' ? explicit : ((sev === 'critical' || sev === 'high') ? 'BLOCKED' : 'ADVISORY'));

const verdictFromCounts = (valid, blocking, advisory, notCheckedCount) => (valid === 0 ? 'NOT CHECKED' : (blocking > 0 ? 'BLOCKED' : (notCheckedCount > 0 ? 'NOT CHECKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED'))));

/** Validate and normalize an OASIS SARIF 2.1.0 log into canonical findings. */
function ingestSarifFindings(sarifDoc, sourceLabel = 'external-sarif') {
  const label = strTrim(sourceLabel, 'external-sarif');
  const failSarif = (errors) => ({ ok: false, verdict: 'NOT CHECKED', source: label, tools: [], errors, findings: [] });
  let parsed = sarifDoc;
  if (typeof sarifDoc === 'string') {
    try { parsed = JSON.parse(sarifDoc); } catch (err) { return failSarif([`Invalid SARIF JSON: ${err.message}`]); }
  }
  const validation = validateSarif210(parsed);
  if (!validation.ok) return failSarif(validation.errors);

  const findings = []; const tools = new Set();
  for (const run of parsed.runs) {
    const driver = run.tool.driver;
    const toolName = String(driver.name).trim();
    tools.add(toolName);
    const ruleMap = new Map((driver.rules || []).map((rule) => [rule.id, rule]));
    for (const res of run.results || []) {
      const rule = ruleMap.get(res.ruleId);
      const locs = (res.locations || []).map((loc) => {
        const phys = (loc && loc.physicalLocation) || {}; const reg = phys.region || {};
        return { uri: normalizeArtifactPath(phys.artifactLocation && phys.artifactLocation.uri), startLine: Number.isInteger(reg.startLine) ? reg.startLine : null, endLine: Number.isInteger(reg.endLine) ? reg.endLine : null, startColumn: Number.isInteger(reg.startColumn) ? reg.startColumn : null };
      });
      const primary = locs[0] || { uri: '', startLine: null };
      const severity = severityFromSarif(res, rule);
      const rp = (res && res.properties) || {}; const dp = (rule && rule.properties) || {};
      const canonical = {
        ruleId: res.ruleId.trim(), tool: toolName, source: label, sourceType: 'external-sarif', severity,
        standing: deriveStanding(severity, rp.standing, 'open'), file: primary.uri, line: primary.startLine,
        cwe: extractCwe(rp.cwe, rp.tags, dp.cwe, dp.tags, res.ruleId, res.message.text), message: res.message.text.trim(), locations: locs,
      };
      canonical.fingerprint = computeFindingFingerprint(canonical);
      findings.push(canonical);
    }
  }
  const blocking = findings.filter((f) => f.standing === 'BLOCKED').length;
  return { ok: true, verdict: verdictFromCounts(1, blocking, findings.length - blocking, 0), source: label, tools: [...tools].sort(cmpStr), errors: [], findings };
}

function validateManualEntry(entry) {
  if (!isPlainObj(entry)) return ['entry must be a plain object'];
  const errs = [];
  if (!strTrim(entry.id)) errs.push('id must be a non-empty string');
  if (!strTrim(entry.title)) errs.push('title must be a non-empty string');
  if (!VALID_SEVERITIES.has(strTrim(entry.severity, '').toLowerCase())) errs.push(`severity "${entry.severity}" must be critical|high|medium|low|info`);
  const tgt = strTrim(entry.target, '');
  if (!tgt || CONTROL_CHAR_RE.test(tgt)) errs.push('target must be a printable non-empty string');
  else if (!HAS_SCHEME_RE.test(tgt) && tgt.replace(/\\/g, '/').split('/').some((seg) => seg === '..')) errs.push('target must not contain parent-directory traversal segments');
  if (!VALID_MANUAL_STATUSES.has(strTrim(entry.status, '').toLowerCase())) errs.push(`status "${entry.status}" must be open|remediated|accepted`);
  if (entry.cwe !== undefined && entry.cwe !== null && !extractCwe(entry.cwe)) errs.push(`cwe "${entry.cwe}" must match CWE-<number>`);
  if (entry.remediation !== undefined && entry.remediation !== null && typeof entry.remediation !== 'string') errs.push('remediation must be a string');
  if (entry.evidenceRef !== undefined && entry.evidenceRef !== null && typeof entry.evidenceRef !== 'string') errs.push('evidenceRef must be a string');
  return errs;
}

/** Strictly validate and normalize human-authored authorized pentest findings. */
function ingestManualFindings(items, assessorInfo = {}) {
  const info = isPlainObj(assessorInfo) ? assessorInfo : {};
  const assessor = { assessor: strTrim(info.assessor, 'authorized-assessor'), organization: strTrim(info.organization), engagementId: strTrim(info.engagementId), assessmentDate: strTrim(info.assessmentDate), scope: strTrim(info.scope) };
  if (!Array.isArray(items)) {
    const reason = 'Manual findings input must be an array';
    return { ok: false, verdict: 'NOT CHECKED', assessor, findings: [], notChecked: [{ index: null, id: null, source: 'manual-pentest', reason }], errors: [reason] };
  }
  const findings = []; const notChecked = []; const errors = [];
  const toolName = assessor.organization || assessor.assessor;
  items.forEach((entry, idx) => {
    const errs = validateManualEntry(entry);
    if (errs.length > 0) {
      const reason = `manualFindings[${idx}]: ${errs.join('; ')}`;
      notChecked.push({ index: idx, id: entry && typeof entry.id === 'string' ? entry.id : null, source: 'manual-pentest', reason });
      errors.push(reason);
      return;
    }
    const rawTarget = entry.target.trim();
    let file = normalizeArtifactPath(rawTarget); let line = null;
    if (!HAS_SCHEME_RE.test(rawTarget)) {
      const m = TARGET_LINE_RE.exec(file);
      if (m && parseInt(m[2], 10) >= 1) { file = normalizeArtifactPath(m[1]); line = parseInt(m[2], 10); }
    }
    const severity = entry.severity.trim().toLowerCase(); const status = entry.status.trim().toLowerCase();
    const canonical = {
      ruleId: entry.id.trim(), tool: toolName, source: 'manual-pentest', sourceType: 'manual-pentest',
      severity, standing: deriveStanding(severity, null, status), status, file, target: rawTarget, line,
      cwe: entry.cwe ? extractCwe(entry.cwe) : extractCwe(entry.title), message: entry.title.trim(),
      remediation: strTrim(entry.remediation), evidenceRef: strTrim(entry.evidenceRef),
      locations: [{ uri: file, startLine: line, endLine: null, startColumn: null }], assessor,
    };
    canonical.fingerprint = computeFindingFingerprint(canonical);
    findings.push(canonical);
  });
  const blocking = findings.filter((f) => f.standing === 'BLOCKED').length;
  return { ok: notChecked.length === 0, verdict: verdictFromCounts((items.length === 0 || findings.length > 0) ? 1 : 0, blocking, findings.length - blocking, notChecked.length), assessor, findings, notChecked, errors };
}
function normalizeInternalFinding(raw, sourceType, defaultTool) {
  if (!isPlainObj(raw)) return null;
  const ruleId = String(raw.ruleId || raw.id || raw.name || 'unknown-rule').trim();
  const file = normalizeArtifactPath(raw.file || raw.target || raw.url || '');
  const line = Number.isInteger(raw.line) && raw.line >= 1 ? raw.line : null;
  const severity = normalizeSeverity(raw.severity, 'medium');
  const finding = {
    ruleId, tool: String(raw.tool || raw.module || defaultTool).trim(), source: sourceType, sourceType, severity,
    standing: deriveStanding(severity, raw.standing, raw.status || 'open'), file, line,
    cwe: extractCwe(raw.cwe, raw.tags, ruleId, raw.message, raw.title), message: String(raw.message || raw.title || ruleId).trim(),
    locations: file ? [{ uri: file, startLine: line, endLine: null, startColumn: null }] : [],
  };
  finding.fingerprint = computeFindingFingerprint(finding);
  return finding;
}

function flattenGatetestInput(items) {
  const out = [];
  for (const item of items) {
    const entries = (isPlainObj(item) && Array.isArray(item.checks))
      ? item.checks.filter((c) => c && c.passed !== true && c.suppressed !== true).map((c) => ({ ...c, module: c.module || item.module }))
      : [item];
    const fallbackTool = (isPlainObj(item) && item.module) || 'gatetest-ast';
    for (const entry of entries) { const norm = normalizeInternalFinding(entry, 'gatetest', fallbackTool); if (norm) out.push(norm); }
  }
  return out;
}

function findingsOverlap(cluster, incoming) {
  if (cluster.fingerprints.includes(incoming.fingerprint)) return true;
  if (!cluster.file || !incoming.file || cluster.file !== incoming.file) return false;
  if (cluster.cwe && incoming.cwe && cluster.cwe === incoming.cwe && (cluster.line === incoming.line || cluster.line === null || incoming.line === null)) return true;
  return cluster.line !== null && incoming.line !== null && cluster.line === incoming.line && cluster.relatedRuleIds.some((id) => id.toLowerCase() === incoming.ruleId.toLowerCase());
}

const compareFindingOrder = (a, b) => (SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]) || cmpStr(a.file || '', b.file || '')
  || ((a.line !== null ? a.line : Number.MAX_SAFE_INTEGER) - (b.line !== null ? b.line : Number.MAX_SAFE_INTEGER))
  || cmpStr(a.ruleId, b.ruleId) || cmpStr(a.fingerprint, b.fingerprint);

function mergeIntoCluster(existing, item, tag) {
  pushUnique(existing.fingerprints, item.fingerprint); pushUnique(existing.relatedRuleIds, item.ruleId);
  pushUnique(existing.tools, item.tool); pushUnique(existing.sources, item.source);
  pushUnique(existing.sourceTypes, item.sourceType); pushUnique(existing.corroboratedBy, tag); pushUnique(existing.evidenceRefs, item.evidenceRef);
  if (SEVERITY_RANK[item.severity] < SEVERITY_RANK[existing.severity]) existing.severity = item.severity;
  if (item.standing === 'BLOCKED') existing.standing = 'BLOCKED';
  if (existing.line === null && item.line !== null) existing.line = item.line;
  if (!existing.cwe && item.cwe) existing.cwe = item.cwe;
  if (!existing.remediation && item.remediation) existing.remediation = item.remediation;
  for (const loc of item.locations || []) { if (!existing.locations.some((l) => l.uri === loc.uri && l.startLine === loc.startLine)) existing.locations.push(loc); }
}

/** Correlate, deduplicate, and rank findings across all compliance sources. */
function correlateComplianceFindings(sources, opts = {}) {
  const generatedAt = opts.generatedAt !== undefined ? opts.generatedAt : new Date().toISOString();
  const subject = String(opts.subject || opts.repo || 'compliance-dossier');
  const notChecked = []; const sourcesIngested = []; const rawFindings = [];
  let validSourceCount = 0;
  const addSource = (list, meta) => { rawFindings.push(...list); validSourceCount += 1; sourcesIngested.push({ ...meta, count: list.length }); };

  if (!isPlainObj(sources)) { notChecked.push({ source: 'input', reason: 'Compliance sources must be an object' }); }
  else {
    if (sources.gatetestFindings !== undefined && sources.gatetestFindings !== null) {
      if (!Array.isArray(sources.gatetestFindings)) notChecked.push({ source: 'gatetest', reason: 'gatetestFindings must be an array' });
      else addSource(flattenGatetestInput(sources.gatetestFindings), { sourceType: 'gatetest', label: 'gatetest' });
    }
    if (sources.postureFindings !== undefined && sources.postureFindings !== null) {
      if (!Array.isArray(sources.postureFindings)) notChecked.push({ source: 'posture', reason: 'postureFindings must be an array' });
      else addSource(sources.postureFindings.map((f) => normalizeInternalFinding(f, 'posture', 'web-posture')).filter(Boolean), { sourceType: 'posture', label: 'posture' });
    }
    if (sources.externalSarifDocs !== undefined && sources.externalSarifDocs !== null) {
      if (!Array.isArray(sources.externalSarifDocs)) notChecked.push({ source: 'external-sarif', reason: 'externalSarifDocs must be an array' });
      else sources.externalSarifDocs.forEach((entry, idx) => {
        const isWrap = isPlainObj(entry) && ('doc' in entry || 'sarif' in entry);
        const doc = isWrap ? (entry.doc !== undefined ? entry.doc : entry.sarif) : entry;
        const label = isWrap && (entry.sourceLabel || entry.label) ? String(entry.sourceLabel || entry.label) : `external-sarif-${idx + 1}`;
        const res = ingestSarifFindings(doc, label);
        if (!res.ok) notChecked.push({ source: label, reason: res.errors.join('; '), errors: res.errors });
        else addSource(res.findings, { sourceType: 'external-sarif', label, tools: res.tools });
      });
    }
    if (sources.manualFindings !== undefined && sources.manualFindings !== null) {
      const isWrap = isPlainObj(sources.manualFindings) && 'items' in sources.manualFindings;
      const items = isWrap ? sources.manualFindings.items : sources.manualFindings;
      const res = ingestManualFindings(items, isWrap ? sources.manualFindings.assessorInfo : opts.assessorInfo);
      notChecked.push(...res.notChecked);
      if (Array.isArray(items) && (res.findings.length > 0 || res.notChecked.length === 0)) addSource(res.findings, { sourceType: 'manual-pentest', label: 'manual-pentest', assessor: res.assessor.assessor });
    }
  }

  rawFindings.sort(compareFindingOrder);
  const clusters = [];
  for (const item of rawFindings) {
    const tag = `${item.sourceType}:${item.tool}`;
    const existing = clusters.find((c) => findingsOverlap(c, item));
    if (existing) mergeIntoCluster(existing, item, tag);
    else clusters.push({
      fingerprint: item.fingerprint, fingerprints: [item.fingerprint], ruleId: item.ruleId, relatedRuleIds: [item.ruleId],
      tool: item.tool, tools: [item.tool], source: item.source, sources: [item.source], sourceTypes: [item.sourceType],
      corroboratedBy: [tag], severity: item.severity, standing: item.standing, file: item.file, line: item.line,
      cwe: item.cwe, message: item.message, remediation: item.remediation || null,
      evidenceRefs: item.evidenceRef ? [item.evidenceRef] : [], locations: [...(item.locations || [])],
    });
  }

  const findings = clusters.map((c) => ({
    fingerprint: c.fingerprint, ruleId: c.ruleId, relatedRuleIds: [...c.relatedRuleIds].sort(cmpStr), tool: c.tool, tools: [...c.tools].sort(cmpStr),
    source: c.source, sources: [...c.sources].sort(cmpStr), sourceTypes: [...c.sourceTypes].sort(cmpStr), corroborated: c.corroboratedBy.length >= 2,
    corroboratedBy: [...c.corroboratedBy].sort(cmpStr), severity: c.severity, standing: c.standing, file: c.file, line: c.line, cwe: c.cwe,
    message: c.message, remediation: c.remediation, evidenceRefs: [...c.evidenceRefs].sort(cmpStr),
    locations: [...c.locations].sort((a, b) => cmpStr(a.uri || '', b.uri || '') || ((a.startLine || 0) - (b.startLine || 0))),
  })).sort(compareFindingOrder);

  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  const bySource = { gatetest: 0, posture: 0, 'external-sarif': 0, 'manual-pentest': 0 };
  let blockingCount = 0; let advisoryCount = 0; let corroboratedCount = 0;
  for (const f of findings) {
    bySeverity[f.severity] += 1; if (f.standing === 'BLOCKED') blockingCount += 1; else advisoryCount += 1;
    if (f.corroborated) corroboratedCount += 1;
    for (const st of f.sourceTypes) { if (Object.prototype.hasOwnProperty.call(bySource, st)) bySource[st] += 1; }
  }
  return {
    schemaVersion: SCHEMA_VERSION, verdict: verdictFromCounts(validSourceCount, blockingCount, advisoryCount, notChecked.length), subject, generatedAt,
    findingsDigest: sha256Hex(canonicalJson(findings)), sourcesIngested, findings, notChecked,
    summary: { findingCount: findings.length, rawFindingCount: rawFindings.length, deduplicatedCount: rawFindings.length - findings.length, blockingCount, advisoryCount, corroboratedCount, notCheckedCount: notChecked.length, validSourceCount, bySource, bySeverity },
  };
}

function validateDossierHonesty(dossier) {
  if (!isPlainObj(dossier)) return 'Dossier must be a JSON object';
  if (!VALID_VERDICTS.has(dossier.verdict)) return `Invalid dossier verdict "${dossier.verdict}"`;
  if (!Array.isArray(dossier.findings) || !Array.isArray(dossier.notChecked) || !dossier.summary) return 'Dossier missing required fields';
  if (dossier.verdict === 'PASSED' && (dossier.summary.validSourceCount === 0 || dossier.summary.blockingCount > 0 || dossier.notChecked.length > 0)) return 'Honesty violation: PASSED dossier cannot have 0 valid sources, blocking findings, or notChecked items';
  return null;
}

/** Sign a correlated compliance dossier as a DSSE v1 Ed25519 in-toto envelope. */
function signCorrelatedDossier(dossier, privateKeyPem, opts = {}) {
  const err = validateDossierHonesty(dossier);
  if (err) throw new Error(err);
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const dossierSha256 = sha256Hex(canonicalJson(dossier));
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: String(opts.subjectName || dossier.subject || 'correlated-compliance-dossier'), digest: { sha256: dossierSha256 } }],
    predicateType: CORRELATED_PREDICATE_TYPE,
    predicate: { schemaVersion: dossier.schemaVersion || SCHEMA_VERSION, verdict: dossier.verdict, generatedAt: dossier.generatedAt || null, dossierSha256, findingsDigest: dossier.findingsDigest, summary: dossier.summary, dossier },
  };
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

/** Offline Ed25519 verification of a correlated compliance dossier DSSE envelope. */
function verifyCorrelatedDossier(envelope, publicKeyPem, expected = {}) {
  const fail = (reason, status = 'INVALID') => ({ ok: false, status, reason });
  if (!isPlainObj(envelope)) return fail('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return fail('No trusted Ed25519 public key provided', 'NOT CHECKED');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or not canonical base64');
  if (!Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('DSSE envelope missing signatures');

  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }

  const matching = envelope.signatures.filter((s) => isPlainObj(s) && safeHexEqual(s.keyid, expectedKeyId));
  if (!matching.length) return fail(`DSSE keyid mismatch for trusted public key "${expectedKeyId}"`);
  const pae = dssePae(envelope.payloadType, payloadBuf);
  if (!matching.some((e) => { const b = decodeStrictBase64(e.sig); return Boolean(b && b.length === 64 && crypto.verify(null, pae, pubKey, b)); })) return fail('DSSE Ed25519 signature verification failed');

  let stmt;
  try { stmt = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Decoded DSSE payload is invalid JSON: ${err.message}`); }
  if (!stmt || stmt._type !== IN_TOTO_STATEMENT_TYPE || stmt.predicateType !== CORRELATED_PREDICATE_TYPE) return fail('DSSE statement _type or predicateType mismatch');
  const pred = stmt.predicate; const sub = Array.isArray(stmt.subject) ? stmt.subject[0] : null;
  if (!pred || !sub || !sub.digest || !pred.dossier) return fail('DSSE statement missing subject digest or dossier payload');
  const honestyErr = validateDossierHonesty(pred.dossier);
  if (honestyErr) return fail(honestyErr);
  const actualSha = sha256Hex(canonicalJson(pred.dossier));
  if (!safeHexEqual(actualSha, pred.dossierSha256) || !safeHexEqual(actualSha, sub.digest.sha256)) return fail('Dossier digest mismatch between subject and predicate');
  if (expected.requireVerdict && pred.verdict !== expected.requireVerdict) return fail(`Verdict mismatch: required "${expected.requireVerdict}", got "${pred.verdict}"`);
  return { ok: true, status: 'VERIFIED', keyId: expectedKeyId, predicateType: stmt.predicateType, verdict: pred.verdict, dossierSha256: actualSha, statement: stmt, dossier: pred.dossier };
}

/** Render a clean, vendor-neutral Executive & Auditor Compliance Markdown dossier. */
function renderCorrelatedMarkdown(dossier) {
  const s = dossier.summary;
  const rows = [
    ['Verdict', `**${escMd(dossier.verdict)}**`], ['Subject', `\`${escMd(dossier.subject)}\``], ['Schema Version', `\`${escMd(dossier.schemaVersion)}\``],
    ['Findings Digest (SHA-256)', `\`${escMd(dossier.findingsDigest)}\``], ['Valid Sources Ingested', s.validSourceCount], ['Blocking Findings', s.blockingCount],
    ['Advisory Findings', s.advisoryCount], ['Corroborated (Multi-Source)', s.corroboratedCount], ['Deduplicated Duplicates', s.deduplicatedCount], ['Not Checked / Rejected Inputs', s.notCheckedCount],
  ];
  const lines = [
    '# Unified Compliance Verification Dossier', '', '## Executive Summary', '', '| Field | Value |', '| --- | --- |', ...rows.map(([k, v]) => `| ${k} | ${v} |`), '',
    '## Findings by Severity', '', '| Critical | High | Medium | Low | Info |', '| --- | --- | --- | --- | --- |',
    `| ${s.bySeverity.critical} | ${s.bySeverity.high} | ${s.bySeverity.medium} | ${s.bySeverity.low} | ${s.bySeverity.info} |`, '', '## Deduplicated Auditor Findings', '',
  ];
  if (!dossier.findings.length) lines.push('_No security or compliance findings recorded across ingested sources._', '');
  else {
    lines.push('| Severity | Standing | Corroborated | Rule ID | CWE | Location | Sources | Message |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const f of dossier.findings) lines.push(`| ${escMd(f.severity)} | ${escMd(f.standing)} | ${f.corroborated ? 'YES' : 'no'} | \`${escMd(f.ruleId)}\` | ${escMd(f.cwe || '-')} | \`${escMd(f.line ? `${f.file}:${f.line}` : (f.file || 'n/a'))}\` | ${escMd(f.corroboratedBy.join(', '))} | ${escMd(f.message)} |`);
    lines.push('');
  }
  lines.push('## NOT CHECKED / Incomplete Coverage Disclosures', '');
  if (!dossier.notChecked.length) lines.push('_All supplied compliance inputs passed structural validation._', '');
  else lines.push(...dossier.notChecked.map((nc) => `- **${escMd(nc.source || 'input')}**: ${escMd(nc.reason)}`), '');
  return lines.join('\n');
}

module.exports = {
  SCHEMA_VERSION, CORRELATED_PREDICATE_TYPE, SEVERITY_RANK, VALID_SEVERITIES, VALID_MANUAL_STATUSES, VALID_VERDICTS,
  normalizeArtifactPath, computeFindingFingerprint, ingestSarifFindings, ingestManualFindings,
  correlateComplianceFindings, signCorrelatedDossier, verifyCorrelatedDossier, renderCorrelatedMarkdown,
};
