'use strict';

/**
 * Unified Offline Pre-Deploy IaC Policy Suite (Terraform HCL + Kubernetes + SQL RLS).
 * Composes `terraform-iac-prover.js`, `k8s-iac-prover.js`, and `sql-migration-prover.js`
 * with zero duplicate parsing, realpath containment, atomic `O_NOFOLLOW` reads,
 * four-state verdicts, SHA-256 digests, Markdown reports, and Ed25519 DSSE v1 signing.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { scanTerraformFiles } = require('./terraform-iac-prover');
const { scanK8sManifest } = require('./k8s-iac-prover');
const { scanSqlSource } = require('./sql-migration-prover');
const { hasBlockingStanding } = require('./rule-standing-gate');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');

const IAC_SUITE_PREDICATE_TYPE = 'https://gatetest.io/attestations/iac-policy-suite/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5000;
const DEFAULT_MAX_DEPTH = 25;
const VALID_VERDICTS = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const TF_EXTS = new Set(['.tf', '.tfvars', '.hcl']);
const YAML_EXTS = new Set(['.yaml', '.yml']);
const DOMAIN_KEYS = Object.freeze(['terraform', 'kubernetes', 'sqlRls']);
const DOMAIN_LABELS = Object.freeze({ terraform: 'Terraform HCL', kubernetes: 'Kubernetes', sqlRls: 'SQL RLS' });
const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const cmpAsc = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8'); const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function isInsideRoot(canonicalRoot, targetPath) {
  if (targetPath === canonicalRoot) return true;
  const rel = path.relative(canonicalRoot, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function readRegularFileNoFollow(absPath, canonicalRoot, maxBytes) {
  let fd = null;
  try {
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (stat.size > maxBytes) return { ok: false, reason: `exceeds-${maxBytes}-bytes` };
    if (!isInsideRoot(canonicalRoot, fs.realpathSync(absPath))) return { ok: false, reason: 'realpath-escape' };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    const code = err && err.code ? err.code : 'read-error';
    return { ok: false, reason: code === 'ELOOP' ? 'symlink-refused' : code };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
  }
}

function classifyIacFile(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.tf.json')) return 'terraform';
  const ext = path.extname(lower);
  return TF_EXTS.has(ext) ? 'terraform' : (YAML_EXTS.has(ext) ? 'kubernetes' : (ext === '.sql' ? 'sqlRls' : null));
}

function moduleForRule(domain, rule) {
  if (domain === 'terraform') return rule.startsWith('terraform:') ? 'terraform' : 'terraform-iac-prover';
  return domain === 'kubernetes' ? 'k8s-iac-prover' : 'sql-migration-prover';
}

function normalizeFinding(domain, raw, relPath, standingOpts = {}) {
  const rawVerdict = String(raw.verdict || raw.standing || (raw.severity === 'warning' ? 'ADVISORY' : 'BLOCKED')).toUpperCase();
  const rule = String(raw.rule || raw.ruleId || 'unknown');
  const wantsBlock = rawVerdict === 'BLOCKED' || rawVerdict === 'BLOCKING';
  const blocks = wantsBlock && hasBlockingStanding(rule, moduleForRule(domain, rule), standingOpts);
  const verdict = blocks ? 'BLOCKED' : 'ADVISORY';
  return {
    domain, rule, ruleId: String(raw.ruleId || rule), cwe: raw.cwe || null,
    provider: raw.provider || null, verdict,
    severity: blocks ? 'error' : 'warning',
    file: raw.file || relPath, line: Number.isInteger(raw.line) ? raw.line : 1,
    message: String(raw.message || ''), remediation: raw.remediation || raw.suggestion || null,
  };
}

function compareFindings(a, b) {
  const rank = (v) => (v === 'BLOCKED' ? 0 : v === 'ADVISORY' ? 1 : 2);
  return rank(a.verdict) - rank(b.verdict) || cmpAsc(a.domain, b.domain) || cmpAsc(a.file, b.file)
    || (a.line - b.line) || cmpAsc(a.rule, b.rule) || cmpAsc(a.message, b.message);
}

const domainVerdict = (d) => (d.filesScanned === 0 ? 'NOT CHECKED' : (d.blocked > 0 ? 'BLOCKED' : (d.advisory > 0 ? 'ADVISORY' : 'PASSED')));

function formatMarkdownReport(report) {
  const lines = [
    '# Sovereign IaC Policy Audit', '',
    `- **Verdict:** ${report.verdict}`,
    `- **Files Scanned:** ${report.summary.filesScanned} (Blocked: ${report.summary.blocked}, Advisory: ${report.summary.advisory}, Not Checked: ${report.notChecked.length})`,
    `- **IaC Digest (SHA-256):** \`${report.iacDigestSha256}\``, '',
    '| Domain | Files | Blocked | Advisory | Verdict |', '| --- | ---: | ---: | ---: | --- |',
    ...DOMAIN_KEYS.map((k) => `| ${DOMAIN_LABELS[k]} | ${report.domains[k].filesScanned} | ${report.domains[k].blocked} | ${report.domains[k].advisory} | ${report.domains[k].verdict} |`),
  ];
  if (report.findings.length > 0) {
    lines.push('', '## Findings', '', ...report.findings.map((f) => `- **[${f.verdict}]** \`${f.file}:${f.line}\` — \`${f.rule}\`${f.cwe ? ` (${f.cwe})` : ''}: ${f.message}`));
  }
  if (report.notChecked.length > 0) {
    lines.push('', '## Not Checked', '', ...report.notChecked.map((n) => `- \`${n.file}\`: ${n.reason}`));
  }
  return lines.join('\n');
}

function signIacPolicyReport(report, privateKeyPem, opts = {}) {
  if (!report || typeof report !== 'object') throw new TypeError('report must be an object');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const subjectName = opts.subjectName || (report.rootDir ? path.basename(report.rootDir) : 'iac-target') || 'iac-target';
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: String(subjectName), digest: { sha256: report.iacDigestSha256 } }],
    predicateType: IAC_SUITE_PREDICATE_TYPE,
    predicate: {
      issuedAt: opts.issuedAt || null, verdict: report.verdict, iacDigestSha256: report.iacDigestSha256,
      summary: report.summary, domains: report.domains, scannedFiles: report.scannedFiles,
      notChecked: report.notChecked, findings: report.findings,
    },
  };
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] };
}

function verifyIacPolicyDsse(dsseEnvelope, publicKeyPem) {
  const fail = (reason, status = 'invalid') => ({ verified: false, ok: false, status, reason });
  if (!dsseEnvelope || typeof dsseEnvelope !== 'object' || Array.isArray(dsseEnvelope)) return fail('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return fail('Trusted Ed25519 public key PEM is required', 'not-checked');
  if (dsseEnvelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${dsseEnvelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(dsseEnvelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or not canonical base64');
  if (!Array.isArray(dsseEnvelope.signatures) || dsseEnvelope.signatures.length === 0) return fail('DSSE envelope missing signatures array');

  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }

  const matching = dsseEnvelope.signatures.filter((s) => s && typeof s === 'object' && safeHexEqual(s.keyid, expectedKeyId));
  if (matching.length === 0) return fail(`No signature entry matches trusted public key "${expectedKeyId}"`);

  const pae = dssePae(dsseEnvelope.payloadType, payloadBuf);
  let sigOk = false;
  for (const entry of matching) {
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try { if (crypto.verify(null, pae, pubKey, sigBuf)) { sigOk = true; break; } }
    catch (err) { return fail(`Ed25519 signature verification error: ${err.message}`); }
  }
  if (!sigOk) return fail('DSSE Ed25519 signature verification failed');

  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); }
  catch (err) { return fail(`Decoded DSSE payload is not valid JSON: ${err.message}`); }

  if (!statement || typeof statement !== 'object' || Array.isArray(statement)) return fail('Decoded DSSE payload must be a JSON object');
  if (statement._type !== IN_TOTO_STATEMENT_TYPE) return fail(`Invalid statement _type "${statement._type}"`);
  if (statement.predicateType !== IAC_SUITE_PREDICATE_TYPE) return fail(`Unsupported predicateType "${statement.predicateType}"`);
  const sub = Array.isArray(statement.subject) ? statement.subject[0] : null;
  const pred = statement.predicate;
  if (!sub || !sub.digest || typeof sub.digest.sha256 !== 'string' || !pred || typeof pred !== 'object') return fail('Statement missing valid subject digest or predicate');
  if (!VALID_VERDICTS.has(pred.verdict)) return fail(`Invalid IaC policy verdict "${pred.verdict}"`);
  if (!safeHexEqual(sub.digest.sha256, pred.iacDigestSha256)) return fail('Subject sha256 digest does not match predicate iacDigestSha256');
  if (pred.verdict === 'PASSED' && (!pred.summary || pred.summary.filesScanned === 0 || pred.summary.blocked > 0)) {
    return fail('Honesty violation: PASSED verdict requires scanned files and zero blocking findings');
  }
  return {
    verified: true, ok: true, status: 'verified',
    reason: `DSSE v1 Ed25519 IaC policy attestation verified (keyid=${expectedKeyId}, verdict=${pred.verdict})`,
    keyId: expectedKeyId, verdict: pred.verdict, iacDigestSha256: pred.iacDigestSha256, statement,
  };
}

const emptyDomain = () => ({ filesScanned: 0, blocked: 0, advisory: 0, findings: 0, verdict: 'NOT CHECKED' });
const emptyDomains = () => ({ terraform: emptyDomain(), kubernetes: emptyDomain(), sqlRls: emptyDomain() });

function finalizeReport({ rootDir, verdict, reason, domains, scannedFiles, fileDigests, notChecked, findings, opts }) {
  findings.sort(compareFindings);
  notChecked.sort((a, b) => cmpAsc(a.file, b.file) || cmpAsc(a.reason, b.reason));
  fileDigests.sort((a, b) => cmpAsc(a.file, b.file));
  const blocked = findings.filter((f) => f.verdict === 'BLOCKED').length;
  const advisory = findings.filter((f) => f.verdict === 'ADVISORY').length;
  const summary = { filesScanned: scannedFiles.length, filesSkipped: notChecked.length, total: findings.length, blocked, advisory };
  const iacDigestSha256 = sha256Hex(canonicalJson({ verdict, domains, fileDigests, findings }));
  const report = {
    predicateType: IAC_SUITE_PREDICATE_TYPE, verdict, status: verdict, ok: verdict === 'PASSED',
    reason: reason || null, rootDir, iacDigestSha256, summary, domains, scannedFiles, notChecked, findings,
  };
  report.markdownReport = formatMarkdownReport(report);
  if (opts && opts.privateKeyPem) report.dsse = signIacPolicyReport(report, opts.privateKeyPem, opts);
  return report;
}

function auditIacDirectory(targetDir, opts = {}) {
  const maxFileBytes = Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0 ? opts.maxFileBytes : DEFAULT_MAX_FILE_BYTES;
  const maxFiles = Number.isFinite(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : DEFAULT_MAX_FILES;
  const maxDepth = Number.isFinite(opts.maxDepth) && opts.maxDepth >= 0 ? opts.maxDepth : DEFAULT_MAX_DEPTH;
  const standingOpts = opts && (opts.ledger || opts.ledgerPath) ? { ledger: opts.ledger, ledgerPath: opts.ledgerPath } : {};
  const domains = emptyDomains(); const scannedFiles = []; const fileDigests = []; const notChecked = []; const findings = [];
  const tfBatch = [];

  const recordDomainFindings = (domain, relPath, rawList) => {
    const d = domains[domain];
    d.filesScanned += 1;
    for (const rawFinding of rawList || []) {
      const f = normalizeFinding(domain, rawFinding, relPath, standingOpts);
      findings.push(f); d.findings += 1;
      if (f.verdict === 'BLOCKED') d.blocked += 1; else if (f.verdict === 'ADVISORY') d.advisory += 1;
    }
  };

  const notCheckedOut = (reason) => finalizeReport({
    rootDir: null, verdict: 'NOT CHECKED', reason, domains, scannedFiles, fileDigests, notChecked, findings, opts,
  });
  if (typeof targetDir !== 'string' || !targetDir.trim()) return notCheckedOut('targetDir must be a non-empty string');
  let canonicalRoot;
  try { canonicalRoot = fs.realpathSync(targetDir); } catch (err) { return notCheckedOut(`Cannot resolve directory: ${(err && err.code) || 'ERR_ROOT'}`); }

  const visited = new Set([canonicalRoot]);
  const queue = [{ dir: canonicalRoot, ancestors: [], depth: 0 }];
  while (queue.length > 0) {
    const { dir, ancestors, depth } = queue.shift();
    const relDir = ancestors.join('/') || '.';
    if (depth > maxDepth) { notChecked.push({ file: relDir, reason: 'max-depth' }); continue; }
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (err) { notChecked.push({ file: relDir, reason: (err && err.code) || 'readdir-error' }); continue; }
    entries.sort((a, b) => cmpAsc(a.name, b.name));

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = ancestors.length > 0 ? `${ancestors.join('/')}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        const probe = classifyIacFile(entry.name) ? readRegularFileNoFollow(fullPath, canonicalRoot, maxFileBytes) : null;
        notChecked.push({ file: relPath, reason: probe && !probe.ok ? probe.reason : 'symlink-refused' }); continue;
      }
      if (entry.isDirectory()) {
        if (isExcludedDirAt(ancestors, entry.name)) continue;
        let realSub;
        try { realSub = fs.realpathSync(fullPath); } catch (err) { notChecked.push({ file: relPath, reason: (err && err.code) || 'realpath-error' }); continue; }
        if (!isInsideRoot(canonicalRoot, realSub)) { notChecked.push({ file: relPath, reason: 'realpath-escape' }); continue; }
        if (!visited.has(realSub)) { visited.add(realSub); queue.push({ dir: realSub, ancestors: [...ancestors, entry.name], depth: depth + 1 }); }
        continue;
      }
      const domain = entry.isFile() ? classifyIacFile(entry.name) : null;
      if (!domain) continue;
      if (scannedFiles.length >= maxFiles) { notChecked.push({ file: relPath, reason: `exceeds-max-files-${maxFiles}` }); continue; }
      const readRes = readRegularFileNoFollow(fullPath, canonicalRoot, maxFileBytes);
      if (!readRes.ok) { notChecked.push({ file: relPath, reason: readRes.reason }); continue; }

      if (domain === 'terraform') {
        scannedFiles.push(relPath);
        fileDigests.push({ file: relPath, domain, sha256: sha256Hex(readRes.content) });
        tfBatch.push({ relPath, content: readRes.content });
        continue;
      }
      if (domain === 'kubernetes') {
        const res = scanK8sManifest(readRes.content, relPath, standingOpts);
        if (!res.isK8sOrCompose) continue;
        scannedFiles.push(relPath);
        fileDigests.push({ file: relPath, domain, sha256: sha256Hex(readRes.content) });
        recordDomainFindings('kubernetes', relPath, res.findings);
        continue;
      }
      scannedFiles.push(relPath);
      fileDigests.push({ file: relPath, domain, sha256: sha256Hex(readRes.content) });
      recordDomainFindings('sqlRls', relPath, scanSqlSource(readRes.content, relPath).findings);
    }
  }

  if (tfBatch.length > 0) {
    const tfOut = scanTerraformFiles(tfBatch, standingOpts);
    for (let idx = 0; idx < tfBatch.length; idx += 1) {
      const fileRes = tfOut.perFile[idx];
      recordDomainFindings('terraform', tfBatch[idx].relPath, fileRes ? fileRes.findings : []);
    }
  }

  for (const key of DOMAIN_KEYS) domains[key].verdict = domainVerdict(domains[key]);
  const verdict = scannedFiles.length === 0 ? 'NOT CHECKED'
    : (findings.some((f) => f.verdict === 'BLOCKED') ? 'BLOCKED' : (findings.some((f) => f.verdict === 'ADVISORY') ? 'ADVISORY' : 'PASSED'));
  const reason = scannedFiles.length === 0
    ? (notChecked.length > 0 ? 'No readable IaC/SQL files scanned (candidates skipped or refused)' : 'No Terraform, Kubernetes, or SQL files found') : null;
  return finalizeReport({ rootDir: canonicalRoot, verdict, reason, domains, scannedFiles, fileDigests, notChecked, findings, opts });
}

module.exports = {
  IAC_SUITE_PREDICATE_TYPE, auditIacDirectory, verifyIacPolicyDsse, signIacPolicyReport, formatMarkdownReport, hasBlockingStanding,
};
