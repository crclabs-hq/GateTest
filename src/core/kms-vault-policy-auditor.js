'use strict';
/**
 * Sovereign Offline KMS, HashiCorp Vault, SOPS & Kubernetes Secret-Encryption Policy Auditor.
 * Zero-egress, O_NOFOLLOW bounded reads, AST/lexer-backed HCL + YAML parsing, four-state
 * honesty (PASSED | BLOCKED | ADVISORY | NOT CHECKED), SARIF 2.1.0, Markdown, and Ed25519 DSSE v1.
 */
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { isExcludedDirAt } = require('./walk-excludes'), { parseYamlDocuments } = require('./k8s-yaml-parse');
const { maskHcl, skipString, matchDelim, lineIndex, evalHclExpr } = require('./ast-hcl-lexer');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance'), { buildSovereignSarif } = require('./sovereign-sarif');

const PREDICATE_TYPE = 'https://gatetest.io/attestations/kms-vault-policy/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_FILE_BYTES = 1024 * 1024, MAX_FILES = 4000, MAX_DEPTH = 25;
const VALID_STATUSES = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const BROAD_VAULT_PATHS = new Set(['*', '/*', 'secret/*', 'sys/*', 'auth/*', 'secret/data/*', 'secret/metadata/*', '+']);
const EFFECTIVE_VAULT_CAPS = new Set(['create', 'update', 'delete', 'list', 'read', 'patch', 'sudo', '*']);
const SOPS_KEY_FIELDS = Object.freeze(['kms', 'age', 'gcp_kms', 'azure_kv', 'pgp', 'hc_vault_transit_uri', 'key_groups']);
const STATIC_REF_KEYS = new Set(['secretRef', 'accessKeyIDSecretRef', 'secretAccessKeySecretRef', 'sessionTokenSecretRef', 'tokenSecretRef', 'passwordSecretRef', 'clientSecretSecretRef', 'apiKeySecretRef', 'privateKeySecretRef', 'secretKeySecretRef', 'authSecretRef', 'credentialsSecretRef']);

const sha256Hex = (d) => crypto.createHash('sha256').update(d).digest('hex');
const cmpAsc = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const safeHexEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const decodeStrictBase64 = (b64) => (typeof b64 === 'string' && b64 && b64.length % 4 === 0 && STRICT_B64_RE.test(b64) ? (() => { const b = Buffer.from(b64, 'base64'); return b.toString('base64') === b64 ? b : null; })() : null);
const isInsideRoot = (root, target) => target === root || (() => { const r = path.relative(root, target); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); })();
const addFinding = (findings, rule, standing, file, line, message, suggestion) => {
  const blk = standing === 'BLOCKING';
  findings.push({ rule, ruleId: rule, prover: 'kms-vault-policy-auditor', standing: blk ? 'blocking' : 'advisory', verdict: blk ? 'BLOCKED' : 'ADVISORY', severity: blk ? 'error' : 'warning', file, line: Number.isInteger(line) && line > 0 ? line : 1, message, suggestion });
};

function readRegularFileNoFollow(absPath, canonicalRoot, maxBytes = MAX_FILE_BYTES) {
  let fd = null;
  try {
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (stat.size > maxBytes) return { ok: false, reason: `exceeds-${maxBytes}-bytes` };
    if (canonicalRoot && !isInsideRoot(canonicalRoot, fs.realpathSync(absPath))) return { ok: false, reason: 'realpath-escape' };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    const code = (err && err.code) || 'read-error';
    return { ok: false, reason: code === 'ELOOP' || code === 'EMLINK' ? 'symlink-refused' : code };
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } } }
}

function auditVaultPolicyRules(relPath, entries, findings) {
  for (const { pattern, caps, line } of entries) {
    const normPath = String(pattern || '').trim().replace(/^\/+/, '');
    const normCaps = caps.map((c) => String(c || '').trim().toLowerCase());
    if (normCaps.includes('sudo') || normCaps.includes('*')) {
      addFinding(findings, 'security:vault-policy-wildcard-or-sudo', 'BLOCKING', relPath, line, `Vault policy path "${pattern}" grants privileged capability (${normCaps.join(', ')})`, 'Remove "sudo" and "*" capabilities; scope to least-privilege explicit paths.');
    } else if (BROAD_VAULT_PATHS.has(normPath) && normCaps.some((c) => EFFECTIVE_VAULT_CAPS.has(c))) {
      addFinding(findings, 'security:vault-policy-wildcard-or-sudo', 'BLOCKING', relPath, line, `Vault policy grants broad wildcard path "${pattern}" with capabilities [${normCaps.join(', ')}]`, 'Scope Vault path to an application-specific prefix instead of root/secret/sys wildcards.');
    }
  }
}

function auditVaultHcl(relPath, content, findings) {
  const { code, docs } = maskHcl(content);
  const lineAt = lineIndex(code);
  const entries = [];
  const PATH_RE = /path[ \t]+"/y;
  for (let i = 0; i < code.length; i += 1) {
    if (code[i] === '"') { i = skipString(code, i) - 1; continue; }
    if (code[i] !== 'p' || /[\w-]/.test(code[i - 1] || ' ')) continue;
    PATH_RE.lastIndex = i;
    const m = PATH_RE.exec(code);
    if (!m) continue;
    const qStart = i + m[0].length - 1;
    const strEnd = skipString(code, qStart);
    const pattern = code.slice(qStart + 1, Math.max(qStart + 1, strEnd - 1));
    let scan = strEnd;
    while (scan < code.length && /\s/.test(code[scan])) scan += 1;
    const close = code[scan] === '{' ? matchDelim(code, scan, '{', '}') : -1;
    if (close <= scan) continue;
    const capMatch = /\bcapabilities\s*=\s*(\[[\s\S]*?\])/.exec(docs.slice(scan + 1, close));
    const caps = capMatch ? evalHclExpr(capMatch[1], null) : null;
    if (Array.isArray(caps)) entries.push({ pattern, caps, line: lineAt(i) });
    i = close;
  }
  if (entries.length === 0) return false;
  auditVaultPolicyRules(relPath, entries, findings);
  return true;
}

const isWildcardPrincipal = (p) => p === '*' || (Boolean(p && typeof p === 'object') && Object.values(p).some((v) => v === '*' || (Array.isArray(v) && v.includes('*'))));
const isWildcardKmsAction = (action) => (Array.isArray(action) ? action : (action ? [action] : [])).some((a) => { const s = String(a || '').trim().toLowerCase(); return s === '*' || s === 'kms:*'; });

function extractKmsConfigs(doc) {
  const out = [];
  const collect = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    if (['EnableKeyRotation', 'enable_key_rotation', 'DeletionWindowInDays', 'deletion_window_in_days', 'Statement', 'KeyPolicy', 'Policy', 'policy'].some((k) => k in obj)) out.push(obj);
    if (obj.Properties && typeof obj.Properties === 'object') collect(obj.Properties);
  };
  collect(doc);
  if (doc && doc.resource && doc.resource.aws_kms_key && typeof doc.resource.aws_kms_key === 'object') Object.values(doc.resource.aws_kms_key).forEach(collect);
  return out;
}

function auditKmsJson(relPath, doc, findings) {
  let recognized = false;
  for (const cfg of extractKmsConfigs(doc)) {
    const policyDocs = cfg.Statement ? [cfg] : [];
    for (const key of ['KeyPolicy', 'Policy', 'policy']) {
      if (typeof cfg[key] === 'string') { try { policyDocs.push(JSON.parse(cfg[key])); } catch (err) { void err; } }
      else if (cfg[key] && typeof cfg[key] === 'object') policyDocs.push(cfg[key]);
    }
    const rotKey = 'EnableKeyRotation' in cfg ? cfg.EnableKeyRotation : cfg.enable_key_rotation;
    const delKey = 'DeletionWindowInDays' in cfg ? cfg.DeletionWindowInDays : cfg.deletion_window_in_days;
    if (rotKey !== undefined || delKey !== undefined) recognized = true;
    for (const pdoc of policyDocs) {
      for (const stmt of (Array.isArray(pdoc.Statement) ? pdoc.Statement : (pdoc.Statement ? [pdoc.Statement] : []))) {
        if (!stmt || typeof stmt !== 'object') continue;
        const actions = Array.isArray(stmt.Action) ? stmt.Action : (stmt.Action ? [stmt.Action] : []);
        if (actions.some((a) => /^kms:/i.test(String(a)) || String(a) === '*')) recognized = true;
        if (String(stmt.Effect || '').toLowerCase() === 'allow' && isWildcardPrincipal(stmt.Principal) && isWildcardKmsAction(stmt.Action)) {
          addFinding(findings, 'security:kms-key-rotation-or-wildcard', 'BLOCKING', relPath, 1, 'KMS key policy allows wildcard "kms:*" to Principal "*"', 'Restrict Principal to explicit IAM role/account ARNs and enumerate required KMS actions.');
        }
      }
    }
    if (rotKey === false) addFinding(findings, 'security:kms-key-rotation-or-wildcard', 'ADVISORY', relPath, 1, 'KMS key has automatic key rotation disabled (EnableKeyRotation: false)', 'Enable automatic annual key rotation (EnableKeyRotation: true).');
    if (typeof delKey === 'number' && delKey < 7) addFinding(findings, 'security:kms-key-rotation-or-wildcard', 'ADVISORY', relPath, 1, `KMS key DeletionWindowInDays (${delKey}) is below the 7-day minimum safety floor`, 'Set DeletionWindowInDays to at least 7 (recommended 30 days).');
  }
  return recognized;
}

const yamlScalar = (n) => (n && n.type === 'scalar' ? n.value : undefined);
const yamlHasValue = (n) => Boolean(n && (n.type === 'scalar' ? n.value !== null && String(n.value).trim() : (n.type === 'seq' ? n.items.some(yamlHasValue) : n.type === 'map' && Object.keys(n.map).length > 0)));

function auditSopsYaml(relPath, content, findings) {
  const root = parseYamlDocuments(content)[0];
  const rulesNode = root && root.type === 'map' ? root.map.creation_rules : null;
  if (!rulesNode || rulesNode.type !== 'seq' || rulesNode.items.length === 0) {
    addFinding(findings, 'security:sops-unencrypted-scope-or-weak-key', 'BLOCKING', relPath, 1, 'SOPS config defines no creation_rules', 'Define at least one creation_rules entry with kms, age, gcp_kms, azure_kv, or pgp recipients.');
    return true;
  }
  for (const item of rulesNode.items) {
    if (!item || item.type !== 'map') continue;
    const unenc = yamlScalar(item.map.unencrypted_regex);
    if (typeof unenc === 'string' && /^(?:\^)?(?:\.\*|\.\+)(?:\$)?$/.test(unenc.trim())) {
      addFinding(findings, 'security:sops-unencrypted-scope-or-weak-key', 'BLOCKING', relPath, item.map.unencrypted_regex.line || item.line, `SOPS creation rule sets unencrypted_regex "${unenc}" leaving all keys plaintext`, 'Remove catch-all unencrypted_regex and specify encrypted_regex for secret fields.');
    }
    if (!SOPS_KEY_FIELDS.some((k) => yamlHasValue(item.map[k]))) {
      addFinding(findings, 'security:sops-unencrypted-scope-or-weak-key', 'BLOCKING', relPath, item.line, 'SOPS creation rule has zero key recipients (kms/age/gcp_kms/azure_kv/pgp)', 'Configure at least one KMS, age, GCP KMS, Azure Key Vault, or PGP recipient.');
    }
    const encRegex = yamlScalar(item.map.encrypted_regex) || yamlScalar(item.map.encrypted_suffix);
    const pathRegex = yamlScalar(item.map.path_regex);
    if (!encRegex && (!pathRegex || String(pathRegex).includes('.*'))) {
      addFinding(findings, 'security:sops-unencrypted-scope-or-weak-key', 'ADVISORY', relPath, item.line, 'SOPS creation rule omits encrypted_regex on a broad path_regex', 'Add encrypted_regex (for example ^(data|stringData)$) to scope secret fields.');
    }
  }
  return true;
}

function collectStaticRefs(node, out) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'map') {
    for (const [k, v] of Object.entries(node.map)) { if (STATIC_REF_KEYS.has(k)) out.push({ key: k, line: v.keyLine || v.line || node.line }); collectStaticRefs(v, out); }
  } else if (node.type === 'seq') for (const it of node.items) collectStaticRefs(it, out);
}

const isSopsEncryptedSecret = (doc) => Boolean(doc.map.sops && doc.map.sops.type === 'map') || ['data', 'stringData'].some((f) => {
  const vals = doc.map[f] && doc.map[f].type === 'map' ? Object.values(doc.map[f].map) : [];
  return vals.length > 0 && vals.every((v) => typeof yamlScalar(v) === 'string' && yamlScalar(v).startsWith('ENC['));
});

function auditK8sYaml(relPath, content, findings) {
  let manifests = 0;
  for (const doc of parseYamlDocuments(content)) {
    if (!doc || doc.type !== 'map') continue;
    const kind = yamlScalar(doc.map.kind);
    if (kind === 'SealedSecret' || kind === 'ExternalSecret') { manifests += 1; continue; }
    if (kind === 'Secret') {
      manifests += 1;
      const hasData = ['data', 'stringData'].some((k) => doc.map[k] && doc.map[k].type === 'map' && Object.keys(doc.map[k].map).length > 0);
      if (hasData && !isSopsEncryptedSecret(doc)) {
        const line = (doc.map.stringData && doc.map.stringData.keyLine) || (doc.map.data && doc.map.data.keyLine) || doc.line;
        addFinding(findings, 'kubernetes:plaintext-secret-committed', 'BLOCKING', relPath, line, 'Kubernetes Secret commits plaintext data/stringData to repository', 'Use SealedSecret, ExternalSecret, or SOPS-encrypted secrets instead of plaintext Secret manifests.');
      }
    } else if (kind === 'SecretStore' || kind === 'ClusterSecretStore') {
      manifests += 1;
      const staticRefs = [];
      collectStaticRefs(doc.map.spec && doc.map.spec.type === 'map' ? doc.map.spec.map.provider : null, staticRefs);
      if (staticRefs.length > 0) {
        addFinding(findings, 'kubernetes:secretstore-static-credentials', 'BLOCKING', relPath, staticRefs[0].line, `${kind} references static secret credentials (${staticRefs.map((r) => r.key).join(', ')})`, 'Migrate SecretStore authentication to workload identity (serviceAccountRef, jwt, or workloadIdentity).');
      }
    }
  }
  return manifests;
}

function formatMarkdown(report) {
  const s = report.summary;
  const lines = [
    '# Sovereign KMS, Vault, SOPS & Kubernetes Secret-Encryption Audit', '', `- **Status:** ${report.status}`,
    `- **Files Audited:** ${s.filesAudited} (Vault: ${s.vaultPolicies}, KMS: ${s.kmsPolicies}, SOPS: ${s.sopsConfigs}, K8s Secrets: ${s.k8sSecretManifests})`,
    `- **Findings:** ${s.blocking} blocking, ${s.advisory} advisory (Not Checked: ${report.notChecked.length})`, `- **Digest (SHA-256):** \`${report.digestSha256}\``,
  ];
  if (report.findings.length > 0) lines.push('', '## Findings', '', ...report.findings.map((f) => `- **[${f.verdict}]** \`${f.file}:${f.line}\` — \`${f.rule}\`: ${f.message}`));
  if (report.notChecked.length > 0) lines.push('', '## Not Checked', '', ...report.notChecked.map((n) => `- \`${n.file}\`: ${n.reason}`));
  return `${lines.join('\n')}\n`;
}

const formatSarif = (report) => buildSovereignSarif({ verdict: report.status, findings: report.findings, notChecked: report.notChecked });

function signDsse(report, privateKeyPem, opts = {}) {
  if (!report || typeof report !== 'object' || !privateKeyPem) throw new TypeError('report and Ed25519 private key PEM are required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: String(opts.subjectName || path.basename(report.target || 'kms-vault-audit') || 'kms-vault-audit'), digest: { sha256: report.digestSha256 } }],
    predicateType: PREDICATE_TYPE,
    predicate: { issuedAt: opts.issuedAt || null, status: report.status, digestSha256: report.digestSha256, summary: report.summary, findings: report.findings, notChecked: report.notChecked },
  };
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyDsse(envelope, publicKeyPem) {
  const fail = (reason, status = 'invalid') => ({ verified: false, ok: false, status, reason });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return fail('Trusted Ed25519 public key PEM is required', 'not-checked');
  const payloadBuf = envelope.payloadType === DSSE_PAYLOAD_TYPE ? decodeStrictBase64(envelope.payload) : null;
  if (!payloadBuf || !Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('Invalid DSSE payloadType, payload, or signatures');
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const matching = envelope.signatures.filter((s) => s && typeof s === 'object' && safeHexEqual(s.keyid, expectedKeyId));
  const pae = dssePae(envelope.payloadType, payloadBuf);
  if (matching.length === 0 || !matching.some((e) => { const b = decodeStrictBase64(e.sig); return b && b.length === 64 && crypto.verify(null, pae, pubKey, b); })) return fail('DSSE Ed25519 signature verification failed');
  let stmt;
  try { stmt = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid DSSE JSON payload: ${err.message}`); }
  const sub = stmt && Array.isArray(stmt.subject) ? stmt.subject[0] : null;
  const pred = stmt && stmt.predicate;
  if (!stmt || stmt._type !== IN_TOTO_STATEMENT_TYPE || stmt.predicateType !== PREDICATE_TYPE || !sub || !sub.digest || !pred || !VALID_STATUSES.has(pred.status) || !safeHexEqual(sub.digest.sha256, pred.digestSha256)) return fail('Invalid in-toto statement metadata or digest mismatch');
  if (pred.status === 'PASSED' && (!pred.summary || pred.summary.filesAudited === 0 || pred.summary.blocking > 0)) return fail('Honesty violation in PASSED attestation');
  return { verified: true, ok: true, status: 'verified', keyId: expectedKeyId, verdict: pred.status, statement: stmt };
}

function auditSingleFile(absPath, relPath, canonicalRoot, maxBytes, state) {
  const base = path.basename(relPath).toLowerCase(), ext = path.extname(base);
  const isSops = base === '.sops.yaml' || base === '.sops.yml';
  const isYaml = !isSops && (ext === '.yaml' || ext === '.yml');
  const isHcl = ext === '.hcl', isJson = ext === '.json' && (base.includes('vault') || base.includes('kms'));
  if (!isSops && !isYaml && !isHcl && !isJson) return;
  const read = readRegularFileNoFollow(absPath, canonicalRoot, maxBytes);
  if (!read.ok) { state.notChecked.push({ file: relPath, reason: read.reason }); return; }
  let audited = false;
  if (isHcl && auditVaultHcl(relPath, read.content, state.findings)) { state.summary.vaultPolicies += 1; audited = true; }
  else if (isJson) {
    let parsed;
    try { parsed = JSON.parse(read.content); } catch (err) { state.notChecked.push({ file: relPath, reason: `invalid-json: ${err.message}` }); return; }
    if (base.includes('vault') && parsed && typeof parsed === 'object' && parsed.path && typeof parsed.path === 'object') {
      const entries = Object.entries(parsed.path).filter(([, v]) => v && Array.isArray(v.capabilities)).map(([p, v]) => ({ pattern: p, caps: v.capabilities, line: 1 }));
      if (entries.length > 0) { auditVaultPolicyRules(relPath, entries, state.findings); state.summary.vaultPolicies += 1; audited = true; }
    }
    if (base.includes('kms') && auditKmsJson(relPath, parsed, state.findings)) { state.summary.kmsPolicies += 1; audited = true; }
  } else if (isSops) { auditSopsYaml(relPath, read.content, state.findings); state.summary.sopsConfigs += 1; audited = true; }
  else if (isYaml) { const n = auditK8sYaml(relPath, read.content, state.findings); if (n > 0) { state.summary.k8sSecretManifests += n; audited = true; } }
  if (audited) { state.summary.filesAudited += 1; state.fileDigests.push({ file: relPath, sha256: sha256Hex(read.content) }); }
}

function walkAndAudit(canonicalRoot, maxFileBytes, state) {
  const visited = new Set([canonicalRoot]), queue = [{ dir: canonicalRoot, ancestors: [], depth: 0 }];
  let seenFiles = 0;
  while (queue.length > 0) {
    const { dir, ancestors, depth } = queue.shift();
    if (depth > MAX_DEPTH) { state.notChecked.push({ file: ancestors.join('/') || '.', reason: 'max-depth' }); continue; }
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) { state.notChecked.push({ file: ancestors.join('/') || '.', reason: (err && err.code) || 'readdir-error' }); continue; }
    entries.sort((a, b) => cmpAsc(a.name, b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name), rel = ancestors.length > 0 ? `${ancestors.join('/')}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) { state.notChecked.push({ file: rel, reason: 'symlink-refused' }); continue; }
      if (entry.isDirectory()) {
        if (isExcludedDirAt(ancestors, entry.name)) continue;
        const realSub = fs.realpathSync(full);
        if (!isInsideRoot(canonicalRoot, realSub)) { state.notChecked.push({ file: rel, reason: 'realpath-escape' }); continue; }
        if (!visited.has(realSub)) { visited.add(realSub); queue.push({ dir: realSub, ancestors: [...ancestors, entry.name], depth: depth + 1 }); }
      } else if (entry.isFile()) {
        if (++seenFiles > MAX_FILES) { state.notChecked.push({ file: rel, reason: `exceeds-max-files-${MAX_FILES}` }); continue; }
        auditSingleFile(full, rel, canonicalRoot, maxFileBytes, state);
      }
    }
  }
}

function auditKmsVaultPolicy(targetPath, opts = {}) {
  const maxFileBytes = Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0 ? opts.maxFileBytes : MAX_FILE_BYTES;
  const state = { summary: { filesAudited: 0, vaultPolicies: 0, kmsPolicies: 0, sopsConfigs: 0, k8sSecretManifests: 0, blocking: 0, advisory: 0 }, findings: [], notChecked: [], fileDigests: [] };
  let canonicalRoot = null, stat = null;
  try {
    const resolved = path.resolve(String(targetPath || ''));
    if (fs.lstatSync(resolved).isSymbolicLink()) state.notChecked.push({ file: String(targetPath), reason: 'symlink-refused' });
    else { canonicalRoot = fs.realpathSync(resolved); stat = fs.statSync(canonicalRoot); }
  } catch (err) { state.notChecked.push({ file: String(targetPath || ''), reason: (err && err.code) || 'target-unreadable' }); }
  if (stat && stat.isFile()) auditSingleFile(canonicalRoot, path.basename(canonicalRoot), null, maxFileBytes, state);
  else if (stat && stat.isDirectory()) walkAndAudit(canonicalRoot, maxFileBytes, state);
  state.findings.sort((a, b) => (a.verdict === b.verdict ? 0 : a.verdict === 'BLOCKED' ? -1 : 1) || cmpAsc(a.file, b.file) || (a.line - b.line) || cmpAsc(a.rule, b.rule));
  state.notChecked.sort((a, b) => cmpAsc(a.file, b.file) || cmpAsc(a.reason, b.reason));
  state.fileDigests.sort((a, b) => cmpAsc(a.file, b.file));
  state.summary.blocking = state.findings.filter((f) => f.verdict === 'BLOCKED').length;
  state.summary.advisory = state.findings.filter((f) => f.verdict === 'ADVISORY').length;
  const status = state.summary.filesAudited === 0 ? 'NOT CHECKED' : (state.summary.blocking > 0 ? 'BLOCKED' : (state.summary.advisory > 0 ? 'ADVISORY' : 'PASSED'));
  const digestSha256 = sha256Hex(canonicalJson({ status, summary: state.summary, fileDigests: state.fileDigests, findings: state.findings }));
  const report = { predicateType: PREDICATE_TYPE, status, verdict: status, target: canonicalRoot || String(targetPath || ''), digestSha256, summary: state.summary, findings: state.findings, notChecked: state.notChecked };
  if (opts.privateKeyPem) report.dsse = signDsse(report, opts.privateKeyPem, opts);
  return report;
}

module.exports = { PREDICATE_TYPE, auditKmsVaultPolicy, formatMarkdown, formatSarif, signDsse, verifyDsse, readRegularFileNoFollow };
