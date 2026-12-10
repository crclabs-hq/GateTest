'use strict';
/**
 * Offline 7-Framework Regulatory Control Evidence Matrix Exporter.
 * Maps SARIF 2.1.0, CycloneDX SBOM/AIBOM/VEX, and Ed25519 DSSE attestations
 * across SOC2, ISO27001, PCI-DSS-4.0, HIPAA, EU-CRA, EU-AI-ACT, and NIST-SSDF.
 */
const fs = require('node:fs');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, canonicalJson, sha256Hex, safeHexEqual, signDsseStatement, verifyDsseStatement } = require('./dsse-envelope');
const { isExcludedDirAt } = require('./walk-excludes');
const { writeFileAtomic: canonicalWriteFileAtomic } = require('./atomic-write');
const { readRegularFileNoFollow } = require('./safe-fs');

const COMPLIANCE_MATRIX_SCHEMA = 'gatetest.compliance-evidence-matrix.v1';
const COMPLIANCE_MATRIX_PREDICATE_TYPE = 'https://gatetest.io/schemas/compliance-evidence-matrix/v1';
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_WALK_DEPTH = 8;
const MAX_WALK_FILES = 500;
const FORMULA_TRIGGER_RE = /^[\t\r=+\-@]|^\s+[=+\-@]/;
const SUPPORTED_FRAMEWORKS = Object.freeze(['SOC2', 'ISO27001', 'PCI-DSS-4.0', 'HIPAA', 'EU-CRA', 'EU-AI-ACT', 'NIST-SSDF']);

const CONTROL_CATALOG = Object.freeze([
  ['SOC2', 'CC6.1', 'Logical Access & Credential Protection', ['sarif'], ['auth', 'access', 'rbac', 'secret', 'jwt', 'session', 'cookie', 'cred', 'token', 'idor']],
  ['SOC2', 'CC7.1', 'System Monitoring & Vulnerability Detection', ['sarif', 'sbom'], ['vuln', 'cve', 'sqli', 'sql', 'xss', 'ssrf', 'inject', 'injection', 'taint', 'rce', 'cmd']],
  ['SOC2', 'CC8.1', 'Change Management & Signed Release Integrity', ['sarif', 'dsse'], ['ci', 'workflow', 'iac', 'docker', 'deploy', 'supply', 'integrity', 'tamper', 'attest']],
  ['ISO27001', 'A.8.9', 'Configuration & Hardening Management', ['sarif'], ['config', 'header', 'cors', 'csp', 'tls', 'crypto', 'docker', 'iac', 'terraform', 'k8s']],
  ['ISO27001', 'A.8.25', 'Secure Lifecycle & Artifact Provenance', ['sarif', 'sbom', 'dsse'], ['ci', 'supply', 'sbom', 'dep', 'cve', 'attest', 'provenance', 'build']],
  ['ISO27001', 'A.8.28', 'Secure Coding & Input Validation', ['sarif'], ['sqli', 'sql', 'xss', 'ssrf', 'inject', 'injection', 'taint', 'traversal', 'rce', 'eval']],
  ['PCI-DSS-4.0', '6.2.4', 'Prevention of Common Software Attacks', ['sarif'], ['sqli', 'sql', 'xss', 'ssrf', 'csrf', 'inject', 'injection', 'taint', 'auth', 'access', 'idor', 'secret', 'crypto']],
  ['PCI-DSS-4.0', '6.3.2', 'Bespoke & Third-Party Software Inventory', ['sbom'], ['sbom', 'cve', 'dep', 'vuln', 'supply', 'vex', 'license', 'package']],
  ['HIPAA', '164.312(a)(1)', 'Access Control & ePHI Isolation', ['sarif'], ['auth', 'access', 'rbac', 'idor', 'tenant', 'session', 'secret', 'pii', 'phi', 'crypto']],
  ['HIPAA', '164.312(b)', 'Audit Controls & Tamper-Evident Integrity', ['sarif', 'dsse'], ['audit', 'log', 'attest', 'tamper', 'integrity', 'trace', 'provenance']],
  ['EU-CRA', 'Annex-I-1', 'Security by Design & Known Vulnerability Elimination', ['sarif', 'sbom'], ['vuln', 'cve', 'sqli', 'sql', 'xss', 'ssrf', 'inject', 'injection', 'taint', 'secret', 'auth', 'crypto', 'rce']],
  ['EU-CRA', 'Art-13-SBOM', 'Machine-Readable SBOM & VEX Readiness', ['sbom', 'dsse'], ['sbom', 'vex', 'cve', 'dep', 'supply', 'cra']],
  ['EU-AI-ACT', 'Art-11-AIBOM', 'Technical Documentation & AI Bill of Materials', ['aibom'], ['aibom', 'ai', 'model', 'llm', 'prompt', 'mcp', 'agent', 'dataset']],
  ['EU-AI-ACT', 'Art-15-Cybersecurity', 'AI Robustness & Cybersecurity Controls', ['sarif', 'aibom', 'dsse'], ['ai', 'prompt', 'mcp', 'agent', 'llm', 'inject', 'injection', 'ssrf', 'secret', 'auth', 'taint']],
  ['NIST-SSDF', 'PO.3', 'Toolchain Verification & Cryptographic Attestation', ['dsse'], ['ci', 'attest', 'supply', 'workflow', 'provenance', 'tamper']],
  ['NIST-SSDF', 'PW.7', 'Code Review & Automated Security Verification', ['sarif'], ['sqli', 'sql', 'xss', 'ssrf', 'inject', 'injection', 'taint', 'auth', 'secret', 'crypto', 'rce']],
  ['NIST-SSDF', 'RV.1', 'Vulnerability Identification & Component Triage', ['sarif', 'sbom'], ['cve', 'vuln', 'vex', 'dep', 'sbom', 'supply', 'outdated']],
].map(([framework, controlId, title, domains, keywords]) => Object.freeze({ framework, controlId, title, domains, keywords })));

function validateEd25519PubKey(pem) {
  const probe = verifyDsseStatement({ payloadType: DSSE_PAYLOAD_TYPE, payload: 'e30=', signatures: [{ keyid: '00', sig: '00' }] }, pem);
  return /^(?:Expected ed25519|Invalid public key)/.test(probe.reason || '') ? { ok: false, reason: probe.reason } : { ok: true, pem };
}
function readRegularFileAtomic(targetPath, maxBytes = MAX_FILE_BYTES, ...rootArg) {
  const hasRoot = rootArg.length > 0 && rootArg[0] !== undefined;
  const res = readRegularFileNoFollow(targetPath, maxBytes, hasRoot ? (rootArg[0] === null ? '' : rootArg[0]) : null);
  if (res.ok) return { ok: true, buffer: res.buffer, bytes: res.bytes };
  const errMap = { 'symlink-refused': ['symlink-disallowed', `symlink-disallowed: ${targetPath}`], 'path-escape-refused': ['path-escape-refused', `Path escapes root: ${targetPath}`], 'not-found': ['file-not-found', `file-not-found: ${targetPath}`], 'not-regular-file': ['not-regular-file', `Not a regular file: ${targetPath}`], 'file-too-large': ['file-too-large', `File exceeds ${maxBytes} bytes: ${targetPath}`] };
  const [code, reason] = errMap[res.reason] || ['file-unreadable', `Cannot read "${targetPath}": ${res.code || res.reason}`];
  return { ok: false, code, reason };
}
const writeFileAtomic = (outPath, content, mode = 0o600) => canonicalWriteFileAtomic(
  outPath,
  content,
  typeof mode === 'object' && mode !== null ? { ensureDir: true, ...mode } : { mode, ensureDir: true },
);
function verifyRawDsse(envelope, publicKeyPem) {
  if (!publicKeyPem) return { status: 'not-checked', reason: 'No trusted Ed25519 --pubkey provided' };
  const res = verifyDsseStatement(envelope, publicKeyPem);
  if (res.ok) return { status: 'verified', reason: `Ed25519 DSSE verified (${res.keyId.slice(0, 12)})` };
  return { status: res.status === 'not-checked' ? 'not-checked' : 'invalid', reason: res.reason };
}
function tokenize(...parts) {
  const tokens = new Set();
  for (const part of parts) if (typeof part === 'string') for (const tok of part.toLowerCase().split(/[^a-z0-9]+/)) if (tok) tokens.add(tok);
  return tokens;
}

function extractSarifFindings(parsed, relPath) {
  const out = [];
  for (const run of Array.isArray(parsed.runs) ? parsed.runs : []) {
    const ruleTags = new Map();
    for (const r of (run && run.tool && run.tool.driver && Array.isArray(run.tool.driver.rules)) ? run.tool.driver.rules : []) {
      if (r && r.id && r.properties && Array.isArray(r.properties.tags)) ruleTags.set(r.id, r.properties.tags.join(' '));
    }
    for (const res of Array.isArray(run && run.results) ? run.results : []) {
      const level = res && typeof res === 'object' ? String(res.level || 'warning').toLowerCase() : '';
      if (level !== 'error' && level !== 'warning') continue;
      const ruleId = String(res.ruleId || '');
      const message = String((res.message && res.message.text) || '');
      const propTags = res.properties && Array.isArray(res.properties.tags) ? res.properties.tags.join(' ') : '';
      out.push({ source: relPath, ruleId, level, message, tokens: tokenize(ruleId, ruleTags.get(ruleId) || '', propTags, message) });
    }
  }
  return out;
}
function walkJsonArtifacts(rootDir) {
  const files = []; const symlinks = []; const queue = [{ dir: rootDir, ancestors: [], depth: 0 }];
  while (queue.length > 0 && files.length < MAX_WALK_FILES) {
    const cur = queue.shift();
    let entries;
    try { entries = fs.readdirSync(cur.dir, { withFileTypes: true }); } catch (err) { return { ok: false, reason: `Cannot read directory "${cur.dir}": ${err.code || err.message}` }; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const fullPath = path.join(cur.dir, ent.name);
      const relPath = path.relative(rootDir, fullPath).split(path.sep).join('/');
      if (ent.isSymbolicLink()) symlinks.push(relPath);
      else if (ent.isDirectory() && !isExcludedDirAt(cur.ancestors, ent.name) && cur.depth < MAX_WALK_DEPTH) queue.push({ dir: fullPath, ancestors: [...cur.ancestors, ent.name], depth: cur.depth + 1 });
      else if (ent.isFile() && /\.(?:json|sarif)$/i.test(ent.name) && files.length < MAX_WALK_FILES) files.push({ fullPath, relPath });
    }
  }
  return { ok: true, files, symlinks };
}
function notCheckedMatrix(evidenceDir, frameworks, reason, symlinksRefused = []) {
  return { schema: COMPLIANCE_MATRIX_SCHEMA, verdict: 'NOT CHECKED', ok: false, reason, generatedAt: new Date().toISOString(), evidenceDir, frameworks, artifacts: [], symlinksRefused, summary: { controlCount: 0, verifiedCount: 0, gapCount: 0, advisoryCount: 0, notCheckedCount: 0 }, controls: [] };
}
function ingestArtifacts(files, pub, maxFileBytes) {
  const domainEvidence = { sarif: [], sbom: [], aibom: [], dsse: [] };
  const artifacts = []; const findings = []; const dsseFailures = []; let dsseUnverified = 0;
  for (const item of files) {
    const readRes = readRegularFileAtomic(item.fullPath, maxFileBytes);
    if (!readRes.ok) continue;
    let parsed;
    try { parsed = JSON.parse(readRes.buffer.toString('utf8')); } catch { continue; /* error-ok: skip non-JSON */ }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const digest = sha256Hex(readRes.buffer); const low = item.relPath.toLowerCase();
    if (Array.isArray(parsed.runs) && (parsed.version === '2.1.0' || low.endsWith('.sarif') || low.endsWith('.sarif.json'))) {
      const rec = { path: item.relPath, kind: 'sarif', sha256: digest, bytes: readRes.bytes };
      artifacts.push(rec); domainEvidence.sarif.push(rec); findings.push(...extractSarifFindings(parsed, item.relPath));
    } else if (parsed.bomFormat === 'CycloneDX') {
      const comps = Array.isArray(parsed.components) ? parsed.components : [];
      const hasMl = low.includes('aibom') || (parsed.metadata && parsed.metadata.component && parsed.metadata.component.type === 'machine-learning-model') || comps.some((c) => c && c.type === 'machine-learning-model');
      const hasSw = !hasMl || comps.some((c) => c && ['library', 'application', 'framework', 'container'].includes(c.type));
      const kind = hasMl && !hasSw ? 'aibom' : (Array.isArray(parsed.vulnerabilities) && !comps.length ? 'vex' : 'sbom');
      const rec = { path: item.relPath, kind, sha256: digest, bytes: readRes.bytes };
      artifacts.push(rec);
      if (hasMl) domainEvidence.aibom.push(rec);
      if (hasSw || kind === 'vex') domainEvidence.sbom.push(rec);
      for (const v of Array.isArray(parsed.vulnerabilities) ? parsed.vulnerabilities : []) {
        if (v && v.analysis && v.analysis.state === 'exploitable') findings.push({ source: item.relPath, ruleId: String(v.id || 'vex-exploitable'), level: 'error', message: `Exploitable VEX ${v.id || ''}`.trim(), tokens: tokenize('vex', 'cve', 'vuln', 'sbom', String(v.id || '')) });
      }
    } else if (typeof parsed.payloadType === 'string' && typeof parsed.payload === 'string' && Array.isArray(parsed.signatures)) {
      const dsseRes = verifyRawDsse(parsed, pub.pem);
      const rec = { path: item.relPath, kind: 'dsse', sha256: digest, bytes: readRes.bytes, dsseStatus: dsseRes.status };
      artifacts.push(rec);
      if (dsseRes.status === 'verified') domainEvidence.dsse.push(rec);
      else if (dsseRes.status === 'invalid') dsseFailures.push(`${item.relPath}: ${dsseRes.reason}`);
      else dsseUnverified += 1;
    }
  }
  return { domainEvidence, artifacts, findings, dsseFailures, dsseUnverified };
}

function buildComplianceEvidenceMatrix(evidenceDir, opts = {}) {
  const requested = Array.isArray(opts.frameworks) && opts.frameworks.length ? opts.frameworks : SUPPORTED_FRAMEWORKS;
  const unknown = requested.filter((f) => !SUPPORTED_FRAMEWORKS.includes(f));
  if (unknown.length) return notCheckedMatrix(String(evidenceDir || ''), requested, `Unsupported framework(s): ${unknown.join(', ')}`);
  if (typeof evidenceDir !== 'string' || !evidenceDir.trim()) return notCheckedMatrix('', requested, 'Evidence directory is required');
  const absDir = path.resolve(evidenceDir);
  let dirStat;
  try { dirStat = fs.lstatSync(absDir); } catch (err) { return notCheckedMatrix(absDir, requested, `Evidence directory unreadable: ${err.code || err.message}`); }
  if (dirStat.isSymbolicLink()) return notCheckedMatrix(absDir, requested, `Symlink evidence directory refused: ${absDir}`, [absDir]);
  if (!dirStat.isDirectory()) return notCheckedMatrix(absDir, requested, `Not a directory: ${absDir}`);
  const pub = opts.publicKeyPem ? validateEd25519PubKey(opts.publicKeyPem) : { ok: true, pem: null };
  if (!pub.ok) return notCheckedMatrix(absDir, requested, pub.reason);
  const walked = walkJsonArtifacts(absDir);
  if (!walked.ok) return notCheckedMatrix(absDir, requested, walked.reason);
  if (!walked.files.length) return notCheckedMatrix(absDir, requested, walked.symlinks.length ? `Symlink(s) refused and no regular evidence files in ${absDir}` : `No evidence artifacts found in ${absDir}`, walked.symlinks);

  const { domainEvidence, artifacts, findings, dsseFailures, dsseUnverified } = ingestArtifacts(walked.files, pub, opts.maxFileBytes || MAX_FILE_BYTES);
  if (!artifacts.length) return notCheckedMatrix(absDir, requested, `No recognized SARIF, CycloneDX, or DSSE artifacts in ${absDir}`, walked.symlinks);

  const controls = [];
  let verifiedCount = 0; let gapCount = 0; let advisoryCount = 0; let notCheckedCount = 0;
  for (const ctrl of CONTROL_CATALOG.filter((c) => requested.includes(c.framework))) {
    const missingDomains = ctrl.domains.filter((d) => domainEvidence[d].length === 0);
    const matched = findings.filter((f) => ctrl.keywords.some((kw) => f.tokens.has(kw)));
    const blocking = matched.filter((f) => f.level === 'error');
    const warnings = matched.filter((f) => f.level === 'warning');
    const dsseBroken = ctrl.domains.includes('dsse') && dsseFailures.length > 0;
    const refs = ctrl.domains.flatMap((d) => domainEvidence[d]);
    let status; let notes;
    if (dsseBroken || blocking.length > 0) {
      status = 'GAP'; gapCount += 1;
      notes = [dsseBroken ? `DSSE failed (${dsseFailures[0]})` : '', blocking.length ? `${blocking.length} blocking: ${blocking.slice(0, 3).map((f) => f.ruleId || f.message).join('; ')}` : ''].filter(Boolean).join('; ');
    } else if (missingDomains.length > 0) {
      status = 'NOT CHECKED'; notCheckedCount += 1;
      notes = `Missing evidence: ${missingDomains.map((d) => (d === 'dsse' && dsseUnverified > 0 ? 'dsse (missing --pubkey)' : d)).join(', ')}`;
    } else if (warnings.length > 0) {
      status = 'ADVISORY'; advisoryCount += 1;
      notes = `${warnings.length} advisory: ${warnings.slice(0, 3).map((f) => f.ruleId || f.message).join('; ')}`;
    } else { status = 'VERIFIED'; verifiedCount += 1; notes = `Verified by ${refs.length} evidence artifact(s)`; }
    controls.push({ framework: ctrl.framework, controlId: ctrl.controlId, title: ctrl.title, status, requiredDomains: ctrl.domains, missingDomains, evidenceFiles: refs.map((e) => e.path), evidenceSha256: refs.map((e) => e.sha256), blockingCount: blocking.length, advisoryCount: warnings.length, notes });
  }
  const verdict = gapCount > 0 || dsseFailures.length > 0 ? 'BLOCKED' : (notCheckedCount > 0 ? 'NOT CHECKED' : (advisoryCount > 0 ? 'ADVISORY' : 'PASSED'));
  return {
    schema: COMPLIANCE_MATRIX_SCHEMA, verdict, ok: verdict === 'PASSED' || verdict === 'ADVISORY',
    reason: `${verdict}: ${verifiedCount} verified, ${gapCount} gap, ${advisoryCount} advisory, ${notCheckedCount} not checked`,
    generatedAt: opts.generatedAt || new Date().toISOString(), evidenceDir: absDir, frameworks: requested, artifacts,
    symlinksRefused: walked.symlinks, summary: { controlCount: controls.length, verifiedCount, gapCount, advisoryCount, notCheckedCount }, controls,
  };
}

function neutralizeCsvCell(value) {
  const raw = String(value == null ? '' : value);
  const safe = FORMULA_TRIGGER_RE.test(raw) ? `'${raw}` : raw;
  return /[,"\n\r]/.test(safe) || safe !== raw ? `"${safe.replace(/"/g, '""')}"` : safe;
}
function renderCsv(matrix) {
  const rows = ['Framework,ControlID,Title,Status,RequiredDomains,EvidenceFiles,EvidenceSHA256,BlockingFindings,AdvisoryFindings,Notes'];
  for (const c of (matrix && matrix.controls) || []) rows.push([c.framework, c.controlId, c.title, c.status, c.requiredDomains.join(';'), c.evidenceFiles.join(';'), c.evidenceSha256.map((h) => h.slice(0, 16)).join(';'), String(c.blockingCount), String(c.advisoryCount), c.notes].map(neutralizeCsvCell).join(','));
  return `${rows.join('\n')}\n`;
}
function renderMarkdown(matrix) {
  const esc = (v) => String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const s = (matrix && matrix.summary) || { controlCount: 0, verifiedCount: 0, gapCount: 0, advisoryCount: 0, notCheckedCount: 0 };
  const lines = ['# Regulatory Compliance Evidence Matrix', '', `- **Verdict:** ${esc(matrix.verdict)}`, `- **Controls:** ${s.controlCount} (${s.verifiedCount} VERIFIED, ${s.gapCount} GAP, ${s.advisoryCount} ADVISORY, ${s.notCheckedCount} NOT CHECKED)`, `- **Artifacts:** ${(matrix.artifacts || []).length}`, '', '| Framework | Control | Title | Status | Evidence SHA-256 | Findings | Notes |', '| --- | --- | --- | --- | --- | --- | --- |'];
  for (const c of (matrix && matrix.controls) || []) lines.push(`| ${esc(c.framework)} | ${esc(c.controlId)} | ${esc(c.title)} | ${esc(c.status)} | ${c.evidenceSha256.length ? c.evidenceSha256.map((h) => `\`${h.slice(0, 12)}\``).join(', ') : 'none'} | ${c.blockingCount} err / ${c.advisoryCount} warn | ${esc(c.notes)} |`);
  return `${lines.join('\n')}\n`;
}
function signComplianceMatrix(matrix, privateKeyPem, opts = {}) {
  if (!matrix || typeof matrix !== 'object' || Array.isArray(matrix)) throw new TypeError('Compliance matrix must be an object');
  return signDsseStatement(matrix, privateKeyPem, {
    predicateType: COMPLIANCE_MATRIX_PREDICATE_TYPE,
    keyId: opts.keyId,
    buildSubjects: () => [{ name: 'compliance-evidence-matrix.json', digest: { sha256: sha256Hex(canonicalJson(matrix)) } }],
  });
}
function verifyComplianceMatrixEnvelope(envelope, publicKeyPem) {
  const res = verifyDsseStatement(envelope, publicKeyPem, { predicateType: COMPLIANCE_MATRIX_PREDICATE_TYPE });
  if (!res.ok) return { ok: false, verified: false, status: res.status === 'not-checked' ? 'not-checked' : 'invalid', reason: res.reason };
  const expectedDigest = res.statement.subject[0] && res.statement.subject[0].digest && res.statement.subject[0].digest.sha256;
  if (!safeHexEqual(expectedDigest, sha256Hex(canonicalJson(res.predicate)))) return { ok: false, verified: false, status: 'invalid', reason: 'Subject SHA-256 digest mismatch' };
  return { ok: true, verified: true, status: 'verified', reason: `Ed25519 DSSE verified (${res.keyId.slice(0, 12)})`, keyId: res.keyId, verdict: res.predicate.verdict, matrix: res.predicate };
}
module.exports = { COMPLIANCE_MATRIX_SCHEMA, COMPLIANCE_MATRIX_PREDICATE_TYPE, SUPPORTED_FRAMEWORKS, CONTROL_CATALOG, readRegularFileAtomic, writeFileAtomic, buildComplianceEvidenceMatrix, neutralizeCsvCell, renderCsv, renderMarkdown, signComplianceMatrix, verifyComplianceMatrixEnvelope };
