'use strict';

/**
 * Unified Offline Pre-Deploy IaC Policy Suite (Terraform HCL + Kubernetes + SQL RLS).
 * Composes `terraform-iac-prover.js`, `k8s-iac-prover.js`, and `sql-migration-prover.js`
 * with zero duplicate parsing, realpath containment, atomic `O_NOFOLLOW` reads,
 * four-state verdicts, SHA-256 digests, Markdown reports, and Ed25519 DSSE v1 signing.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { scanTerraformFiles } = require('./terraform-iac-prover');
const { scanK8sManifest } = require('./k8s-iac-prover');
const { scanSqlSource } = require('./sql-migration-prover');
const { hasBlockingStanding } = require('./rule-standing-gate');
const { canonicalJson, sha256Hex, safeHexEqual, signDsseStatement, verifyDsseStatement } = require('./dsse-envelope');
const { readRegularFileNoFollow } = require('./safe-fs');

const IAC_SUITE_PREDICATE_TYPE = 'https://gatetest.io/attestations/iac-policy-suite/v1';
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5000;
const DEFAULT_MAX_DEPTH = 25;
const VALID_VERDICTS = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const TF_EXTS = new Set(['.tf', '.tfvars', '.hcl']);
const YAML_EXTS = new Set(['.yaml', '.yml']);
const DOMAIN_KEYS = Object.freeze(['terraform', 'kubernetes', 'sqlRls']);
const DOMAIN_LABELS = Object.freeze({ terraform: 'Terraform HCL', kubernetes: 'Kubernetes', sqlRls: 'SQL RLS' });
const cmpAsc = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function isInsideRoot(canonicalRoot, targetPath) {
  if (targetPath === canonicalRoot) return true;
  const rel = path.relative(canonicalRoot, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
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
  const subjectName = opts.subjectName || (report && report.rootDir ? path.basename(report.rootDir) : 'iac-target') || 'iac-target';
  return signDsseStatement(report, privateKeyPem, {
    predicateType: IAC_SUITE_PREDICATE_TYPE,
    keyId: opts.keyId,
    buildSubjects: (r) => [{ name: String(subjectName), digest: { sha256: r.iacDigestSha256 } }],
    buildPredicate: (r) => ({
      issuedAt: opts.issuedAt || null, verdict: r.verdict, iacDigestSha256: r.iacDigestSha256,
      summary: r.summary, domains: r.domains, scannedFiles: r.scannedFiles,
      notChecked: r.notChecked, findings: r.findings,
    }),
  });
}

function verifyIacPolicyDsse(dsseEnvelope, publicKeyPem) {
  const fail = (reason, status = 'invalid') => ({ verified: false, ok: false, status, reason });
  const res = verifyDsseStatement(dsseEnvelope, publicKeyPem, { predicateType: IAC_SUITE_PREDICATE_TYPE });
  if (!res.ok) return fail(res.reason, res.status === 'not-checked' ? 'not-checked' : 'invalid');
  const sub = res.statement.subject[0];
  const pred = res.predicate;
  if (!sub || !sub.digest || typeof sub.digest.sha256 !== 'string') return fail('Statement missing valid subject digest or predicate');
  if (!VALID_VERDICTS.has(pred.verdict)) return fail(`Invalid IaC policy verdict "${pred.verdict}"`);
  if (!safeHexEqual(sub.digest.sha256, pred.iacDigestSha256)) return fail('Subject sha256 digest does not match predicate iacDigestSha256');
  if (pred.verdict === 'PASSED' && (!pred.summary || pred.summary.filesScanned === 0 || pred.summary.blocked > 0)) {
    return fail('Honesty violation: PASSED verdict requires scanned files and zero blocking findings');
  }
  return {
    verified: true, ok: true, status: 'verified',
    reason: `DSSE v1 Ed25519 IaC policy attestation verified (keyid=${res.keyId}, verdict=${pred.verdict})`,
    keyId: res.keyId, verdict: pred.verdict, iacDigestSha256: pred.iacDigestSha256, statement: res.statement,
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
        const probe = classifyIacFile(entry.name) ? readRegularFileNoFollow(fullPath, maxFileBytes, canonicalRoot) : null;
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
      const readRes = readRegularFileNoFollow(fullPath, maxFileBytes, canonicalRoot);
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
