'use strict';

/**
 * Offline Terraform State (.tfstate), Backend Encryption & Plan Auditor.
 * Zero-egress AST/JSON security checks, secret redaction, four-state verdicts,
 * Markdown/SARIF output, and Ed25519 DSSE v1 attestations.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { maskHcl, skipString, matchDelim, lineIndex, evalHclExpr } = require('./ast-hcl-lexer');
const { isExcludedDirAt } = require('./walk-excludes');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const PREDICATE_TYPE = 'https://gatetest.io/attestations/tfstate-security-audit/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const VALID_STATUSES = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const SENSITIVE_ATTR_KEYS = new Set(['password', 'master_password', 'secret_key', 'private_key_pem', 'client_secret', 'access_token', 'db_password', 'connection_string']);
const SENSITIVE_RES_TYPES = new Set(['aws_secretsmanager_secret_version', 'tls_private_key', 'random_password']);
const SENSITIVE_RES_ATTRS = new Set(['secret_string', 'secret_binary', 'private_key_pem', 'private_key_openssh', 'result', 'bcrypt_hash']);
const STATEFUL_RESOURCES = new Set(['aws_db_instance', 'aws_rds_cluster', 'aws_kms_key', 'aws_s3_bucket', 'google_sql_database_instance', 'azurerm_postgresql_flexible_server']);
const PROD_PATH_RE = /(?:^|[/\\._-])(?:prod|production|live)(?:$|[/\\._-])/i;
const SENSITIVE_OUTPUT_RE = /(?:^|_)(?:password|secret|private_key|access_token|connection_string)(?:$|_)/i;

const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const cmpAsc = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const toPosix = (p) => String(p || '').split(path.sep).join('/');
const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const isNonEmptySecret = (v) => typeof v === 'string' && v.trim().length > 0 && v.trim() !== '<redacted>';
const isInsideRoot = (root, p) => p === root || ((r) => r !== '' && !r.startsWith('..') && !path.isAbsolute(r))(path.relative(root, p));
const decodeStrictBase64 = (b64) => (typeof b64 === 'string' && b64 && b64.length % 4 === 0 && STRICT_B64_RE.test(b64) ? ((buf) => (buf.toString('base64') === b64 ? buf : null))(Buffer.from(b64, 'base64')) : null);

function readRegularNoFollow(absPath, rootReal, maxBytes = DEFAULT_MAX_BYTES) {
  let fd = null;
  try {
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (st.size > maxBytes) return { ok: false, reason: `exceeds-${maxBytes}-bytes` };
    if (rootReal && !isInsideRoot(rootReal, fs.realpathSync(absPath))) return { ok: false, reason: 'realpath-escape' };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { ok: false, reason: err && err.code === 'ELOOP' ? 'symlink-refused' : ((err && err.code) || 'read-error') };
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (e) { void e; } } }
}

function collectCandidateFiles(targetPath, opts) {
  const maxDepth = Number.isInteger(opts.maxDepth) ? opts.maxDepth : 20;
  const maxFiles = Number.isInteger(opts.maxFiles) ? opts.maxFiles : 4000;
  const files = []; const notChecked = [];
  const resolved = path.resolve(String(targetPath || ''));
  let st;
  try { st = fs.lstatSync(resolved); } catch (err) { notChecked.push({ file: toPosix(targetPath || '.'), reason: (err && err.code) || 'stat-error' }); return { rootReal: null, files, notChecked }; }
  if (st.isSymbolicLink()) { notChecked.push({ file: path.basename(resolved), reason: 'symlink-refused' }); return { rootReal: null, files, notChecked }; }
  const rootReal = fs.realpathSync(resolved);
  if (st.isFile()) {
    files.push({ full: rootReal, rel: path.basename(rootReal), prodHintPath: toPosix(path.join(path.basename(path.dirname(rootReal)), path.basename(rootReal))) });
    return { rootReal, files, notChecked };
  }
  if (!st.isDirectory()) { notChecked.push({ file: path.basename(resolved), reason: 'unsupported-target-type' }); return { rootReal: null, files, notChecked }; }
  const rootBase = path.basename(rootReal);
  let seen = 0;
  const walk = (dir, ancestors, depth) => {
    if (depth > maxDepth || seen >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmpAsc(a.name, b.name)); } catch (err) { notChecked.push({ file: toPosix(path.relative(rootReal, dir)) || '.', reason: (err && err.code) || 'readdir-error' }); return; }
    for (const e of entries) {
      if (seen >= maxFiles) break;
      const full = path.join(dir, e.name);
      const rel = toPosix(path.relative(rootReal, full));
      if (e.isSymbolicLink()) { notChecked.push({ file: rel, reason: 'symlink-refused' }); continue; }
      if (e.isDirectory()) {
        if (isExcludedDirAt(ancestors, e.name)) continue;
        try { if (!isInsideRoot(rootReal, fs.realpathSync(full))) { notChecked.push({ file: rel, reason: 'realpath-escape' }); continue; } } catch (err) { notChecked.push({ file: rel, reason: (err && err.code) || 'realpath-error' }); continue; }
        walk(full, [...ancestors, e.name], depth + 1);
      } else if (e.isFile()) {
        seen += 1;
        const low = e.name.toLowerCase();
        if (low.endsWith('.tfstate') || low.endsWith('.tfstate.backup') || low.endsWith('.tf') || /(?:tf)?plan.*\.json$/i.test(low)) files.push({ full, rel, prodHintPath: toPosix(path.join(rootBase, rel)) });
      }
    }
  };
  walk(rootReal, [], 0);
  return { rootReal, files, notChecked };
}

function pushFinding(findings, seen, rule, verdict, file, line, resource, message, evidence, remediation) {
  const key = `${rule}|${file}|${resource || ''}|${evidence || ''}`;
  if (seen.has(key)) return;
  seen.add(key);
  findings.push({ rule, verdict, severity: verdict === 'BLOCKED' ? 'error' : 'warning', file, line: Number.isInteger(line) ? line : 1, resource: resource || null, message, evidence: evidence || null, remediation: remediation || null });
}

function scanObjectSecrets(obj, resAddr, resType, fileRel, findings, seen, depth = 0) {
  if (!isPlainObj(obj) || depth > 12) return;
  const sensRes = SENSITIVE_RES_TYPES.has(resType);
  for (const [k, v] of Object.entries(obj)) {
    const lk = k.toLowerCase();
    if ((SENSITIVE_ATTR_KEYS.has(lk) || (sensRes && SENSITIVE_RES_ATTRS.has(lk))) && isNonEmptySecret(v)) {
      pushFinding(findings, seen, 'security:tfstate-plaintext-secret', 'BLOCKED', fileRel, 1, resAddr, `Plaintext secret exposed under "${k}" in ${resAddr} (value=<redacted>)`, `resource=${resAddr} attr=${k} value=<redacted>`, 'Use ephemeral credentials or external secret references and encrypt remote state with KMS.');
    } else if (isPlainObj(v)) scanObjectSecrets(v, resAddr, resType, fileRel, findings, seen, depth + 1);
    else if (Array.isArray(v)) { for (const el of v) if (isPlainObj(el)) scanObjectSecrets(el, resAddr, resType, fileRel, findings, seen, depth + 1); }
  }
}

function auditOutputs(outputs, fileRel, findings, seen) {
  if (!isPlainObj(outputs)) return;
  for (const [name, entry] of Object.entries(outputs)) {
    if (!isPlainObj(entry) || entry.sensitive === true) continue;
    const val = 'value' in entry ? entry.value : entry.after;
    if ((SENSITIVE_ATTR_KEYS.has(name.toLowerCase()) || SENSITIVE_OUTPUT_RE.test(name)) && isNonEmptySecret(val)) {
      pushFinding(findings, seen, 'security:tfstate-plaintext-secret', 'BLOCKED', fileRel, 1, `output.${name}`, `Sensitive Terraform output "${name}" exposed in plaintext without sensitive = true (value=<redacted>)`, `output=${name} sensitive=false value=<redacted>`, 'Mark the output sensitive = true or remove secret material from Terraform outputs.');
    }
  }
}

function auditTfstateDoc(doc, fileRel, findings, seen) {
  if (!isPlainObj(doc) || typeof doc.version !== 'number' || (!Array.isArray(doc.resources) && !isPlainObj(doc.outputs) && !Array.isArray(doc.modules))) return false;
  auditOutputs(doc.outputs, fileRel, findings, seen);
  for (const res of Array.isArray(doc.resources) ? doc.resources : []) {
    if (!isPlainObj(res)) continue;
    const resType = String(res.type || 'unknown');
    const resAddr = `${res.module ? `${res.module}.` : ''}${resType}.${res.name || 'unnamed'}`;
    for (const inst of Array.isArray(res.instances) ? res.instances : []) {
      if (!isPlainObj(inst)) continue;
      scanObjectSecrets(inst.attributes, resAddr, resType, fileRel, findings, seen);
      scanObjectSecrets(inst.attributes_flat, resAddr, resType, fileRel, findings, seen);
    }
  }
  return true;
}

function walkPlannedModule(mod, fileRel, findings, seen, depth = 0) {
  if (!isPlainObj(mod) || depth > 12) return;
  for (const res of Array.isArray(mod.resources) ? mod.resources : []) {
    if (!isPlainObj(res)) continue;
    const resType = String(res.type || 'unknown');
    scanObjectSecrets(res.values, String(res.address || `${resType}.${res.name || 'unnamed'}`), resType, fileRel, findings, seen);
  }
  for (const child of Array.isArray(mod.child_modules) ? mod.child_modules : []) walkPlannedModule(child, fileRel, findings, seen, depth + 1);
}

function auditTfplanDoc(doc, fileRel, findings, seen) {
  if (!isPlainObj(doc) || typeof doc.format_version !== 'string' || (!Array.isArray(doc.resource_changes) && !isPlainObj(doc.planned_values))) return false;
  if (isPlainObj(doc.planned_values)) { auditOutputs(doc.planned_values.outputs, fileRel, findings, seen); walkPlannedModule(doc.planned_values.root_module, fileRel, findings, seen); }
  auditOutputs(doc.output_changes, fileRel, findings, seen);
  for (const rc of Array.isArray(doc.resource_changes) ? doc.resource_changes : []) {
    if (!isPlainObj(rc)) continue;
    const resType = String(rc.type || '');
    const resAddr = String(rc.address || `${resType}.${rc.name || 'unnamed'}`);
    const ch = isPlainObj(rc.change) ? rc.change : {};
    const actions = Array.isArray(ch.actions) ? ch.actions : [];
    if (STATEFUL_RESOURCES.has(resType) && actions.includes('delete')) {
      const label = actions.includes('create') ? 'replace (delete+create)' : 'delete';
      pushFinding(findings, seen, 'security:tfplan-destructive-stateful-change', 'BLOCKED', fileRel, 1, resAddr, `Terraform plan executes destructive ${label} on stateful resource ${resAddr}`, `resource=${resAddr} type=${resType} actions=${actions.join(',')}`, 'Add lifecycle { prevent_destroy = true }, snapshot data before change, or use zero-downtime migration.');
    }
    scanObjectSecrets(ch.before, resAddr, resType, fileRel, findings, seen);
    scanObjectSecrets(ch.after, resAddr, resType, fileRel, findings, seen);
  }
  return true;
}

function parseHclSimpleAttrs(body) {
  const attrs = new Map();
  for (let i = 0; i < body.length;) {
    while (i < body.length && /[\s,]/.test(body[i])) i += 1;
    if (i >= body.length) break;
    const m = /^([A-Za-z_][A-Za-z0-9_-]*)/.exec(body.slice(i, i + 128));
    if (!m) { i = body[i] === '"' ? skipString(body, i) : i + 1; continue; }
    let c = i + m[1].length;
    while (c < body.length && /[ \t]/.test(body[c])) c += 1;
    if (body[c] === '=' && body[c + 1] !== '=') {
      c += 1;
      while (c < body.length && /[ \t]/.test(body[c])) c += 1;
      let end = c;
      if (body[c] === '"') end = skipString(body, c);
      else if (body[c] === '{' || body[c] === '[') { const cl = matchDelim(body, c, body[c], body[c] === '{' ? '}' : ']'); end = cl >= 0 ? cl + 1 : body.length; }
      else { while (end < body.length && !/[\s,}]/.test(body[end])) end += 1; }
      attrs.set(m[1], evalHclExpr(body.slice(c, end).trim()));
      i = end;
    } else {
      const open = body.indexOf('{', c);
      i = open >= 0 ? ((cl) => (cl >= 0 ? cl + 1 : body.length))(matchDelim(body, open, '{', '}')) : c;
    }
  }
  return attrs;
}

function extractBackendBlocks(hclSource) {
  const { code } = maskHcl(hclSource);
  const lineAt = lineIndex(code);
  const backends = [];
  const scanRange = (start, end) => {
    for (let i = start; i < end; i += 1) {
      if (code[i] === '"') { i = skipString(code, i) - 1; continue; }
      if (i > 0 && /[\w-]/.test(code[i - 1])) continue;
      const kw = /^(terraform|backend)\b/.exec(code.slice(i, Math.min(end, i + 16)));
      if (!kw) continue;
      let scan = i + kw[1].length; let label = null; let open = -1;
      while (scan < end) {
        while (scan < end && /[ \t]/.test(code[scan])) scan += 1;
        if (code[scan] === '"') { const sEnd = skipString(code, scan); label = code.slice(scan + 1, Math.max(scan + 1, sEnd - 1)); scan = sEnd; }
        else if (code[scan] === '{') { open = scan; break; }
        else break;
      }
      const close = open >= 0 ? matchDelim(code, open, '{', '}') : -1;
      if (close < 0 || close >= end) continue;
      if (kw[1] === 'terraform') scanRange(open + 1, close);
      else if (label) backends.push({ type: label, line: lineAt(i), attrs: parseHclSimpleAttrs(code.slice(open + 1, close)) });
      i = close;
    }
  };
  scanRange(0, code.length);
  return backends;
}

function auditBackendFile(hclSource, fileRel, prodHintPath, findings, seen) {
  const blocks = extractBackendBlocks(hclSource);
  if (blocks.length === 0) return false;
  for (const b of blocks) {
    const bType = b.type.toLowerCase();
    const res = `terraform.backend.${bType}`;
    if (bType === 's3') {
      const enc = b.attrs.get('encrypt') === true;
      const kms = typeof b.attrs.get('kms_key_id') === 'string' && b.attrs.get('kms_key_id').trim().length > 0;
      if (!enc || !kms) pushFinding(findings, seen, 'security:tfstate-backend-unencrypted', 'BLOCKED', fileRel, b.line, res, `Terraform S3 backend is missing ${[!enc && 'encrypt = true', !kms && 'kms_key_id'].filter(Boolean).join(' and ')}`, `backend=s3 encrypt=${enc} kms_key_id=${kms ? 'configured' : 'missing'}`, 'Set encrypt = true and a customer-managed kms_key_id in backend "s3".');
    } else if (bType === 'gcs') {
      const key = b.attrs.get('encryption_key') || b.attrs.get('kms_encryption_key');
      if (typeof key !== 'string' || !key.trim()) pushFinding(findings, seen, 'security:tfstate-backend-unencrypted', 'BLOCKED', fileRel, b.line, res, 'Terraform GCS backend is missing encryption_key / KMS protection', 'backend=gcs encryption_key=missing', 'Configure encryption_key (or KMS protection) on backend "gcs".');
    } else if (bType === 'local' && PROD_PATH_RE.test(prodHintPath)) {
      pushFinding(findings, seen, 'security:tfstate-local-backend-prod', 'ADVISORY', fileRel, b.line, res, `Terraform local backend declared in production path "${fileRel}"`, 'backend=local scope=production', 'Migrate production state to an encrypted, locking remote backend (S3 + KMS or GCS + KMS).');
    }
  }
  return true;
}

function auditTfstateSecurity(targetPath, opts = {}) {
  const maxBytes = Number.isInteger(opts.maxFileBytes) ? opts.maxFileBytes : DEFAULT_MAX_BYTES;
  const { rootReal, files, notChecked } = collectCandidateFiles(targetPath, opts);
  const findings = []; const seen = new Set();
  const summary = { filesAudited: 0, stateFiles: 0, planFiles: 0, backendFiles: 0, blocking: 0, advisory: 0 };
  for (const item of files) {
    const read = readRegularNoFollow(item.full, rootReal, maxBytes);
    if (!read.ok) { notChecked.push({ file: item.rel, reason: read.reason }); continue; }
    const lower = item.rel.toLowerCase();
    if (lower.endsWith('.tf')) { if (auditBackendFile(read.content, item.rel, item.prodHintPath, findings, seen)) { summary.backendFiles += 1; summary.filesAudited += 1; } continue; }
    let parsed;
    try { parsed = JSON.parse(read.content); } catch (err) { notChecked.push({ file: item.rel, reason: `invalid-json: ${err.message}` }); continue; }
    if ((lower.endsWith('.tfstate') || lower.endsWith('.tfstate.backup')) && auditTfstateDoc(parsed, item.rel, findings, seen)) { summary.stateFiles += 1; summary.filesAudited += 1; }
    else if (auditTfplanDoc(parsed, item.rel, findings, seen)) { summary.planFiles += 1; summary.filesAudited += 1; }
  }
  findings.sort((a, b) => (a.verdict === b.verdict ? 0 : a.verdict === 'BLOCKED' ? -1 : 1) || cmpAsc(a.file, b.file) || (a.line - b.line) || cmpAsc(a.rule, b.rule) || cmpAsc(a.message, b.message));
  summary.blocking = findings.filter((f) => f.verdict === 'BLOCKED').length;
  summary.advisory = findings.filter((f) => f.verdict === 'ADVISORY').length;
  const status = summary.filesAudited === 0 ? 'NOT CHECKED' : (summary.blocking > 0 ? 'BLOCKED' : (summary.advisory > 0 ? 'ADVISORY' : 'PASSED'));
  const digestSha256 = sha256Hex(canonicalJson({ status, summary, findings, notChecked }));
  return { schemaVersion: '1.0.0', target: toPosix(targetPath || '.'), status, verdict: status, summary, findings, notChecked, digestSha256 };
}

function formatMarkdown(report) {
  const s = report.summary || {};
  const lines = [
    '# Terraform State, Backend & Plan Security Audit', '',
    `- **Status:** \`${report.status}\` | **Files Audited:** ${s.filesAudited || 0} (state: ${s.stateFiles || 0}, plan: ${s.planFiles || 0}, backend: ${s.backendFiles || 0})`,
    `- **Findings:** ${s.blocking || 0} blocking, ${s.advisory || 0} advisory | **Digest (SHA-256):** \`${report.digestSha256}\``, '',
  ];
  if (report.findings.length === 0) lines.push(report.status === 'PASSED' ? 'No blocking or advisory Terraform state/backend/plan findings detected.' : 'No Terraform state, plan, or backend files were audited (`NOT CHECKED`).');
  else lines.push('| Verdict | Rule | Location | Message |', '| --- | --- | --- | --- |', ...report.findings.map((f) => `| ${f.verdict} | \`${f.rule}\` | \`${f.file}:${f.line}\` | ${f.message.replace(/\|/g, '\\|')} |`));
  if (report.notChecked && report.notChecked.length > 0) lines.push('', '## Not Checked', '', ...report.notChecked.map((n) => `- \`${n.file}\`: ${n.reason}`));
  return `${lines.join('\n')}\n`;
}

function formatSarif(report) {
  const ruleIds = [...new Set((report.findings || []).map((f) => f.rule))].sort(cmpAsc);
  return { $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0', runs: [{ tool: { driver: { name: 'GateTest', rules: ruleIds.map((id) => ({ id, shortDescription: { text: id } })) } }, results: (report.findings || []).map((f) => ({ ruleId: f.rule, level: f.verdict === 'BLOCKED' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line || 1 } } }] })) }] };
}

function signDsse(report, privateKeyPem, opts = {}) {
  if (!isPlainObj(report) || !privateKeyPem) throw new TypeError('report object and Ed25519 private key PEM are required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: String(opts.subjectName || path.basename(report.target || 'tfstate-audit') || 'tfstate-audit'), digest: { sha256: report.digestSha256 } }], predicateType: PREDICATE_TYPE, predicate: { status: report.status, summary: report.summary, findings: report.findings, notChecked: report.notChecked, digestSha256: report.digestSha256 } };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyDsse(envelope, publicKeyPem) {
  const fail = (reason, status = 'invalid') => ({ ok: false, verified: false, status, reason });
  if (!isPlainObj(envelope)) return fail('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return fail('Ed25519 public key PEM is required', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('DSSE payload or signatures invalid');
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const expBuf = Buffer.from(expectedKeyId, 'utf8');
  const matching = envelope.signatures.filter((s) => isPlainObj(s) && typeof s.keyid === 'string' && Buffer.byteLength(s.keyid) === expBuf.length && crypto.timingSafeEqual(Buffer.from(s.keyid, 'utf8'), expBuf));
  if (matching.length === 0) return fail('No signature matches trusted public key');
  const pae = dssePae(envelope.payloadType, payloadBuf);
  if (!matching.some((e) => { const sigBuf = decodeStrictBase64(e.sig); return Boolean(sigBuf && sigBuf.length === 64 && crypto.verify(null, pae, pubKey, sigBuf)); })) return fail('Ed25519 DSSE signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!isPlainObj(statement) || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== PREDICATE_TYPE || !isPlainObj(statement.predicate) || !VALID_STATUSES.has(statement.predicate.status)) return fail('Invalid in-toto Statement v1 envelope');
  return { ok: true, verified: true, status: 'verified', reason: `Verified DSSE Ed25519 attestation (${expectedKeyId.slice(0, 12)})`, keyId: expectedKeyId, statement };
}

module.exports = { PREDICATE_TYPE, auditTfstateSecurity, formatMarkdown, formatSarif, signDsse, verifyDsse, readRegularNoFollow };
