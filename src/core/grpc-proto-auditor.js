'use strict';
/**
 * Sovereign Offline gRPC / Protobuf (.proto) & RPC Service Security Posture Auditor.
 * Zero-egress, O_NOFOLLOW bounded reads, four-state honesty, SARIF 2.1.0, Ed25519 DSSE v1.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseYamlDocuments } = require('./k8s-yaml-parse');
const { isExcludedDirAt } = require('./walk-excludes');
const { stripStringsAndComments } = require('./source-strip');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');

const PREDICATE_TYPE = 'https://gatetest.io/attestations/grpc-proto-posture/v1';
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const MAX_MESSAGE_BYTES = 67108864; // 64 MiB
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY || 0;
const VALID_STATUSES = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SENSITIVE_RPC_RE = /^(?:Admin|Delete|Reset|Grant|Rotate|Export|SetRole|Impersonate)/i;
const AUTH_OPT_RE = /\boption\s*\(\s*(?:[\w.]*\.)?(?:auth|requires_role|required_role|permission|security|rbac|acl)\b/i;
const STREAM_LIMIT_OPT_RE = /\boption\s*\(\s*(?:[\w.]*\.)?(?:max_message_bytes|rate_limit|max_receive_message_length)\b/i;
const SENSITIVE_FIELD_RE = /(?:^|_)(?:password|secret|private_key|ssn|credit_card|api_key|access_token|refresh_token)(?:$|_)/;
const REDACT_OPT_RE = /(?:\[|\(|[,\s])(?:[\w.]*\.)?(?:debug_redact|redact)\)?\s*=\s*true\b/i;
const INSECURE_KEYS = new Set(['insecure', 'useplaintext', 'use_plaintext', 'plaintext', 'allowinsecure']);
const CRED_KEYS = new Set(['credentials', 'transport_credentials', 'transportcredentials']);
const SIZE_KEYS = new Set(['maxreceivemessagelength', 'max_receive_message_length', 'grpc.max_receive_message_length', 'maxmessagesize', 'max_message_size']);
const REFLECTION_KEYS = new Set(['reflection', 'serverreflection', 'server_reflection']);
const RULE_META = Object.freeze({
  'auth-bypass:grpc-unauthenticated-admin-rpc': { severity: 'error', blocking: true, cwe: 'CWE-306', help: 'Annotate sensitive RPCs with an auth/role option (e.g. option (requires_role) = "admin").' },
  'security:grpc-sensitive-field-unredacted': { severity: 'error', blocking: true, cwe: 'CWE-200', help: 'Mark sensitive Protobuf fields with [debug_redact = true] to prevent log leakage.' },
  'tls-security:grpc-plaintext-or-reflection': { severity: 'error', blocking: true, cwe: 'CWE-319', help: 'Require TLS credentials and disable gRPC server reflection in production.' },
  'data-integrity:grpc-unbounded-message-size': { severity: 'warning', blocking: false, cwe: 'CWE-770', help: 'Bound receive message lengths (<= 64 MiB) and streaming RPCs with max_message_bytes or rate_limit.' },
});

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const isContained = (root, target) => target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
const isProdOrUnset = (envVal) => !envVal || /^prod(?:uction)?$/i.test(String(envVal).trim());
const safeStrEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const lineAt = (text, idx) => text.slice(0, idx).split('\n').length;
const toSnake = (name) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
const classifyFileName = (name) => (/\.proto$/i.test(name) ? 'proto' : (/grpc/i.test(name) && /\.(?:json|ya?ml)$/i.test(name) ? 'config' : null));
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
};

function openNoFollow(targetPath, isDir, maxBytes = MAX_FILE_BYTES) {
  let fd;
  try { fd = fs.openSync(targetPath, fs.constants.O_RDONLY | O_NOFOLLOW | (isDir ? O_DIRECTORY : 0)); } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { ok: false, code: 'ELOOP', reason: `${isDir ? 'symlinked directory' : 'symlink'} refused by O_NOFOLLOW` };
    return { ok: false, code: (err && err.code) || 'ERR_OPEN', reason: `open failed: ${(err && (err.code || err.message)) || 'unknown'}` };
  }
  try {
    const st = fs.fstatSync(fd);
    if (isDir) return st.isDirectory() ? { ok: true, realPath: fs.realpathSync(targetPath) } : { ok: false, code: 'ENOTDIR', reason: 'target is not a directory' };
    if (!st.isFile()) return { ok: false, code: 'EINVAL', reason: 'not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'EFBIG', reason: `file exceeds size ceiling (${st.size} > ${maxBytes} bytes)` };
    return { ok: true, buf: fs.readFileSync(fd), size: st.size };
  } finally { fs.closeSync(fd); }
}
const readRegularFileNoFollow = (filePath, maxBytes = MAX_FILE_BYTES) => openNoFollow(filePath, false, maxBytes);
const addFinding = (findings, rule, file, line, symbol, message) => {
  const m = RULE_META[rule];
  findings.push({ rule, severity: m.severity, blocking: m.blocking, cwe: m.cwe, file, line: line || 1, symbol: symbol || null, message, remediation: m.help });
};

function findMatchingBrace(str, openIdx, limit) {
  let depth = 0;
  for (let i = openIdx; i < limit; i += 1) {
    if (str[i] === '{') depth += 1;
    else if (str[i] === '}' && --depth === 0) return i;
  }
  return -1;
}

function auditProtoService(masked, start, end, relFile, findings, stats) {
  for (let i = start; i < end;) {
    const m = /\brpc\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*returns\s*\(([^)]*)\)\s*([;{])/.exec(masked.slice(i, end));
    if (!m) break;
    stats.rpcsAudited += 1;
    const absPos = i + m.index;
    const rpcLine = lineAt(masked, absPos);
    const delimIdx = absPos + m[0].length - 1;
    let optBody = '';
    if (m[4] === '{') {
      const closeIdx = findMatchingBrace(masked, delimIdx, end);
      if (closeIdx === -1) break;
      optBody = masked.slice(delimIdx + 1, closeIdx);
      i = closeIdx + 1;
    } else { i = delimIdx + 1; }
    if (SENSITIVE_RPC_RE.test(m[1]) && !AUTH_OPT_RE.test(optBody)) addFinding(findings, 'auth-bypass:grpc-unauthenticated-admin-rpc', relFile, rpcLine, m[1], `Sensitive RPC "${m[1]}" lacks an auth/role option annotation in its option block`);
    if ((/\bstream\b/.test(m[2]) || /\bstream\b/.test(m[3])) && !STREAM_LIMIT_OPT_RE.test(optBody)) addFinding(findings, 'data-integrity:grpc-unbounded-message-size', relFile, rpcLine, m[1], `Streaming RPC "${m[1]}" lacks a max_message_bytes or rate_limit option`);
  }
}

function auditProtoMessage(masked, start, end, relFile, findings) {
  for (let i = start; i < end;) {
    while (i < end && /[\s;]/.test(masked[i])) i += 1;
    if (i >= end) break;
    const nested = /^(message|oneof|enum)\s+[A-Za-z_]\w*\s*\{/.exec(masked.slice(i, end));
    if (nested) {
      const openIdx = i + nested[0].length - 1;
      const closeIdx = findMatchingBrace(masked, openIdx, end);
      if (closeIdx === -1) break;
      if (nested[1] !== 'enum') auditProtoMessage(masked, openIdx + 1, closeIdx, relFile, findings);
      i = closeIdx + 1;
      continue;
    }
    let j = i;
    while (j < end && masked[j] !== ';') j = masked[j] === '{' ? ((c) => (c === -1 ? end : c + 1))(findMatchingBrace(masked, j, end)) : j + 1;
    const stmt = masked.slice(i, j).trim();
    const stmtLine = lineAt(masked, i);
    i = j + 1;
    if (!stmt || /^(?:option|reserved|extensions|extend)\b/.test(stmt)) continue;
    const fm = /^(?:(?:optional|repeated|required)\s+)?(?:map\s*<[^>]+>|[.\w]+)\s+([A-Za-z_]\w*)\s*=\s*\d+\s*(\[[\s\S]*\])?$/.exec(stmt);
    if (fm && SENSITIVE_FIELD_RE.test(toSnake(fm[1])) && (!fm[2] || !REDACT_OPT_RE.test(fm[2]))) addFinding(findings, 'security:grpc-sensitive-field-unredacted', relFile, stmtLine, fm[1], `Sensitive message field "${fm[1]}" is not marked with debug_redact = true`);
  }
}

function auditProtoSource(relFile, text, findings, stats) {
  const masked = stripStringsAndComments(text);
  for (let i = 0; i < masked.length;) {
    const m = /\b(service|message|enum)\s+([A-Za-z_]\w*)\s*\{/.exec(masked.slice(i));
    if (!m) break;
    const openIdx = i + m.index + m[0].length - 1;
    const closeIdx = findMatchingBrace(masked, openIdx, masked.length);
    if (closeIdx === -1) break;
    if (m[1] === 'service') auditProtoService(masked, openIdx + 1, closeIdx, relFile, findings, stats);
    else if (m[1] === 'message') auditProtoMessage(masked, openIdx + 1, closeIdx, relFile, findings);
    i = closeIdx + 1;
  }
}

function jsonToNode(val, lines, keyHint) {
  const findLine = (k) => { const idx = k ? lines.findIndex((l) => l.includes(JSON.stringify(k))) : -1; return idx >= 0 ? idx + 1 : 1; };
  if (Array.isArray(val)) return { type: 'seq', line: findLine(keyHint), items: val.map((v) => jsonToNode(v, lines, null)) };
  if (val && typeof val === 'object') {
    const map = Object.create(null);
    for (const [k, v] of Object.entries(val)) { const child = jsonToNode(v, lines, k); child.keyLine = findLine(k); map[k] = child; }
    return { type: 'map', line: findLine(keyHint), map };
  }
  return { type: 'scalar', line: findLine(keyHint), value: val };
}

function auditConfigNode(node, relFile, parentEnv, findings) {
  if (!node) return;
  if (node.type === 'seq') { for (const item of node.items || []) auditConfigNode(item, relFile, parentEnv, findings); return; }
  if (node.type !== 'map' || !node.map) return;
  const envNode = node.map.env || node.map.environment;
  const curEnv = envNode && envNode.type === 'scalar' && typeof envNode.value === 'string' ? envNode.value : parentEnv;
  for (const [key, child] of Object.entries(node.map)) {
    const k = key.toLowerCase();
    const line = child.keyLine || child.line || 1;
    const val = child.type === 'scalar' ? child.value : undefined;
    if (INSECURE_KEYS.has(k) && val === true) addFinding(findings, 'tls-security:grpc-plaintext-or-reflection', relFile, line, key, `gRPC config sets "${key}: true" (plaintext transport)`);
    else if (CRED_KEYS.has(k) && typeof val === 'string' && /^(?:insecure|plaintext|none)$/i.test(val.trim())) addFinding(findings, 'tls-security:grpc-plaintext-or-reflection', relFile, line, key, `gRPC config uses insecure credentials "${val}"`);
    else if ((k === 'tls' || k === 'ssl') && (val === false || (child.type === 'map' && child.map.enabled && child.map.enabled.value === false))) addFinding(findings, 'tls-security:grpc-plaintext-or-reflection', relFile, line, key, `gRPC config disables TLS ("${key}" is false)`);
    else if (REFLECTION_KEYS.has(k) && isProdOrUnset(curEnv) && (val === true || (child.type === 'map' && child.map.enabled && child.map.enabled.value === true))) addFinding(findings, 'tls-security:grpc-plaintext-or-reflection', relFile, line, key, `gRPC server reflection is enabled with environment "${curEnv || 'unset'}"`);
    else if (SIZE_KEYS.has(k) && typeof val === 'number' && Number.isFinite(val) && (val <= 0 || val > MAX_MESSAGE_BYTES)) addFinding(findings, 'data-integrity:grpc-unbounded-message-size', relFile, line, key, `gRPC "${key}" is ${val <= 0 ? `unbounded (${val})` : `${val} bytes (> 64 MiB)`}`);
    if (child.type === 'map' || child.type === 'seq') auditConfigNode(child, relFile, curEnv, findings);
  }
}

function collectFiles(resolved, state) {
  let lstat;
  try { lstat = fs.lstatSync(resolved); } catch (err) { state.notChecked.push({ file: '.', reason: `stat failed: ${(err && (err.code || err.message)) || 'unknown'}` }); return; }
  if (lstat.isSymbolicLink()) { state.notChecked.push({ file: path.basename(resolved), reason: 'symlink refused by O_NOFOLLOW' }); return; }
  if (lstat.isFile()) {
    const kind = classifyFileName(path.basename(resolved));
    if (kind) state.targets.push({ abs: resolved, rel: path.basename(resolved), kind, realRoot: path.dirname(fs.realpathSync(resolved)) });
    return;
  }
  const rootOpen = openNoFollow(resolved, true);
  if (!rootOpen.ok) { state.notChecked.push({ file: '.', reason: rootOpen.reason }); return; }
  const visit = (absDir, ancestors) => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)))) {
      const rel = [...ancestors, entry.name].join('/');
      const abs = path.join(absDir, entry.name);
      if (entry.isSymbolicLink()) { if (classifyFileName(entry.name)) state.notChecked.push({ file: rel, reason: 'symlink refused by O_NOFOLLOW' }); continue; }
      if (entry.isDirectory()) {
        if (isExcludedDirAt(ancestors, entry.name)) continue;
        const sub = openNoFollow(abs, true);
        if (!sub.ok || !isContained(rootOpen.realPath, sub.realPath)) { state.notChecked.push({ file: rel, reason: sub.ok ? 'directory escapes root containment' : sub.reason }); continue; }
        visit(sub.realPath, [...ancestors, entry.name]);
        continue;
      }
      const kind = entry.isFile() ? classifyFileName(entry.name) : null;
      if (kind) state.targets.push({ abs, rel, kind, realRoot: rootOpen.realPath });
    }
  };
  visit(rootOpen.realPath, []);
}

const computeDigest = (p) => sha256(canonicalJson({ status: p.status, summary: p.summary, findings: p.findings, notChecked: p.notChecked }));

function auditGrpcTarget(targetPath, opts = {}) {
  const findings = []; const notChecked = [];
  const stats = { filesAudited: 0, protoFiles: 0, configFiles: 0, rpcsAudited: 0 };
  const resolved = typeof targetPath === 'string' && targetPath.trim() ? path.resolve(targetPath.trim()) : '';
  const state = { targets: [], notChecked };
  if (!resolved) notChecked.push({ file: '.', reason: 'target path is required' }); else collectFiles(resolved, state);
  for (const t of state.targets) {
    const res = readRegularFileNoFollow(t.abs, MAX_FILE_BYTES);
    if (!res.ok || !isContained(t.realRoot, fs.realpathSync(t.abs))) { notChecked.push({ file: t.rel, reason: res.ok ? 'file escapes root containment' : res.reason }); continue; }
    const text = res.buf.toString('utf8');
    if (t.kind === 'proto') { stats.filesAudited += 1; stats.protoFiles += 1; auditProtoSource(t.rel, text, findings, stats); }
    else if (t.rel.toLowerCase().endsWith('.json')) {
      let parsed;
      try { parsed = JSON.parse(text); } catch (err) { notChecked.push({ file: t.rel, reason: `invalid JSON: ${err.message}` }); continue; }
      stats.filesAudited += 1; stats.configFiles += 1;
      auditConfigNode(jsonToNode(parsed, text.split(/\r?\n/), null), t.rel, null, findings);
    } else {
      stats.filesAudited += 1; stats.configFiles += 1;
      for (const doc of parseYamlDocuments(text)) auditConfigNode(doc, t.rel, null, findings);
    }
  }
  findings.sort((a, b) => `${a.file}|${a.line}|${a.rule}|${a.symbol || ''}`.localeCompare(`${b.file}|${b.line}|${b.rule}|${b.symbol || ''}`));
  notChecked.sort((a, b) => `${a.file}|${a.reason}`.localeCompare(`${b.file}|${b.reason}`));
  const blocking = findings.filter((f) => f.blocking).length;
  const advisory = findings.length - blocking;
  const status = stats.filesAudited === 0 ? 'NOT CHECKED' : (blocking > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED'));
  const summary = { ...stats, blocking, advisory };
  const report = { schemaVersion: 1, predicateType: PREDICATE_TYPE, target: resolved || null, status, summary, findings, notChecked, digestSha256: computeDigest({ status, summary, findings, notChecked }) };
  if (opts.privateKeyPem) report.dsse = signDsse(report, opts.privateKeyPem);
  return report;
}

function formatMarkdown(report) {
  const s = report.summary;
  const lines = [
    '# GateTest gRPC & Protobuf Security Posture Audit',
    `- **Status:** \`${report.status}\` | **Files:** ${s.filesAudited} (.proto: ${s.protoFiles}, config: ${s.configFiles}) | **RPCs:** ${s.rpcsAudited} | **Blocking:** ${s.blocking} | **Advisory:** ${s.advisory}`,
    `- **Digest (SHA-256):** \`${report.digestSha256}\``,
    ...(report.findings.length ? ['', '## Findings', ...report.findings.map((f) => `- [${f.blocking ? 'BLOCKED' : 'ADVISORY'}] \`${f.rule}\` (${f.cwe}) \`${f.file}:${f.line}\` — ${f.message}`)] : []),
    ...(report.notChecked.length ? ['', '## Not Checked', ...report.notChecked.map((n) => `- \`${n.file}\`: ${n.reason}`)] : []),
  ];
  return `${lines.join('\n')}\n`;
}

function formatSarif(report) {
  const rules = Object.entries(RULE_META).map(([id, m]) => ({ id, shortDescription: { text: id }, help: { text: m.help }, defaultConfiguration: { level: m.severity } }));
  const results = report.findings.map((f) => ({ ruleId: f.rule, level: f.severity, message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line } } }] }));
  return { $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0', runs: [{ tool: { driver: { name: 'GateTest gRPC & Protobuf Auditor', rules } }, results }] };
}

function signDsse(report, privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 key, got ${privKey.asymmetricKeyType}`);
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: report.target ? path.basename(report.target) : 'grpc-audit', digest: { sha256: report.digestSha256 } }],
    predicateType: PREDICATE_TYPE,
    predicate: { status: report.status, summary: report.summary, findings: report.findings, notChecked: report.notChecked, digestSha256: report.digestSha256 },
  };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyIdForPublicKey(crypto.createPublicKey(privKey)), sig }] };
}

function verifyDsse(envelope, publicKeyPem) {
  const fail = (reason) => ({ ok: false, verified: false, reason });
  if (!envelope || typeof envelope !== 'object' || envelope.payloadType !== DSSE_PAYLOAD_TYPE || !Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('Invalid DSSE envelope');
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('Invalid DSSE base64 payload');
  let pubKey; let keyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got ${pubKey.asymmetricKeyType}`);
    keyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  if (!envelope.signatures.some((s) => s && safeStrEqual(s.keyid, keyId) && (() => { const b = decodeStrictBase64(s.sig); return Boolean(b && b.length === 64 && crypto.verify(null, pae, pubKey, b)); })())) {
    return fail('Ed25519 signature verification failed');
  }
  let st;
  try { st = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid JSON payload: ${err.message}`); }
  const p = st && st.predicate;
  if (!st || st._type !== IN_TOTO_STATEMENT_TYPE || st.predicateType !== PREDICATE_TYPE || !p || !VALID_STATUSES.has(p.status)) return fail('Invalid in-toto statement');
  const digest = computeDigest(p);
  const subjDigest = Array.isArray(st.subject) && st.subject[0] && st.subject[0].digest && st.subject[0].digest.sha256;
  if (!safeStrEqual(digest, p.digestSha256) || !safeStrEqual(digest, subjDigest)) return fail('Attestation digest mismatch');
  return { ok: true, verified: true, keyId, status: p.status, digestSha256: digest, statement: st };
}

module.exports = { PREDICATE_TYPE, MAX_MESSAGE_BYTES, MAX_KEY_BYTES, auditGrpcTarget, formatMarkdown, formatSarif, signDsse, verifyDsse, readRegularFileNoFollow };
