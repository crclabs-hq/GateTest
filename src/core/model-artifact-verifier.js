'use strict';
/**
 * Offline Zero-Egress AI/ML Model Artifact Supply-Chain & Binary Integrity Verifier.
 * Audits Pickle (raw & ZIP-wrapped PyTorch), Safetensors, and GGUF with atomic O_NOFOLLOW I/O,
 * four-state honesty, SARIF 2.1.0, Markdown, and Ed25519 DSSE v1 / in-toto v1 attestations.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');

const MODEL_VERIFY_PREDICATE_TYPE = 'https://gatetest.io/schemas/model-artifact-verification/v1';
const PICKLE_EXTS = new Set(['.pkl', '.pickle', '.pt', '.pth', '.ckpt', '.bin']);
const SUPPORTED_EXTS = new Set([...PICKLE_EXTS, '.safetensors', '.gguf']);
const DANGEROUS_MODS = new Set(['os', 'posix', 'nt', 'subprocess', 'builtins', '__builtin__', 'importlib', 'socket', 'webbrowser', 'ctypes', 'marshal', 'shutil', 'http', 'urllib']);
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SKIP_BYTES = { 0x80: 1, 0x4b: 1, 0x82: 1, 0x4d: 2, 0x83: 2, 0x4a: 4, 0x84: 4, 0x47: 8, 0x95: 8 };
const LEN_OPS = { 0x8c: [1, 'utf8'], 0x55: [1, 'latin1'], 0x43: [1, null], 0x8a: [1, null], 0x58: [4, 'utf8'], 0x54: [4, 'latin1'], 0x42: [4, null], 0x8b: [4, null], 0x8d: [8, 'utf8'], 0x8e: [8, null], 0x96: [8, null] };
const LINE_OPS = new Set([0x49, 0x4c, 0x46, 0x50, 0x53, 0x56, 0x67, 0x70]);
const RULE_META = Object.freeze({
  'ai:unsafe-pickle-opcode': { cwe: 'CWE-502', text: 'Dangerous Python Pickle deserialization opcode executes arbitrary code.' },
  'ai:pickle-format-advisory': { cwe: 'CWE-502', text: 'Pickle-based model weights should migrate to zero-code-execution Safetensors.' },
  'ai:malformed-safetensors-header': { cwe: 'CWE-20', text: 'Safetensors binary header is malformed, oversized, truncated, or has overlapping tensor offsets.' },
  'ai:invalid-gguf-header': { cwe: 'CWE-20', text: 'GGUF binary header has invalid magic bytes, unsupported version, or truncated header.' },
  'ai:manifest-digest-or-sig-mismatch': { cwe: 'CWE-354', text: 'Model manifest signature verification failed or artifact SHA-256 digest mismatches.' },
});
const sha256Buf = (x) => crypto.createHash('sha256').update(x).digest('hex');
const toPosix = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
const addFinding = (out, ruleId, severity, file, message) => out.push({ ruleId, severity, cwe: RULE_META[ruleId].cwe, file, message });
const errReason = (err) => (err && err.code === 'ELOOP' ? 'symlink-refused' : (err && err.code === 'ENOENT' ? 'missing' : `read-error:${(err && err.code) || 'unknown'}`));
const isDangerousMod = (m) => typeof m === 'string' && DANGEROUS_MODS.has(m.split('.')[0].trim());
const readLine = (buf, pos) => { const nl = buf.indexOf(0x0a, pos); return nl === -1 ? null : { text: buf.subarray(pos, nl).toString('utf8').replace(/\r$/, ''), next: nl + 1 }; };

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function safeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8'); const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function atomicWriteFile(outPath, content) {
  const resolved = path.resolve(outPath); const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.gt-model-tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
    const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    for (let off = 0; off < data.length;) off += fs.writeSync(fd, data, off, data.length - off);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* error-ok: temp file may not exist */ }
    throw err;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  fs.renameSync(tmp, resolved);
}

function readSmallNoFollow(filePath, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(path.resolve(filePath), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (st.size > maxBytes) return { ok: false, reason: 'file-too-large' };
    return { ok: true, buf: fs.readFileSync(fd), bytes: st.size };
  } catch (err) { return { ok: false, reason: errReason(err) }; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function hashFd(fd) {
  const hash = crypto.createHash('sha256'); const chunk = Buffer.allocUnsafe(65536);
  for (let pos = 0; ;) { const n = fs.readSync(fd, chunk, 0, chunk.length, pos); if (n <= 0) return hash.digest('hex'); hash.update(chunk.subarray(0, n)); pos += n; }
}

function readRangeFd(fd, offset, length) {
  const out = Buffer.allocUnsafe(length);
  for (let done = 0; done < length;) { const n = fs.readSync(fd, out, done, length - done, offset + done); if (n <= 0) return out.subarray(0, done); done += n; }
  return out;
}

function scanPickleStream(buf, entry) {
  const hits = []; const stack = []; const memo = new Map(); let memoId = 0;
  for (let pos = 0; pos < buf.length;) {
    const op = buf[pos++];
    if (op === 0x2e) break;
    if (op === 0x63 || op === 0x69) {
      const m = readLine(buf, pos); const n = m ? readLine(buf, m.next) : null;
      if (!n) break;
      pos = n.next;
      if (isDangerousMod(m.text)) hits.push({ op: op === 0x63 ? 'GLOBAL' : 'INST', module: m.text, name: n.text, entry });
      stack.push(null);
    } else if (op === 0x93) {
      const name = stack.pop(); const mod = stack.pop();
      if (isDangerousMod(mod)) hits.push({ op: 'STACK_GLOBAL', module: mod, name: String(name || ''), entry });
      stack.push(null);
    } else if (LEN_OPS[op]) {
      const [w, enc] = LEN_OPS[op];
      if (pos + w > buf.length) break;
      const big = w === 1 ? BigInt(buf[pos]) : (w === 4 ? BigInt(buf.readUInt32LE(pos)) : buf.readBigUInt64LE(pos));
      pos += w;
      if (big > BigInt(buf.length - pos)) break;
      const len = Number(big);
      stack.push(enc ? buf.subarray(pos, pos + len).toString(enc) : null);
      pos += len;
    } else if (LINE_OPS.has(op)) {
      const ln = readLine(buf, pos); if (!ln) break; pos = ln.next;
      if (op === 0x70) memo.set(Number(ln.text), stack[stack.length - 1] ?? null);
      else if (op === 0x67) stack.push(memo.get(Number(ln.text)) ?? null);
      else stack.push(op === 0x53 ? ln.text.replace(/^['"]|['"]$/g, '') : (op === 0x56 ? ln.text : null));
    } else if (op === 0x94) { memo.set(memoId++, stack[stack.length - 1] ?? null); }
    else if (op === 0x71 || op === 0x68) { if (pos >= buf.length) break; const k = buf[pos++]; if (op === 0x71) memo.set(k, stack[stack.length - 1] ?? null); else stack.push(memo.get(k) ?? null); }
    else if (op === 0x72 || op === 0x6a) { if (pos + 4 > buf.length) break; const k = buf.readUInt32LE(pos); pos += 4; if (op === 0x72) memo.set(k, stack[stack.length - 1] ?? null); else stack.push(memo.get(k) ?? null); }
    else if (SKIP_BYTES[op]) { pos += SKIP_BYTES[op]; }
    else if (op === 0x32) { stack.push(stack[stack.length - 1] ?? null); }
    else if (op === 0x30) { stack.pop(); }
  }
  return hits;
}

function scanPickleArtifact(buf) {
  if (buf.length < 30 || buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) return scanPickleStream(buf, null);
  const hits = [];
  for (let pos = 0; pos + 30 <= buf.length && buf[pos] === 0x50 && buf[pos + 1] === 0x4b && buf[pos + 2] === 0x03 && buf[pos + 3] === 0x04;) {
    const method = buf.readUInt16LE(pos + 8); const compSize = buf.readUInt32LE(pos + 18); const nameLen = buf.readUInt16LE(pos + 26);
    const dataStart = pos + 30 + nameLen + buf.readUInt16LE(pos + 28);
    if (dataStart > buf.length) break;
    const entryName = buf.subarray(pos + 30, pos + 30 + nameLen).toString('utf8');
    const dataEnd = compSize > 0 && dataStart + compSize <= buf.length ? dataStart + compSize : buf.length;
    if (/\.pickle$|\.pkl$/i.test(entryName)) {
      let payload = buf.subarray(dataStart, dataEnd);
      if (method === 8) { try { payload = zlib.inflateRawSync(payload); } catch { payload = Buffer.alloc(0); /* error-ok: corrupt deflate */ } }
      if (payload.length > 0) hits.push(...scanPickleStream(payload, entryName));
    }
    if (compSize === 0) { const next = buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]), dataStart); if (next === -1) break; pos = next; } else { pos = dataEnd; }
  }
  return hits;
}

function inspectSafetensorsFd(fd, fileSize, maxHeaderBytes) {
  if (fileSize < 8) return `file truncated (${fileSize} bytes; minimum 8-byte header length)`;
  const hLenBig = readRangeFd(fd, 0, 8).readBigUInt64LE(0);
  if (hLenBig === 0n) return 'zero-length Safetensors header';
  if (hLenBig > BigInt(maxHeaderBytes)) return `header length ${hLenBig} exceeds maxHeaderBytes (${maxHeaderBytes})`;
  if (8n + hLenBig > BigInt(fileSize)) return `header length ${hLenBig} exceeds file size (${fileSize})`;
  const hLen = Number(hLenBig); let header;
  try { header = JSON.parse(readRangeFd(fd, 8, hLen).toString('utf8')); } catch (err) { return `invalid Safetensors JSON header: ${err.message}`; }
  if (!header || typeof header !== 'object' || Array.isArray(header)) return 'Safetensors header must be a JSON object';
  const dataLen = fileSize - (8 + hLen); const intervals = [];
  for (const [key, meta] of Object.entries(header)) {
    if (key === '__metadata__') { if (meta !== null && (typeof meta !== 'object' || Array.isArray(meta))) return 'invalid __metadata__ entry'; continue; }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta) || typeof meta.dtype !== 'string' || !meta.dtype || !Array.isArray(meta.shape) || !Array.isArray(meta.data_offsets) || meta.data_offsets.length !== 2) return `malformed tensor descriptor "${key}"`;
    const [start, end] = meta.data_offsets;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > dataLen) return `out-of-bounds tensor offsets [${start}, ${end}] for "${key}"`;
    if (end > start) intervals.push({ start, end, key });
  }
  intervals.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < intervals.length; i += 1) if (intervals[i].start < intervals[i - 1].end) return `overlapping tensor offsets between "${intervals[i - 1].key}" and "${intervals[i].key}"`;
  return null;
}

function inspectGgufFd(fd, fileSize) {
  if (fileSize < 24) return `file truncated (${fileSize} bytes; minimum 24-byte GGUF header)`;
  const h = readRangeFd(fd, 0, 24);
  if (h[0] !== 0x47 || h[1] !== 0x47 || h[2] !== 0x55 || h[3] !== 0x46) return 'invalid GGUF magic bytes (expected "GGUF")';
  const ver = h.readUInt32LE(4);
  return ver === 2 || ver === 3 ? null : `unsupported GGUF version ${ver} (supported: 2, 3)`;
}

function verifyDsseRaw(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return { ok: false, reason: 'DSSE envelope must be a JSON object' };
  if (!publicKeyPem) return { ok: false, reason: 'Ed25519 public key PEM is required to verify signed DSSE envelope' };
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return { ok: false, reason: `Unsupported payloadType "${envelope.payloadType}"` };
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return { ok: false, reason: 'Invalid DSSE payload or missing signatures' };
  let pubKey; let keyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return { ok: false, reason: `Unsupported key type "${pubKey.asymmetricKeyType}"` };
    keyId = keyIdForPublicKey(pubKey);
  } catch (err) { return { ok: false, reason: `Invalid public key: ${err.message}` }; }
  const matching = envelope.signatures.filter((s) => s && typeof s === 'object' && safeEqualText(s.keyid, keyId));
  if (matching.length === 0) return { ok: false, reason: 'No DSSE signature matches trusted public keyId' };
  const pae = dssePae(envelope.payloadType, payloadBuf);
  if (!matching.some((e) => { const b = decodeStrictBase64(e.sig); return Boolean(b && b.length === 64 && crypto.verify(null, pae, pubKey, b)); })) return { ok: false, reason: 'Ed25519 DSSE signature verification failed' };
  try { return { ok: true, keyId, payload: JSON.parse(payloadBuf.toString('utf8')) }; } catch (err) { return { ok: false, reason: `Invalid DSSE payload JSON: ${err.message}` }; }
}

function signModelVerificationReport(report, privateKeyPem, keyId) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const derivedKeyId = keyId || keyIdForPublicKey(crypto.createPublicKey(privKey));
  const subjects = (report.artifacts || []).length > 0 ? report.artifacts.map((a) => ({ name: a.path, digest: { sha256: a.sha256 } })) : [{ name: 'model-artifacts', digest: { sha256: report.reportDigestSha256 || sha256Buf(canonicalJson(report)) } }];
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: subjects, predicateType: MODEL_VERIFY_PREDICATE_TYPE, predicate: { auditedAt: report.auditedAt, verdict: report.verdict, exitCode: report.exitCode, reportDigestSha256: report.reportDigestSha256, artifacts: report.artifacts, findings: report.findings, notChecked: report.notChecked, manifestVerified: report.manifestVerified } };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: derivedKeyId, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyModelVerificationEnvelope(envelope, publicKeyPem) {
  const res = verifyDsseRaw(envelope, publicKeyPem);
  if (!res.ok) return { verified: false, ok: false, reason: res.reason };
  const st = res.payload; const pred = st && st.predicate;
  if (!st || st._type !== IN_TOTO_STATEMENT_TYPE || st.predicateType !== MODEL_VERIFY_PREDICATE_TYPE || !pred || !VALID_VERDICTS.has(pred.verdict)) return { verified: false, ok: false, reason: 'Unexpected in-toto statement, predicateType, or verdict' };
  const blocked = Array.isArray(pred.findings) && pred.findings.some((f) => f && f.severity === 'BLOCKED');
  if (pred.verdict === 'PASSED' && (!Array.isArray(pred.artifacts) || pred.artifacts.length === 0 || blocked || (Array.isArray(pred.notChecked) && pred.notChecked.length > 0))) return { verified: false, ok: false, reason: 'Honesty violation in PASSED attestation' };
  return { verified: true, ok: true, keyId: res.keyId, verdict: pred.verdict, predicateType: st.predicateType, reportDigestSha256: pred.reportDigestSha256 || null, statement: st, reason: `Verified Ed25519 DSSE model verification attestation (verdict=${pred.verdict})` };
}

function verifyManifestAgainstArtifacts(manifestPath, publicKeyPem, artifacts, findings) {
  const label = path.basename(manifestPath);
  const fail = (msg) => { addFinding(findings, 'ai:manifest-digest-or-sig-mismatch', 'BLOCKED', label, msg); return false; };
  const read = readSmallNoFollow(manifestPath, 10 * 1024 * 1024);
  if (!read.ok) return fail(`Manifest unreadable (${read.reason})`);
  let parsed;
  try { parsed = JSON.parse(read.buf.toString('utf8')); } catch (err) { return fail(`Invalid manifest JSON: ${err.message}`); }
  let body = parsed;
  if (parsed && typeof parsed === 'object' && typeof parsed.payloadType === 'string' && typeof parsed.payload === 'string' && Array.isArray(parsed.signatures)) {
    const v = verifyDsseRaw(parsed, publicKeyPem); if (!v.ok) return fail(v.reason); body = v.payload;
  } else if (publicKeyPem) { return fail('Unsigned manifest rejected because --pubkey requires a signed DSSE envelope'); }
  const expected = new Map(); const src = body && body.predicate && typeof body.predicate === 'object' ? body.predicate : body;
  if (src && src.files && typeof src.files === 'object' && !Array.isArray(src.files)) { for (const [k, v] of Object.entries(src.files)) expected.set(toPosix(k), String(v || '')); }
  else if (src && Array.isArray(src.artifacts)) { for (const a of src.artifacts) if (a && a.path) expected.set(toPosix(a.path), String(a.sha256 || '')); }
  else if (body && Array.isArray(body.subject)) { for (const s of body.subject) if (s && s.name && s.digest && s.digest.sha256) expected.set(toPosix(s.name), String(s.digest.sha256)); }
  if (expected.size === 0) return fail('Manifest contains zero pinned artifact digests');
  const byPath = new Map(artifacts.map((a) => [a.path, a])); const byBase = new Map(artifacts.map((a) => [path.basename(a.path), a])); let allOk = true;
  for (const [rel, expSha] of expected.entries()) {
    const hit = byPath.get(rel) || byBase.get(rel);
    if (!hit) { allOk = false; addFinding(findings, 'ai:manifest-digest-or-sig-mismatch', 'BLOCKED', rel, `Pinned model artifact "${rel}" is missing on disk`); }
    else if (!safeEqualText(hit.sha256, expSha.toLowerCase())) { allOk = false; addFinding(findings, 'ai:manifest-digest-or-sig-mismatch', 'BLOCKED', rel, `SHA-256 digest mismatch for "${rel}"`); }
  }
  return allOk;
}

function collectFromDir(dirPath, candidates, notChecked, discoveredManifests) {
  const resolved = path.resolve(dirPath); let rootStat;
  try { rootStat = fs.lstatSync(resolved); } catch (err) { notChecked.push({ path: dirPath, reason: err && err.code === 'ENOENT' ? 'target-dir-missing' : 'target-dir-unreadable' }); return; }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) { notChecked.push({ path: dirPath, reason: rootStat.isSymbolicLink() ? 'symlink-refused' : 'not-a-directory' }); return; }
  const realRoot = fs.realpathSync(resolved); const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const walk = (cur, relPrefix) => {
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { notChecked.push({ path: relPrefix || dirPath, reason: 'dir-unreadable' }); return; /* error-ok */ }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of entries) {
      if (d.name === '.git' || d.name === 'node_modules') continue;
      const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name; const full = path.join(cur, d.name);
      if (d.isSymbolicLink()) { if (SUPPORTED_EXTS.has(path.extname(d.name).toLowerCase()) || d.name === 'model-manifest.dsse.json') notChecked.push({ path: rel, reason: 'symlink-refused' }); }
      else if (d.isDirectory()) { walk(full, rel); }
      else if (d.isFile()) { if (!relPrefix && d.name === 'model-manifest.dsse.json') discoveredManifests.push(full); if (SUPPORTED_EXTS.has(path.extname(d.name).toLowerCase())) candidates.push({ full, rel, rootPrefix }); }
    }
  };
  walk(realRoot, '');
}

function auditSingleArtifact(item, maxHeaderBytes, artifacts, findings, notChecked) {
  let fd;
  try {
    fd = fs.openSync(item.full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) { notChecked.push({ path: item.rel, reason: 'not-regular-file' }); return; }
    if (item.rootPrefix && !fs.realpathSync(item.full).startsWith(item.rootPrefix)) { notChecked.push({ path: item.rel, reason: 'path-escape-refused' }); return; }
    const ext = path.extname(item.rel).toLowerCase();
    const format = ext === '.safetensors' ? 'safetensors' : (ext === '.gguf' ? 'gguf' : 'pickle');
    artifacts.push({ path: item.rel, format, bytes: st.size, sha256: hashFd(fd) });
    if (format === 'safetensors') { const err = inspectSafetensorsFd(fd, st.size, maxHeaderBytes); if (err) addFinding(findings, 'ai:malformed-safetensors-header', 'BLOCKED', item.rel, err); }
    else if (format === 'gguf') { const err = inspectGgufFd(fd, st.size); if (err) addFinding(findings, 'ai:invalid-gguf-header', 'BLOCKED', item.rel, err); }
    else {
      const hits = scanPickleArtifact(readRangeFd(fd, 0, Math.min(st.size, 64 * 1024 * 1024)));
      for (const h of hits) addFinding(findings, 'ai:unsafe-pickle-opcode', 'BLOCKED', item.rel, `Dangerous pickle opcode ${h.op} importing "${h.module}.${h.name}" in ${h.entry ? `${item.rel} (${h.entry})` : item.rel}`);
      if (hits.length === 0) addFinding(findings, 'ai:pickle-format-advisory', 'ADVISORY', item.rel, `Pickle-formatted artifact "${item.rel}" carries deserialization risk; migrate to .safetensors`);
    }
  } catch (err) { notChecked.push({ path: item.rel, reason: errReason(err) }); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

const toSarif = (report) => ({
  version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'gatetest-model-verify', rules: Object.entries(RULE_META).map(([id, m]) => ({ id, shortDescription: { text: m.text }, properties: { cwe: m.cwe } })) } },
    results: (report.findings || []).map((f) => ({ ruleId: f.ruleId, level: f.severity === 'BLOCKED' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: toPosix(f.file) } } }] })),
  }],
});

function renderMarkdown(report) {
  const blocking = report.findings.filter((f) => f.severity === 'BLOCKED').length; const advisory = report.findings.filter((f) => f.severity === 'ADVISORY').length;
  const lines = [`# Model Artifact Verification: ${report.verdict}`, `- Artifacts audited: ${report.artifacts.length} | Blocking: ${blocking} | Advisory: ${advisory} | Not checked: ${report.notChecked.length}`, `- Report SHA-256: \`${report.reportDigestSha256}\``];
  if (report.findings.length > 0) lines.push('', '## Findings', ...report.findings.map((f) => `- **[${f.severity}]** \`${f.ruleId}\` (${f.cwe}) — ${f.file}: ${f.message}`));
  if (report.notChecked.length > 0) lines.push('', '## Not Checked', ...report.notChecked.map((nc) => `- \`${nc.path}\` (${nc.reason})`));
  return lines.join('\n');
}

function verifyModelArtifacts(targetInput, opts = {}) {
  const dirs = typeof targetInput === 'string' ? [targetInput] : (Array.isArray(targetInput && targetInput.dirs) ? targetInput.dirs : (targetInput && targetInput.dir ? [targetInput.dir] : []));
  const files = typeof targetInput === 'object' && targetInput && Array.isArray(targetInput.files) ? targetInput.files : [];
  const maxHeaderBytes = Number.isSafeInteger(opts.maxHeaderBytes) && opts.maxHeaderBytes > 0 ? opts.maxHeaderBytes : 100 * 1024 * 1024;
  const auditedAt = opts.issuedAt || new Date().toISOString();
  const candidates = []; const notChecked = []; const artifacts = []; const findings = []; const discoveredManifests = [];
  for (const d of dirs) collectFromDir(d, candidates, notChecked, discoveredManifests);
  for (const f of files) candidates.push({ full: path.resolve(f), rel: path.basename(f), rootPrefix: null });
  for (const item of candidates) auditSingleArtifact(item, maxHeaderBytes, artifacts, findings, notChecked);
  artifacts.sort((a, b) => a.path.localeCompare(b.path)); notChecked.sort((a, b) => a.path.localeCompare(b.path));
  const manifestPath = opts.manifestPath || (discoveredManifests.length > 0 ? discoveredManifests[0] : null);
  const manifestVerified = manifestPath ? verifyManifestAgainstArtifacts(manifestPath, opts.publicKeyPem || null, artifacts, findings) : null;
  const verdict = findings.some((f) => f.severity === 'BLOCKED') ? 'BLOCKED' : (artifacts.length === 0 || notChecked.length > 0 ? 'NOT CHECKED' : (findings.some((f) => f.severity === 'ADVISORY') ? 'ADVISORY' : 'PASSED'));
  const exitCode = verdict === 'BLOCKED' ? 1 : (verdict === 'NOT CHECKED' ? 2 : 0);
  const reportDigestSha256 = sha256Buf(canonicalJson({ artifacts, findings, notChecked, manifestVerified }));
  const report = { verdict, exitCode, auditedAt, reportDigestSha256, manifestVerified, artifacts, findings, notChecked };
  report.dsse = opts.privateKeyPem ? signModelVerificationReport(report, opts.privateKeyPem, opts.keyId) : null;
  return report;
}

module.exports = { MODEL_VERIFY_PREDICATE_TYPE, verifyModelArtifacts, toSarif, renderMarkdown, signModelVerificationReport, verifyModelVerificationEnvelope, atomicWriteFile };
