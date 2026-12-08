'use strict';

/**
 * Offline Zero-Dependency Helm Chart & Kustomize Pre-Deploy Security Posture Auditor.
 * Audits Chart.yaml, values*.yaml, and kustomization.yaml/yml via deterministic YAML AST
 * parsing, O_NOFOLLOW + fstatSync reads, four-state honesty, SARIF 2.1.0, Markdown, and
 * Ed25519 DSSE v1 in-toto Statement v1 signing & offline verification.
 */

const fs = require('node:fs');
const path = require('node:path');
const PKG_VERSION = require('../../package.json').version;
const { isExcludedDirAt } = require('./walk-excludes');
const { parseYamlDocuments } = require('./k8s-yaml-parse');
const { canonicalJson, sha256Hex, safeHexEqual, signDsseStatement, verifyDsseStatement } = require('./dsse-envelope');
const { readRegularFileNoFollow: readFileNoFollow } = require('./safe-fs');

const HELM_KUSTOMIZE_PREDICATE_TYPE = 'https://gatetest.io/schemas/helm-kustomize-audit/v1';
const SARIF_SCHEMA_URI = 'https://json.schemastore.org/sarif-2.1.0.json';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const DEFAULTS = Object.freeze({ maxFileBytes: 2 * 1024 * 1024, maxFiles: 5000, maxDepth: 25, maxAstDepth: 48 });
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const FLOATING_TAG_RE = /^(?:latest|main|master|dev|nightly)$/i;
const IMAGE_FLOATING_RE = /:(?:latest|main|master|dev|nightly)$/i;
const SHA256_DIGEST_RE = /sha256:[0-9a-f]{16,}/i;
const REMOTE_KUSTOMIZE_RE = /^(?:https?:\/\/|ssh:\/\/|git::|(?:github|gitlab|bitbucket)\.(?:com|org)\/)/i;
const PINNED_SHA_REF_RE = /[?&]ref=[0-9a-f]{40}(?:&|$)/i;
const INTERP_RE = /\$\{[^}]+\}|\$\([^)]+\)|^\{\{.*\}\}$/;
const PLACEHOLDER_VAL_RE = /^(?:changeme|change[_-]?me|replace[_-]?me|your[_-].*|example(?:[_-].*)?|dummy|test|fake|placeholder|redacted|todo|none|null|xxx+|\*+|<[^>]+>)$/i;
const DANGEROUS_BOOL_TRUE = new Set(['privileged', 'allowPrivilegeEscalation', 'hostNetwork', 'hostPID', 'hostIPC']);

const mkRule = (ruleId, verdict, cwe, title, remediation) => Object.freeze({ ruleId, verdict, severity: verdict === 'ADVISORY' ? 'warning' : 'error', cwe, title, remediation });
const RULES = Object.freeze({
  privilegedOrRoot: mkRule('kubernetes:helm-privileged-or-root-default', 'BLOCKED', 'CWE-250', 'Helm values enable privileged execution, host namespace sharing, or root user default', 'Set privileged/allowPrivilegeEscalation/hostNetwork/hostPID/hostIPC to false, runAsNonRoot: true, and non-zero runAsUser.'),
  floatingTag: mkRule('kubernetes:helm-floating-image-tag', 'BLOCKED', 'CWE-829', 'Helm values reference a mutable floating image tag without a sha256 digest pin', 'Pin container images to an immutable version tag and/or sha256 digest.'),
  unpinnedRemoteBase: mkRule('kubernetes:kustomize-unpinned-remote-base', 'BLOCKED', 'CWE-829', 'Kustomize overlay references a remote base/resource/component without a 40-char commit SHA pin', 'Append ?ref=<40-char-commit-sha> to every remote Kustomize resource, base, or component URL.'),
  inlineSecretLiteral: mkRule('kubernetes:kustomize-inline-secret-literal', 'BLOCKED', 'CWE-798', 'Kustomize secretGenerator defines a plaintext inline secret literal', 'Replace secretGenerator.literals with an external secret manager, KMS, or SealedSecret reference.'),
  missingNetpolOrSecCtx: mkRule('kubernetes:helm-missing-network-policy-default', 'ADVISORY', 'CWE-284', 'Helm values disable networkPolicy or omit securityContext hardening defaults', 'Enable networkPolicy.enabled: true and declare explicit non-root securityContext defaults.'),
});

const cmpAsc = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const getProp = (n, k) => (n && n.type === 'map' && Object.prototype.hasOwnProperty.call(n.map, k) ? n.map[k] : null);
const asBool = (n) => (n && n.type === 'scalar' && typeof n.value === 'boolean' ? n.value : null);
const asStr = (n) => (n && n.type === 'scalar' && n.value !== null ? String(n.value) : null);
const asList = (n) => (n && n.type === 'seq' ? n.items : []);
const asInt = (n) => (!n || n.type !== 'scalar' || n.value === null ? null : (typeof n.value === 'number' && Number.isInteger(n.value) ? n.value : (typeof n.value === 'string' && /^\d+$/.test(n.value.trim()) ? Number(n.value.trim()) : null)));
const safeTextEq = (a, b) => typeof a === 'string' && typeof b === 'string' && safeHexEqual(sha256Hex(a), sha256Hex(b));
const isInsideRoot = (root, target) => {
  if (target === root) return true;
  const rel = path.relative(root, target); return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

const readRegularFileNoFollow = (absPath, canonicalRoot = null, maxBytes = DEFAULTS.maxFileBytes) => {
  const res = readFileNoFollow(absPath, maxBytes, canonicalRoot);
  if (res.ok) return { ok: true, content: res.content };
  const reason = res.reason === 'file-too-large' ? `exceeds-${maxBytes}-bytes`
    : (res.reason === 'path-escape-refused' ? 'realpath-escape' : (res.reason === 'symlink-refused' || res.reason === 'not-regular-file' ? res.reason : (res.code || res.reason)));
  return { ok: false, reason };
};

function classifyFileName(fileName) {
  const base = path.basename(String(fileName || ''));
  if (/^Chart\.ya?ml$/.test(base)) return 'helm-chart';
  if (/^values(?:-[^/]+)?\.ya?ml$/.test(base)) return 'helm-values';
  return /^kustomization\.ya?ml$/i.test(base) ? 'kustomize' : null;
}

function inferKindFromDocs(docs) {
  for (const doc of docs) {
    if (!doc || doc.type !== 'map') continue;
    if (getProp(doc, 'resources') || getProp(doc, 'bases') || getProp(doc, 'components') || getProp(doc, 'secretGenerator')) return 'kustomize';
    if (getProp(doc, 'apiVersion') && getProp(doc, 'name') && getProp(doc, 'version')) return 'helm-chart';
  }
  return 'helm-values';
}

const pushFinding = (findings, rule, file, line, message) => findings.push({
  ruleId: rule.ruleId, verdict: rule.verdict, severity: rule.severity, cwe: rule.cwe,
  file, line: Number.isInteger(line) && line >= 1 ? line : 1, message, remediation: rule.remediation,
});

function auditHelmValuesDoc(doc, filePath, findings, state, prefix = '', depth = 0) {
  if (!doc || depth > DEFAULTS.maxAstDepth) return;
  if (doc.type === 'seq') { doc.items.forEach((it, idx) => auditHelmValuesDoc(it, filePath, findings, state, `${prefix}[${idx}]`, depth + 1)); return; }
  if (doc.type !== 'map') return;
  const hasDigestPin = SHA256_DIGEST_RE.test(asStr(getProp(doc, 'digest')) || '');
  for (const [key, val] of Object.entries(doc.map)) {
    const kp = prefix ? `${prefix}.${key}` : key;
    const line = (val && (val.line || val.keyLine)) || doc.line || 1;
    if (DANGEROUS_BOOL_TRUE.has(key) && asBool(val) === true) pushFinding(findings, RULES.privilegedOrRoot, filePath, line, `Helm value "${kp}" is set to true`);
    else if (key === 'runAsNonRoot' && asBool(val) === false) pushFinding(findings, RULES.privilegedOrRoot, filePath, line, `Helm value "${kp}" explicitly disables non-root execution (false)`);
    else if (key === 'runAsUser' && asInt(val) === 0) pushFinding(findings, RULES.privilegedOrRoot, filePath, line, `Helm value "${kp}" sets root UID (0)`);
    else if (key === 'tag') {
      const t = (asStr(val) || '').trim();
      if (FLOATING_TAG_RE.test(t) && !SHA256_DIGEST_RE.test(t) && !hasDigestPin) pushFinding(findings, RULES.floatingTag, filePath, line, `Helm value "${kp}" uses floating tag "${t}" without a sha256 digest`);
    } else if (key === 'image' && val && val.type === 'scalar') {
      const s = (asStr(val) || '').trim();
      if (IMAGE_FLOATING_RE.test(s) && !SHA256_DIGEST_RE.test(s)) pushFinding(findings, RULES.floatingTag, filePath, line, `Helm value "${kp}" references floating image tag without a sha256 digest`);
    }
    if ((key === 'securityContext' || key === 'podSecurityContext') && val && val.type === 'map' && Object.keys(val.map).length > 0) state.hasSecurityContext = true;
    if (key === 'networkPolicy' && val && val.type === 'map') {
      const en = getProp(val, 'enabled');
      if (asBool(en) === false) pushFinding(findings, RULES.missingNetpolOrSecCtx, filePath, en.line || line, `Helm value "${kp}.enabled" is set to false`);
    }
    if (val && (val.type === 'map' || val.type === 'seq')) auditHelmValuesDoc(val, filePath, findings, state, kp, depth + 1);
  }
}

function auditKustomizeDoc(doc, filePath, findings) {
  if (!doc || doc.type !== 'map') return;
  for (const field of ['resources', 'bases', 'components']) {
    for (const item of asList(getProp(doc, field))) {
      const ref = (asStr(item) || '').trim();
      if (ref && REMOTE_KUSTOMIZE_RE.test(ref) && !PINNED_SHA_REF_RE.test(ref)) pushFinding(findings, RULES.unpinnedRemoteBase, filePath, item.line, `Kustomize ${field} entry "${ref}" lacks a 40-char commit SHA ?ref= pin`);
    }
  }
  for (const gen of asList(getProp(doc, 'secretGenerator'))) {
    if (!gen || gen.type !== 'map') continue;
    const genName = asStr(getProp(gen, 'name')) || 'unnamed';
    for (const litNode of asList(getProp(gen, 'literals'))) {
      const raw = asStr(litNode) || ''; const eq = raw.indexOf('=');
      if (eq <= 0) continue;
      const k = raw.slice(0, eq).trim(); const v = raw.slice(eq + 1).trim();
      if (v && !INTERP_RE.test(v) && !PLACEHOLDER_VAL_RE.test(v)) pushFinding(findings, RULES.inlineSecretLiteral, filePath, litNode.line, `Kustomize secretGenerator "${genName}" embeds inline literal for "${k}"`);
    }
  }
}

function auditHelmKustomizeSource(source, filePath, explicitKind = null) {
  const docs = parseYamlDocuments(String(source || ''));
  const kind = explicitKind || classifyFileName(filePath) || inferKindFromDocs(docs);
  const findings = [];
  if (kind === 'helm-values') {
    const state = { hasSecurityContext: false };
    for (const doc of docs) auditHelmValuesDoc(doc, filePath, findings, state);
    if (docs.length > 0 && !state.hasSecurityContext) pushFinding(findings, RULES.missingNetpolOrSecCtx, filePath, 1, 'Helm values omit securityContext / podSecurityContext hardening defaults');
  } else if (kind === 'kustomize') {
    for (const doc of docs) auditKustomizeDoc(doc, filePath, findings);
  }
  return { kind, findings };
}

const compareFindings = (a, b) => {
  const rank = (v) => (v === 'BLOCKED' ? 0 : v === 'ADVISORY' ? 1 : 2);
  return rank(a.verdict) - rank(b.verdict) || cmpAsc(a.file, b.file) || (a.line - b.line) || cmpAsc(a.ruleId, b.ruleId) || cmpAsc(a.message, b.message);
};

function toSarif(report) {
  const cleanUri = (p) => String(p || 'unknown').replace(/\\/g, '/').replace(/^\/+/, '').replace(/^(?:\.\.\/)+/, '').replace(/^\.\//, '') || 'unknown';
  const rules = Object.values(RULES).map((r) => ({ id: r.ruleId, shortDescription: { text: r.title }, defaultConfiguration: { level: r.severity === 'warning' ? 'warning' : 'error' }, properties: { cwe: r.cwe, verdict: r.verdict } }));
  const results = (report.findings || []).map((f) => ({ ruleId: f.ruleId, level: f.verdict === 'ADVISORY' ? 'warning' : 'error', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: cleanUri(f.file) }, region: { startLine: Math.max(1, f.line || 1) } } }] }));
  return { $schema: SARIF_SCHEMA_URI, version: '2.1.0', runs: [{ tool: { driver: { name: 'gatetest-helm-audit', version: PKG_VERSION, rules } }, results }] };
}

function renderMarkdown(report) {
  const lines = ['# Sovereign Helm & Kustomize Pre-Deploy Security Audit', '', `- **Verdict:** ${report.verdict}`, `- **Files Scanned:** ${report.summary.filesScanned} (Blocked: ${report.summary.blocked}, Advisory: ${report.summary.advisory}, Not Checked: ${report.notChecked.length})`, `- **Digest (SHA-256):** \`${report.digestSha256}\``];
  if (report.reason) lines.push(`- **Reason:** ${report.reason}`);
  if (report.findings.length) lines.push('', '## Findings', '', ...report.findings.map((f) => `- **[${f.verdict}]** \`${f.file}:${f.line}\` — \`${f.ruleId}\` (${f.cwe}): ${f.message}`));
  if (report.notChecked.length) lines.push('', '## Not Checked', '', ...report.notChecked.map((n) => `- \`${n.file}\`: ${n.reason}`));
  return lines.join('\n');
}

const signHelmKustomizeReport = (report, privateKeyPem, opts = {}) => {
  const o = typeof opts === 'string' ? { keyId: opts } : (opts || {});
  return signDsseStatement(report, privateKeyPem, {
    predicateType: HELM_KUSTOMIZE_PREDICATE_TYPE,
    keyId: o.keyId,
    buildSubjects: (r) => [{ name: String(o.subjectName || (r.rootDir ? path.basename(r.rootDir) : 'helm-kustomize-target') || 'helm-kustomize-target'), digest: { sha256: r.digestSha256 } }],
    buildPredicate: (r) => ({ issuedAt: o.issuedAt || null, verdict: r.verdict, digestSha256: r.digestSha256, summary: r.summary, scannedFiles: r.scannedFiles, notChecked: r.notChecked, findings: r.findings }),
  });
};

function verifyHelmKustomizeEnvelope(envelope, publicKeyPem, opts = {}) {
  const fail = (reason, status = 'invalid') => ({ ok: false, verified: false, status, reason });
  const wantedKeyId = opts && typeof opts === 'object' ? opts.keyId : null;
  const target = wantedKeyId && envelope && typeof envelope === 'object' && !Array.isArray(envelope) && Array.isArray(envelope.signatures)
    ? { ...envelope, signatures: envelope.signatures.filter((s) => s && typeof s === 'object' && safeTextEq(s.keyid, wantedKeyId)) }
    : envelope;
  const res = verifyDsseStatement(target, publicKeyPem, { predicateType: HELM_KUSTOMIZE_PREDICATE_TYPE, requireKeyIdMatch: !wantedKeyId });
  if (!res.ok) return fail(res.reason, res.status === 'not-checked' ? 'not-checked' : 'invalid');
  const sub = res.statement.subject[0]; const pred = res.predicate;
  if (!sub || !sub.digest || !VALID_VERDICTS.has(pred.verdict) || !safeHexEqual(sub.digest.sha256, pred.digestSha256)) return fail('Statement subject digest, predicate, or verdict invalid');
  if (pred.verdict === 'PASSED' && (!pred.summary || pred.summary.filesScanned === 0 || pred.summary.blocked > 0)) return fail('Honesty violation: PASSED verdict requires scanned files and zero blocking findings');
  return { ok: true, verified: true, status: 'verified', keyId: res.keyId, verdict: pred.verdict, digestSha256: pred.digestSha256, statement: res.statement, reason: `DSSE v1 Ed25519 Helm/Kustomize attestation verified (keyid=${res.keyId}, verdict=${pred.verdict})` };
}

function auditHelmKustomize(targetOrOpts = {}, maybeOpts = {}) {
  const opts = typeof targetOrOpts === 'string' ? { ...maybeOpts, dir: targetOrOpts } : (targetOrOpts || {});
  const maxFileBytes = Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0 ? opts.maxFileBytes : DEFAULTS.maxFileBytes;
  const maxFiles = Number.isFinite(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : DEFAULTS.maxFiles;
  const maxDepth = Number.isFinite(opts.maxDepth) && opts.maxDepth >= 0 ? opts.maxDepth : DEFAULTS.maxDepth;
  const scannedFiles = []; const fileDigests = []; const notChecked = []; const findings = []; let rootDir = null;
  const processFile = (abs, rel, cRoot, explicitKind) => {
    if (scannedFiles.length >= maxFiles) { notChecked.push({ file: rel, reason: `exceeds-max-files-${maxFiles}` }); return; }
    const res = readRegularFileNoFollow(abs, cRoot, maxFileBytes);
    if (!res.ok) { notChecked.push({ file: rel, reason: res.reason }); return; }
    const audited = auditHelmKustomizeSource(res.content, rel, explicitKind);
    scannedFiles.push(rel); fileDigests.push({ file: rel, kind: audited.kind, sha256: sha256Hex(res.content) }); findings.push(...audited.findings);
  };
  if (Array.isArray(opts.files) && opts.files.length > 0) {
    for (const f of opts.files) { const abs = path.resolve(String(f)); processFile(abs, path.basename(abs), null, classifyFileName(abs)); }
  } else if (typeof opts.dir === 'string' && opts.dir.trim()) {
    let dirFd = null;
    try {
      dirFd = fs.openSync(path.resolve(opts.dir), fs.constants.O_RDONLY | O_NOFOLLOW);
      if (!fs.fstatSync(dirFd).isDirectory()) notChecked.push({ file: opts.dir, reason: 'not-a-directory' });
      else rootDir = fs.realpathSync(opts.dir);
    } catch (err) { const c = (err && err.code) || 'ERR_ROOT'; notChecked.push({ file: opts.dir, reason: c === 'ELOOP' || c === 'EMLINK' ? 'symlink-refused' : c }); }
    finally { if (dirFd !== null) { try { fs.closeSync(dirFd); } catch { /* error-ok: best-effort fd close */ } } }
    if (rootDir) {
      const visited = new Set([rootDir]); const queue = [{ dir: rootDir, ancestors: [], depth: 0 }];
      while (queue.length > 0) {
        const { dir, ancestors, depth } = queue.shift(); const relDir = ancestors.join('/') || '.';
        if (depth > maxDepth) { notChecked.push({ file: relDir, reason: 'max-depth' }); continue; }
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) { notChecked.push({ file: relDir, reason: (err && err.code) || 'readdir-error' }); continue; }
        entries.sort((a, b) => cmpAsc(a.name, b.name));
        for (const e of entries) {
          const full = path.join(dir, e.name); const rel = ancestors.length ? `${ancestors.join('/')}/${e.name}` : e.name;
          if (e.isSymbolicLink()) { notChecked.push({ file: rel, reason: 'symlink-refused' }); continue; }
          if (e.isDirectory()) {
            if (isExcludedDirAt(ancestors, e.name)) continue;
            let realSub;
            try { realSub = fs.realpathSync(full); } catch (err) { notChecked.push({ file: rel, reason: (err && err.code) || 'realpath-error' }); continue; }
            if (!isInsideRoot(rootDir, realSub)) { notChecked.push({ file: rel, reason: 'realpath-escape' }); continue; }
            if (!visited.has(realSub)) { visited.add(realSub); queue.push({ dir: realSub, ancestors: [...ancestors, e.name], depth: depth + 1 }); }
            continue;
          }
          const kind = e.isFile() ? classifyFileName(e.name) : null;
          if (kind) processFile(full, rel, rootDir, kind);
        }
      }
    }
  } else { notChecked.push({ file: '.', reason: 'no-target-specified' }); }
  findings.sort(compareFindings); scannedFiles.sort(cmpAsc);
  notChecked.sort((a, b) => cmpAsc(a.file, b.file) || cmpAsc(a.reason, b.reason)); fileDigests.sort((a, b) => cmpAsc(a.file, b.file));
  const blocked = findings.filter((f) => f.verdict === 'BLOCKED').length; const advisory = findings.filter((f) => f.verdict === 'ADVISORY').length;
  const verdict = !scannedFiles.length ? 'NOT CHECKED' : (blocked > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED'));
  const reason = !scannedFiles.length ? (notChecked.length ? 'No readable Helm/Kustomize manifests scanned (candidates skipped or refused)' : 'No Helm Chart.yaml, values*.yaml, or kustomization.yaml files found') : null;
  const summary = { filesScanned: scannedFiles.length, filesSkipped: notChecked.length, total: findings.length, blocked, advisory };
  const digestSha256 = sha256Hex(canonicalJson({ verdict, fileDigests, findings }));
  const report = { predicateType: HELM_KUSTOMIZE_PREDICATE_TYPE, verdict, status: verdict, ok: verdict === 'PASSED', reason, rootDir, digestSha256, summary, scannedFiles, fileDigests, notChecked, findings };
  report.markdownReport = renderMarkdown(report);
  if (opts.privateKeyPem) report.dsse = signHelmKustomizeReport(report, opts.privateKeyPem, opts);
  return report;
}

module.exports = { HELM_KUSTOMIZE_PREDICATE_TYPE, RULES, readRegularFileNoFollow, auditHelmKustomizeSource, auditHelmKustomize, toSarif, renderMarkdown, signHelmKustomizeReport, verifyHelmKustomizeEnvelope };
