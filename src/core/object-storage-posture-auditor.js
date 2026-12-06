'use strict';

/** Offline Cloud Object-Storage & Data-Lake Security Posture Auditor (AWS S3 / GCS / Azure / MinIO). */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt, isAuditNonProdDir } = require('./walk-excludes');
const { parseTerraformAst, getAttrValue } = require('./ast-hcl');
const { evalHclExpr } = require('./ast-hcl-lexer');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');

const PREDICATE_TYPE = 'https://gatetest.io/attestations/object-storage-posture/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 5000;
const MAX_DEPTH = 25;
const STORAGE_JSON_RE = /(?:bucket|storage|s3|minio).*\.json$/i;
const PUBLIC_ACLS = new Set(['public-read', 'public-read-write', 'authenticated-read', 'publicread', 'publicreadwrite', 'authenticatedread']);
const PUBLIC_GCS = new Set(['allusers', 'allauthenticatedusers']);
const WEAK_TLS = new Set(['tls1_0', 'tls1_1', 'tls1.0', 'tls1.1', '1.0', '1.1', 'sslv3']);
const MINIO_PUBLIC = new Set(['download', 'public', 'readwrite', 'readonly']);
const S3_PAB_KEYS = ['block_public_acls', 'block_public_policy', 'ignore_public_acls', 'restrict_public_buckets'];
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const VALID_STATUSES = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);

const RULES = Object.freeze({
  publicAccess: Object.freeze({ id: 'security:storage-public-access-enabled', cwe: 'CWE-284', severity: 'error', verdict: 'BLOCKED', title: 'Public object-storage access enabled', remediation: 'Block public ACLs/policies, remove allUsers/allAuthenticatedUsers/wildcard grants, and disable anonymous bucket access.' }),
  encryption: Object.freeze({ id: 'security:storage-encryption-disabled', cwe: 'CWE-311', severity: 'error', verdict: 'BLOCKED', title: 'Object-storage encryption at rest disabled', remediation: 'Enable server-side encryption (KMS or AES256) and forbid none/disabled encryption settings.' }),
  transport: Object.freeze({ id: 'tls-security:storage-insecure-transport', cwe: 'CWE-319', severity: 'error', verdict: 'BLOCKED', title: 'Insecure or legacy transport allowed on object storage', remediation: 'Enforce HTTPS-only transport and set minimum TLS version to TLS 1.2 or higher.' }),
  resilience: Object.freeze({ id: 'security:storage-versioning-or-logging-disabled', cwe: 'CWE-778', severity: 'warning', verdict: 'ADVISORY', title: 'Bucket versioning, access logging, or object lock disabled', remediation: 'Enable object versioning, access logging, and object lock for auditability and ransomware resilience.' }),
});

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const cmpAsc = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const low = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const hasPublicGcs = (val) => (typeof val === 'string' ? PUBLIC_GCS.has(low(val)) : Array.isArray(val) && val.some((v) => PUBLIC_GCS.has(low(v))));
const safeHexEqual = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8'); const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
};
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
};
const isInsideRoot = (root, cand) => cand === root || (!path.relative(root, cand).startsWith('..') && !path.isAbsolute(path.relative(root, cand)) && path.relative(root, cand) !== '');

function readRegularNoFollow(absPath, canonicalRoot, maxBytes = MAX_FILE_BYTES) {
  let fd = null;
  try {
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (st.size > maxBytes) return { ok: false, reason: `exceeds-${maxBytes}-bytes` };
    if (canonicalRoot && !isInsideRoot(canonicalRoot, fs.realpathSync(absPath))) return { ok: false, reason: 'realpath-escape' };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    const code = err && err.code ? err.code : 'read-error';
    return { ok: false, reason: code === 'ELOOP' ? 'symlink-refused' : code };
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (err) { void err; } } }
}

const addFinding = (findings, rule, file, line, resource, message) => {
  findings.push({ rule: rule.id, ruleId: rule.id, cwe: rule.cwe, severity: rule.severity, verdict: rule.verdict, file, line: Number.isInteger(line) && line > 0 ? line : 1, resource, message, remediation: rule.remediation });
};

function hasWildcardAllowPolicy(raw) {
  let doc = raw;
  if (typeof doc === 'string') { try { doc = JSON.parse(doc); } catch (err) { void err; return false; } }
  if (!doc || typeof doc !== 'object') return false;
  const stmts = Array.isArray(doc.Statement) ? doc.Statement : (doc.Statement ? [doc.Statement] : []);
  return stmts.some((s) => s && typeof s === 'object' && low(s.Effect) === 'allow' && (s.Principal === '*' || Boolean(s.Principal && typeof s.Principal === 'object' && Object.values(s.Principal).some((v) => v === '*' || (Array.isArray(v) && v.includes('*'))))));
}

const TF_BOOL_FALSE_CHECKS = [
  [['encryption_enabled', 'server_side_encryption'], RULES.encryption, (k) => `${k} is explicitly disabled.`],
  [['enable_https_traffic_only', 'https_traffic_only_enabled', 'enforce_https', 'require_secure_transport'], RULES.transport, (k) => `${k} is false; plaintext HTTP allowed.`],
  [['versioning_enabled', 'object_lock_enabled'], RULES.resilience, (k) => `${k} is explicitly disabled.`],
];

function auditTerraformStorage(content, relPath, findings, counts) {
  const { resources, env } = parseTerraformAst(content, false);
  let matched = false;
  const get = (node, key) => getAttrValue(node, key, env);
  for (const res of resources) {
    const t = res.type;
    const isS3 = t.startsWith('aws_s3_bucket');
    const isGcs = t.startsWith('google_storage_bucket');
    const isAz = t.startsWith('azurerm_storage_account') || t.startsWith('azurerm_storage_container');
    if (!isS3 && !isGcs && !isAz) continue;
    matched = true;
    if (t === 'aws_s3_bucket') counts.s3Buckets += 1;
    else if (t === 'google_storage_bucket') counts.gcsBuckets += 1;
    else if (t === 'azurerm_storage_account') counts.azureAccounts += 1;

    const label = `${t}.${res.name}`;
    for (const k of ['acl', 'predefined_acl']) { const f = get(res, k); if (f.found && PUBLIC_ACLS.has(low(f.value))) addFinding(findings, RULES.publicAccess, relPath, f.line, label, `Public ${k} "${f.value}" exposes bucket.`); }
    if (isS3) for (const k of S3_PAB_KEYS) { const f = get(res, k); if (f.found && f.value === false) addFinding(findings, RULES.publicAccess, relPath, f.line, label, `${k} is explicitly disabled (false).`); }
    const pol = res.attrs.get('policy');
    if (pol && hasWildcardAllowPolicy(evalHclExpr(pol.docRaw, env))) addFinding(findings, RULES.publicAccess, relPath, pol.line, label, 'Bucket policy allows wildcard Principal "*".');
    for (const k of ['member', 'members']) { const m = get(res, k); if (m.found && hasPublicGcs(m.value)) addFinding(findings, RULES.publicAccess, relPath, m.line, label, `GCS IAM ${k} grants public access.`); }
    for (const k of ['allow_nested_items_to_be_public', 'allow_blob_public_access']) { const f = get(res, k); if (f.found && f.value === true) addFinding(findings, RULES.publicAccess, relPath, f.line, label, `Azure ${k} is enabled (true).`); }
    for (const k of ['public_access_type', 'container_access_type']) { const f = get(res, k); if (f.found && typeof f.value === 'string' && !['none', 'private'].includes(low(f.value))) addFinding(findings, RULES.publicAccess, relPath, f.line, label, `Azure ${k}="${f.value}" allows public access.`); }
    for (const [keys, rule, msg] of TF_BOOL_FALSE_CHECKS) for (const k of keys) { const f = get(res, k); if (f.found && f.value === false) addFinding(findings, rule, relPath, f.line, label, msg(k)); }
    const sse = get(res, 'sse_algorithm');
    if (sse.found && (sse.value === false || low(sse.value) === 'none' || low(sse.value) === '')) addFinding(findings, RULES.encryption, relPath, sse.line, label, `sse_algorithm set to "${sse.value}".`);
    const tls = get(res, 'min_tls_version');
    if (tls.found && WEAK_TLS.has(low(tls.value))) addFinding(findings, RULES.transport, relPath, tls.line, label, `Legacy min_tls_version "${tls.value}" is insecure.`);
    for (const blk of res.blocks || []) {
      if (blk.kind === 'versioning' || blk.kind === 'logging') { const en = get(blk, 'enabled'); if (en.found && en.value === false) addFinding(findings, RULES.resilience, relPath, en.line, label, `${blk.kind}.enabled is false.`); }
      else if (blk.kind === 'versioning_configuration') { const st = get(blk, 'status'); if (st.found && ['suspended', 'disabled'].includes(low(st.value))) addFinding(findings, RULES.resilience, relPath, st.line, label, `versioning_configuration.status is "${st.value}".`); }
      else if (blk.kind === 'encryption' || blk.kind === 'server_side_encryption_configuration') {
        const en = get(blk, 'enabled'); const alg = get(blk, 'sse_algorithm');
        if (en.found && en.value === false) addFinding(findings, RULES.encryption, relPath, en.line, label, `${blk.kind}.enabled is false.`);
        if (alg.found && (alg.value === false || low(alg.value) === 'none')) addFinding(findings, RULES.encryption, relPath, alg.line, label, `${blk.kind}.sse_algorithm is "${alg.value}".`);
      }
    }
  }
  return matched;
}

function classifyJsonProvider(cfg, relPath) {
  const hint = low(cfg.provider || cfg.cloud || cfg.kind || cfg.type || '');
  const base = low(path.basename(relPath));
  if (hint.includes('minio') || base.includes('minio') || 'anonymous' in cfg || 'accessPolicy' in cfg) return 'minio';
  if (hint.includes('gcs') || hint.includes('google') || 'google_storage_bucket' in cfg || base.includes('gcs')) return 'gcs';
  if (hint.includes('azure') || 'azurerm_storage_account' in cfg || 'allow_nested_items_to_be_public' in cfg || 'public_access_type' in cfg || base.includes('azure')) return 'azure';
  return 's3';
}

function auditJsonBucket(cfg, relPath, name, findings, counts) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return;
  const prov = classifyJsonProvider(cfg, relPath);
  counts[prov === 's3' ? 's3Buckets' : (prov === 'gcs' ? 'gcsBuckets' : (prov === 'azure' ? 'azureAccounts' : 'minioBuckets'))] += 1;

  const res = String(cfg.name || cfg.bucket || cfg.accountName || name);
  if (PUBLIC_ACLS.has(low(cfg.acl))) addFinding(findings, RULES.publicAccess, relPath, 1, res, `Public ACL "${cfg.acl}" configured.`);
  const pab = cfg.publicAccessBlock && typeof cfg.publicAccessBlock === 'object' ? cfg.publicAccessBlock : cfg;
  for (const k of [...S3_PAB_KEYS, 'blockPublicAcls', 'blockPublicPolicy', 'ignorePublicAcls', 'restrictPublicBuckets']) {
    if (pab[k] === false) addFinding(findings, RULES.publicAccess, relPath, 1, res, `${k} is disabled (false).`);
  }
  if (hasPublicGcs(cfg.member) || hasPublicGcs(cfg.members)) addFinding(findings, RULES.publicAccess, relPath, 1, res, 'Public GCS principal granted.');
  if (cfg.allow_nested_items_to_be_public === true || cfg.allowBlobPublicAccess === true) addFinding(findings, RULES.publicAccess, relPath, 1, res, 'Public blob/nested item access enabled.');
  const pat = cfg.public_access_type ?? cfg.publicAccessType;
  if (typeof pat === 'string' && !['none', 'private'].includes(low(pat))) addFinding(findings, RULES.publicAccess, relPath, 1, res, `public_access_type "${pat}" allows public access.`);
  for (const k of ['anonymous', 'accessPolicy', 'policy']) if (typeof cfg[k] === 'string' && MINIO_PUBLIC.has(low(cfg[k]))) addFinding(findings, RULES.publicAccess, relPath, 1, res, `Anonymous/public MinIO policy "${cfg[k]}" enabled.`);
  if (hasWildcardAllowPolicy(cfg.policy || cfg.bucketPolicy || cfg)) addFinding(findings, RULES.publicAccess, relPath, 1, res, 'Bucket policy grants wildcard Principal "*".');

  const enc = cfg.encryption && typeof cfg.encryption === 'object' ? cfg.encryption : null;
  if ([cfg.encryption_enabled, cfg.encryptionEnabled, cfg.server_side_encryption, cfg.serverSideEncryption, cfg.encryption, cfg.kms, cfg.kmsEnabled, enc && enc.enabled].includes(false)
    || low(cfg.sse_algorithm ?? cfg.sseAlgorithm ?? (enc && (enc.sseAlgorithm || enc.algorithm))) === 'none') addFinding(findings, RULES.encryption, relPath, 1, res, 'Server-side encryption / KMS is explicitly disabled.');
  if ([cfg.enable_https_traffic_only, cfg.https_traffic_only_enabled, cfg.enforceHttps, cfg.enforce_https, cfg.requireSecureTransport, cfg.require_secure_transport].includes(false)) addFinding(findings, RULES.transport, relPath, 1, res, 'HTTPS / secure transport enforcement is disabled.');
  const tls = cfg.min_tls_version ?? cfg.minTlsVersion;
  if (WEAK_TLS.has(low(tls))) addFinding(findings, RULES.transport, relPath, 1, res, `Insecure min TLS version "${tls}".`);

  const ver = cfg.versioning;
  if (ver === false || ['suspended', 'disabled'].includes(low(ver)) || (ver && typeof ver === 'object' && (ver.enabled === false || ['suspended', 'disabled'].includes(low(ver.status))))) addFinding(findings, RULES.resilience, relPath, 1, res, 'Bucket versioning is disabled or suspended.');
  if (cfg.logging === false || (cfg.logging && typeof cfg.logging === 'object' && cfg.logging.enabled === false)) addFinding(findings, RULES.resilience, relPath, 1, res, 'Bucket access logging is disabled.');
  if ([cfg.objectLock, cfg.object_lock, cfg.objectLockEnabled, cfg.objectLock && cfg.objectLock.enabled].includes(false)) addFinding(findings, RULES.resilience, relPath, 1, res, 'Bucket object lock is disabled.');
}

const STORAGE_CFG_KEYS = new Set([
  'acl', 'publicAccessBlock', 'block_public_acls', 'blockPublicAcls', 'block_public_policy', 'blockPublicPolicy',
  'member', 'members', 'allow_nested_items_to_be_public', 'allowBlobPublicAccess', 'public_access_type', 'publicAccessType',
  'anonymous', 'accessPolicy', 'policy', 'bucketPolicy', 'encryption', 'encryption_enabled', 'encryptionEnabled',
  'server_side_encryption', 'serverSideEncryption', 'sse_algorithm', 'sseAlgorithm', 'kms', 'kmsEnabled',
  'enable_https_traffic_only', 'https_traffic_only_enabled', 'enforceHttps', 'enforce_https', 'requireSecureTransport', 'require_secure_transport',
  'min_tls_version', 'minTlsVersion', 'versioning', 'logging', 'objectLock', 'object_lock', 'objectLockEnabled',
  'bucket', 'accountName', 'google_storage_bucket', 'azurerm_storage_account',
]);
const isStorageConfigObject = (obj) => Boolean(obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).some((k) => STORAGE_CFG_KEYS.has(k)));

function auditJsonStorage(content, relPath, findings, counts) {
  let parsed;
  try { parsed = JSON.parse(content); } catch (err) { return { ok: false, reason: `invalid-json: ${err.message}` }; }
  if (!parsed || typeof parsed !== 'object') return { ok: false, reason: 'invalid-json-root' };
  const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.buckets) ? parsed.buckets : (Array.isArray(parsed.storageAccounts) ? parsed.storageAccounts : null));
  if (list) {
    const valid = list.filter(isStorageConfigObject);
    if (valid.length === 0) return { ok: true, matched: false };
    valid.forEach((item, idx) => auditJsonBucket(item, relPath, `${path.basename(relPath)}[${idx}]`, findings, counts));
    return { ok: true, matched: true };
  }
  if (!isStorageConfigObject(parsed)) return { ok: true, matched: false };
  auditJsonBucket(parsed, relPath, path.basename(relPath), findings, counts);
  return { ok: true, matched: true };
}

function auditObjectStoragePosture(targetPath, opts = {}) {
  const maxFileBytes = Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0 ? opts.maxFileBytes : MAX_FILE_BYTES;
  const maxFiles = Number.isFinite(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : MAX_FILES;
  const maxDepth = Number.isFinite(opts.maxDepth) && opts.maxDepth >= 0 ? opts.maxDepth : MAX_DEPTH;
  const counts = { s3Buckets: 0, gcsBuckets: 0, azureAccounts: 0, minioBuckets: 0 };
  const findings = []; const auditedFiles = []; const fileDigests = []; const notChecked = [];

  const finalize = (status, reason, resolvedTarget) => {
    findings.sort((a, b) => cmpAsc(a.verdict, b.verdict) || cmpAsc(a.file, b.file) || (a.line - b.line) || cmpAsc(a.rule, b.rule));
    const summary = { filesAudited: auditedFiles.length, ...counts, blocking: findings.filter((f) => f.verdict === 'BLOCKED').length, advisory: findings.filter((f) => f.verdict === 'ADVISORY').length };
    const digestSha256 = sha256Hex(canonicalJson({ status, summary, fileDigests, findings }));
    return { predicateType: PREDICATE_TYPE, status, verdict: status, ok: status === 'PASSED' || status === 'ADVISORY', reason: reason || null, target: resolvedTarget || null, digestSha256, summary, auditedFiles, notChecked, findings };
  };

  if (typeof targetPath !== 'string' || !targetPath.trim()) return finalize('NOT CHECKED', 'targetPath must be a non-empty string', null);
  let canonicalTarget; let stat;
  try { canonicalTarget = fs.realpathSync(targetPath); stat = fs.lstatSync(canonicalTarget); }
  catch (err) { return finalize('NOT CHECKED', `Cannot resolve target: ${(err && err.code) || 'ERR_TARGET'}`, null); }

  const processFile = (absPath, relPath, canonicalRoot) => {
    const ext = path.extname(absPath).toLowerCase();
    const isTf = ext === '.tf'; const isJson = ext === '.json' && STORAGE_JSON_RE.test(path.basename(absPath));
    if (!isTf && !isJson) return;
    if (auditedFiles.length >= maxFiles) { notChecked.push({ file: relPath, reason: `exceeds-max-files-${maxFiles}` }); return; }
    const rd = readRegularNoFollow(absPath, canonicalRoot, maxFileBytes);
    if (!rd.ok) { notChecked.push({ file: relPath, reason: rd.reason }); return; }
    if (isTf) {
      if (auditTerraformStorage(rd.content, relPath, findings, counts)) { auditedFiles.push(relPath); fileDigests.push({ file: relPath, sha256: sha256Hex(rd.content) }); }
    } else {
      const res = auditJsonStorage(rd.content, relPath, findings, counts);
      if (!res.ok) notChecked.push({ file: relPath, reason: res.reason });
      else if (res.matched) { auditedFiles.push(relPath); fileDigests.push({ file: relPath, sha256: sha256Hex(rd.content) }); }
    }
  };

  if (stat.isFile()) processFile(canonicalTarget, path.basename(canonicalTarget), path.dirname(canonicalTarget));
  else if (stat.isDirectory()) {
    const visited = new Set([canonicalTarget]);
    const queue = [{ dir: canonicalTarget, ancestors: [], depth: 0 }];
    while (queue.length > 0) {
      const { dir, ancestors, depth } = queue.shift();
      if (depth > maxDepth) { notChecked.push({ file: ancestors.join('/') || '.', reason: 'max-depth' }); continue; }
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (err) { notChecked.push({ file: ancestors.join('/') || '.', reason: (err && err.code) || 'readdir-error' }); continue; }
      entries.sort((a, b) => cmpAsc(a.name, b.name));
      for (const e of entries) {
        const full = path.join(dir, e.name);
        const rel = ancestors.length > 0 ? `${ancestors.join('/')}/${e.name}` : e.name;
        if (e.isSymbolicLink()) { notChecked.push({ file: rel, reason: 'symlink-refused' }); continue; }
        if (e.isDirectory()) {
          if (isExcludedDirAt(ancestors, e.name) || isAuditNonProdDir(ancestors, e.name)) continue;
          let realSub;
          try { realSub = fs.realpathSync(full); } catch (err) { notChecked.push({ file: rel, reason: (err && err.code) || 'realpath-error' }); continue; }
          if (!isInsideRoot(canonicalTarget, realSub)) { notChecked.push({ file: rel, reason: 'realpath-escape' }); continue; }
          if (!visited.has(realSub)) { visited.add(realSub); queue.push({ dir: realSub, ancestors: [...ancestors, e.name], depth: depth + 1 }); }
        } else if (e.isFile()) processFile(full, rel, canonicalTarget);
      }
    }
  } else return finalize('NOT CHECKED', 'Target is neither a regular file nor directory', canonicalTarget);

  if (auditedFiles.length === 0) return finalize('NOT CHECKED', 'No AWS S3, GCS, Azure Storage, or MinIO configurations found', canonicalTarget);
  const status = findings.some((f) => f.verdict === 'BLOCKED') ? 'BLOCKED' : (findings.length > 0 ? 'ADVISORY' : 'PASSED');
  return finalize(status, null, canonicalTarget);
}

function formatMarkdown(report) {
  const s = report.summary;
  const lines = [
    '# Object-Storage & Data-Lake Security Posture Audit', '',
    `- **Status:** ${report.status}`,
    `- **Files Audited:** ${s.filesAudited} (Blocking: ${s.blocking}, Advisory: ${s.advisory})`,
    `- **Inventory:** S3=${s.s3Buckets}, GCS=${s.gcsBuckets}, Azure=${s.azureAccounts}, MinIO=${s.minioBuckets}`,
    `- **Digest (SHA-256):** \`${report.digestSha256}\``,
  ];
  if (report.reason) lines.push(`- **Reason:** ${report.reason}`);
  if (report.findings.length > 0) lines.push('', '## Findings', '', ...report.findings.map((f) => `- **[${f.verdict}]** \`${f.file}:${f.line}\` (${f.resource}) — \`${f.rule}\`: ${f.message}`));
  return `${lines.join('\n')}\n`;
}

function formatSarif(report) {
  const rules = Object.values(RULES).map((r) => ({ id: r.id, shortDescription: { text: r.title }, help: { text: r.remediation }, defaultConfiguration: { level: r.severity === 'error' ? 'error' : 'warning' }, properties: { cwe: r.cwe } }));
  const results = (report.findings || []).map((f) => ({ ruleId: f.rule, level: f.severity === 'error' ? 'error' : 'warning', message: { text: `[${f.resource}] ${f.message}` }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line } } }] }));
  return { version: '2.1.0', $schema: 'https://json.schemastore.org/sarif-2.1.0.json', runs: [{ tool: { driver: { name: 'GateTest Object Storage Posture Auditor', rules } }, results }] };
}

function signDsse(report, privateKeyPem, opts = {}) {
  if (!report || typeof report !== 'object') throw new TypeError('report must be an object');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: String(opts.subjectName || (report.target ? path.basename(report.target) : 'object-storage-target')), digest: { sha256: report.digestSha256 } }], predicateType: PREDICATE_TYPE, predicate: { status: report.status, digestSha256: report.digestSha256, summary: report.summary, auditedFiles: report.auditedFiles, findings: report.findings } };
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyDsse(envelope, publicKeyPem) {
  const fail = (reason) => ({ ok: false, verified: false, reason });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('DSSE envelope must be an object');
  if (!publicKeyPem) return fail('Trusted Ed25519 public key PEM is required');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('DSSE payload is not valid canonical base64');
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('DSSE envelope missing signatures');
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 key, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const matching = envelope.signatures.filter((s) => s && typeof s === 'object' && safeHexEqual(s.keyid, expectedKeyId));
  if (matching.length === 0) return fail(`No signature matches keyid "${expectedKeyId}"`);
  const pae = dssePae(envelope.payloadType, payloadBuf);
  if (!matching.some((entry) => { const b = decodeStrictBase64(entry.sig); return Boolean(b && b.length === 64 && crypto.verify(null, pae, pubKey, b)); })) return fail('DSSE Ed25519 signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid JSON payload: ${err.message}`); }
  const pred = statement && statement.predicate; const sub = Array.isArray(statement && statement.subject) ? statement.subject[0] : null;
  if (statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== PREDICATE_TYPE || !pred || !sub || !sub.digest) return fail('Invalid in-toto statement structure');
  if (!VALID_STATUSES.has(pred.status) || !safeHexEqual(sub.digest.sha256, pred.digestSha256)) return fail('Status or digest mismatch');
  return { ok: true, verified: true, keyId: expectedKeyId, status: pred.status, statement };
}

module.exports = { PREDICATE_TYPE, RULES, readRegularNoFollow, auditObjectStoragePosture, formatMarkdown, formatSarif, signDsse, verifyDsse };
