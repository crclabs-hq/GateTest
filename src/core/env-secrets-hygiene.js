'use strict';
/**
 * Sovereign Offline Zero-Trust Environment, .gitignore & Key-Rotation Hygiene Verifier.
 * Zero-egress, atomic O_RDONLY|O_NOFOLLOW + fstatSync, four-state honesty,
 * deterministic SHA-256 digest, and Ed25519 DSSE v1 + in-toto Statement v1 signing.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isExcludedDirAt } = require('./walk-excludes');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { isTestPath } = require('./test-paths');

const ENV_HYGIENE_PREDICATE_TYPE = 'https://gatetest.io/attestations/env-secrets-hygiene/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY || 0;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const DEFAULT_MAX_KEY_AGE_DAYS = 90;
const VALID_VERDICTS = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const TEMPLATE_ENV_SUFFIXES = new Set(['example', 'sample', 'template', 'dist', 'defaults', 'schema']);
const EXAMPLE_ENV_NAMES = new Set(['.env.example', '.env.sample', '.env.template']);
const KEY_EXTS = new Set(['.pem', '.key', '.p8', '.pkcs8', '.pub']);
const SENSITIVE_KEY_RE = /SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE_KEY/i;
const PLACEHOLDER_VAL_RE = /CHANGE_ME|REPLACE|YOUR_|EXAMPLE|PLACEHOLDER|<[^>]+>|\$\{/i;
const PEM_BEGIN = '-----BEGIN ';
const PEM_END = '-----';
const PRIV_MARKER = ['PRIVATE', 'KEY'].join(' ');
const PUB_MARKER = ['PUBLIC', 'KEY'].join(' ');
const PRIV_KEY_ALGOS = new Set(['', 'RSA', 'EC', 'OPENSSH', 'ED25519', 'DSA', 'PGP', 'ENCRYPTED']);
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const isContained = (root, target) => target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
const isDotenvSecretName = (n) => n === '.env' || (n.startsWith('.env.') && n.length > 5 && !TEMPLATE_ENV_SUFFIXES.has(n.slice(5).toLowerCase()));
const makeFinding = (ruleId, verdict, cwe, file, key, line, message, extra) => ({ ruleId, verdict, severity: verdict === 'BLOCKED' ? 'error' : 'warning', cwe, file, key, line, message, ...extra });
const safeStrEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const decodeStrictBase64 = (b64) => (typeof b64 === 'string' && b64.length > 0 && b64.length % 4 === 0 && STRICT_B64_RE.test(b64) ? (() => { const b = Buffer.from(b64, 'base64'); return b.toString('base64') === b64 ? b : null; })() : null);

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

function writeJsonAtomicNoFollow(destPath, payload) {
  const resolved = path.resolve(String(destPath));
  let checkFd;
  try {
    checkFd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(checkFd).isFile()) { const e = new Error(`Refusing non-regular output path: ${resolved}`); e.code = 'EINVAL'; throw e; }
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) { const e = new Error(`Symlink refused by O_NOFOLLOW: ${resolved}`); e.code = 'ELOOP'; throw e; }
    if (!err || err.code !== 'ENOENT') throw err;
  } finally { if (checkFd !== undefined) fs.closeSync(checkFd); }
  const parent = path.dirname(resolved);
  fs.mkdirSync(parent, { recursive: true, mode: 0o755 });
  const tmp = path.join(fs.realpathSync(parent), `.gt-env-audit-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
  try { fs.writeFileSync(fd, Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8')); fs.fsyncSync(fd); }
  catch (err) { fs.closeSync(fd); try { fs.unlinkSync(tmp); } catch (uErr) { throw new Error(`Write failed (${err.message}); cleanup failed (${uErr.message})`); } throw err; }
  fs.closeSync(fd);
  fs.renameSync(tmp, resolved);
  return resolved;
}

function globMatches(pattern, text) {
  if (pattern === text) return true;
  if (!pattern.includes('*')) return false;
  const parts = pattern.split('*');
  let pos = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i];
    if (!p) continue;
    if (i === 0) { if (!text.startsWith(p)) return false; pos = p.length; }
    else if (i === parts.length - 1) { if (!text.endsWith(p) || text.length - p.length < pos) return false; pos = text.length; }
    else { const idx = text.indexOf(p, pos); if (idx === -1) return false; pos = idx + p.length; }
  }
  return true;
}
function parseGitignoreRules(text) {
  return text.split(/\r?\n/).map((r) => r.trim()).filter((l) => l && !l.startsWith('#')).map((line) => {
    const negated = line.startsWith('!');
    let pat = (negated ? line.slice(1) : line).trim();
    const anchored = pat.startsWith('/');
    if (anchored) pat = pat.slice(1);
    if (pat.startsWith('**/')) pat = pat.slice(3);
    return { negated, anchored, pat };
  }).filter((r) => r.pat.length > 0);
}
function isIgnoredByGitignore(relUnix, gitignoreMap) {
  const parts = relUnix.split('/');
  const base = parts[parts.length - 1];
  let ignored = false;
  for (let d = 0; d < parts.length; d += 1) {
    const rules = gitignoreMap.get(parts.slice(0, d).join('/'));
    if (!rules) continue;
    const relFromDir = parts.slice(d).join('/');
    for (const r of rules) if (globMatches(r.pat, r.anchored || r.pat.includes('/') ? relFromDir : base)) ignored = !r.negated;
  }
  return ignored;
}
function shannonEntropy(str) {
  const counts = new Map();
  for (const ch of str) counts.set(ch, (counts.get(ch) || 0) + 1);
  let e = 0;
  for (const n of counts.values()) { const p = n / str.length; e -= p * Math.log2(p); }
  return e;
}

function scanEnvExample(rel, text, findings) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!SENSITIVE_KEY_RE.test(key)) continue;
    const raw = line.slice(eq + 1).trim();
    const val = ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) ? raw.slice(1, -1) : (raw.indexOf(' #') === -1 ? raw : raw.slice(0, raw.indexOf(' #'))).trim();
    if (val.length < 20 || PLACEHOLDER_VAL_RE.test(val) || shannonEntropy(val) < 2.8) continue;
    findings.push(makeFinding('env-hygiene:non-placeholder-env-example', 'BLOCKED', 'CWE-798', rel, key, i + 1, `Sensitive key "${key}" in ${rel}:${i + 1} has a realistic non-placeholder value (value redacted)`));
  }
}

function scanPrivateKeyMaterial(rel, text, findings) {
  const lines = text.split(/\r?\n/);
  const suffix = ` ${PRIV_MARKER}`;
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (!t.startsWith(PEM_BEGIN) || !t.endsWith(PEM_END)) continue;
    const label = t.slice(PEM_BEGIN.length, -PEM_END.length).trim();
    if (label.endsWith(PUB_MARKER)) continue;
    const algo = label === PRIV_MARKER ? 'PRIVATE' : (label.endsWith(suffix) ? label.slice(0, -suffix.length).trim() : null);
    if (algo === null || !PRIV_KEY_ALGOS.has(algo)) continue;
    findings.push(makeFinding('env-hygiene:committed-private-key-material', 'BLOCKED', 'CWE-321', rel, algo || 'PRIVATE', i + 1, `Committed private key material (${algo || 'PRIVATE'}) detected in ${rel}:${i + 1}`));
    return true;
  }
  return false;
}

function scanRotationManifest(rel, text, nowMs, strictRotation, findings, notChecked) {
  let parsed;
  try { parsed = JSON.parse(text); } catch (err) { notChecked.push({ file: rel, reason: `invalid key-rotation JSON: ${err.message}` }); return; }
  if (!parsed || !Array.isArray(parsed.keys)) { notChecked.push({ file: rel, reason: 'key-rotation manifest missing keys array' }); return; }
  for (const entry of parsed.keys) {
    if (!entry || typeof entry.id !== 'string' || !entry.id.trim()) { notChecked.push({ file: rel, reason: 'key-rotation entry missing id' }); continue; }
    const rotatedMs = typeof entry.rotatedAtIso === 'string' ? Date.parse(entry.rotatedAtIso) : Number.NaN;
    if (!Number.isFinite(rotatedMs)) { notChecked.push({ file: rel, reason: `key "${entry.id}" has invalid rotatedAtIso` }); continue; }
    const maxAgeDays = typeof entry.maxAgeDays === 'number' && Number.isFinite(entry.maxAgeDays) && entry.maxAgeDays > 0 ? entry.maxAgeDays : DEFAULT_MAX_KEY_AGE_DAYS;
    const ageDays = (nowMs - rotatedMs) / 86400000;
    if (ageDays > maxAgeDays) findings.push(makeFinding('env-hygiene:stale-key-rotation', strictRotation ? 'BLOCKED' : 'ADVISORY', 'CWE-262', rel, entry.id, null, `Key "${entry.id}" in ${rel} exceeds rotation policy (${Math.floor(ageDays)}d > ${maxAgeDays}d)`, { ageDays: Math.floor(ageDays), maxAgeDays }));
  }
}

const computeHygieneDigest = (b) => sha256(canonicalJson({ predicateType: ENV_HYGIENE_PREDICATE_TYPE, verdict: b.verdict, strictRotation: Boolean(b.strictRotation), auditedFiles: b.auditedFiles, findings: b.findings, notChecked: b.notChecked }));

function signEnvHygieneDsse(report, privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: path.basename(report.targetDir || 'workspace') || 'workspace', digest: { sha256: report.hygieneDigestSha256 } }],
    predicateType: ENV_HYGIENE_PREDICATE_TYPE,
    predicate: { schemaVersion: report.schemaVersion, verdict: report.verdict, nowIso: report.nowIso, strictRotation: report.strictRotation, summary: report.summary, auditedFiles: report.auditedFiles, findings: report.findings, notChecked: report.notChecked, hygieneDigestSha256: report.hygieneDigestSha256 },
  };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyEnvHygieneDsse(dsseEnvelope, publicKeyPem) {
  const fail = (reason) => ({ verified: false, ok: false, reason });
  if (!dsseEnvelope || typeof dsseEnvelope !== 'object' || Array.isArray(dsseEnvelope) || !publicKeyPem) return fail('Invalid DSSE envelope or missing public key');
  if (dsseEnvelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported payloadType "${dsseEnvelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(dsseEnvelope.payload);
  if (!payloadBuf || !Array.isArray(dsseEnvelope.signatures) || !dsseEnvelope.signatures.length) return fail('Invalid DSSE payload or missing signatures');
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 key, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const pae = dssePae(dsseEnvelope.payloadType, payloadBuf);
  const sigOk = dsseEnvelope.signatures.some((s) => s && typeof s === 'object' && safeStrEqual(s.keyid, expectedKeyId) && (() => { const sb = decodeStrictBase64(s.sig); return Boolean(sb && sb.length === 64 && crypto.verify(null, pae, pubKey, sb)); })());
  if (!sigOk) return fail('Ed25519 DSSE signature verification failed');
  let st;
  try { st = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid JSON payload: ${err.message}`); }
  const p = st && st.predicate;
  if (!st || st._type !== IN_TOTO_STATEMENT_TYPE || st.predicateType !== ENV_HYGIENE_PREDICATE_TYPE || !p || !VALID_VERDICTS.has(p.verdict) || !Array.isArray(p.auditedFiles) || !Array.isArray(p.findings) || !Array.isArray(p.notChecked)) return fail('Invalid in-toto statement or predicate structure');
  const recomputed = computeHygieneDigest(p);
  const subjDigest = Array.isArray(st.subject) && st.subject[0] && st.subject[0].digest && st.subject[0].digest.sha256;
  if (!safeStrEqual(recomputed, p.hygieneDigestSha256) || !safeStrEqual(recomputed, subjDigest)) return fail('Hygiene digest mismatch');
  return { verified: true, ok: true, keyId: expectedKeyId, verdict: p.verdict, hygieneDigestSha256: recomputed, statement: st, reason: `Verified Ed25519 DSSE env-secrets-hygiene attestation (${p.verdict})` };
}

function finalizeReport(targetDir, nowIso, strictRotation, auditedFiles, findings, notChecked, privateKeyPem) {
  auditedFiles.sort();
  findings.sort((a, b) => `${a.file}|${a.ruleId}|${a.key || ''}|${a.line || 0}`.localeCompare(`${b.file}|${b.ruleId}|${b.key || ''}|${b.line || 0}`));
  notChecked.sort((a, b) => `${a.file}|${a.reason}`.localeCompare(`${b.file}|${b.reason}`));
  const blockingCount = findings.filter((f) => f.verdict === 'BLOCKED').length;
  const advisoryCount = findings.filter((f) => f.verdict === 'ADVISORY').length;
  const verdict = blockingCount > 0 ? 'BLOCKED' : (advisoryCount > 0 ? 'ADVISORY' : (auditedFiles.length === 0 ? 'NOT CHECKED' : 'PASSED'));
  const exitCode = verdict === 'BLOCKED' ? 1 : (verdict === 'NOT CHECKED' ? 2 : 0);
  const summary = { auditedFileCount: auditedFiles.length, blockingCount, advisoryCount, notCheckedCount: notChecked.length };
  const hygieneDigestSha256 = computeHygieneDigest({ verdict, strictRotation, auditedFiles, findings, notChecked });
  const md = [
    '# GateTest Sovereign Environment & Secrets Hygiene Audit',
    `- **Verdict:** \`${verdict}\` | **Audited:** ${summary.auditedFileCount} | **Blocking:** ${blockingCount} | **Advisory:** ${advisoryCount} | **Not Checked:** ${notChecked.length}`,
    `- **Hygiene Digest (SHA-256):** \`${hygieneDigestSha256}\``,
    ...(findings.length ? ['', '## Findings', ...findings.map((f) => `- [${f.verdict}] \`${f.ruleId}\` (${f.cwe}) — ${f.message}`)] : []),
    ...(notChecked.length ? ['', '## Not Checked', ...notChecked.map((n) => `- \`${n.file}\`: ${n.reason}`)] : []),
  ].join('\n') + '\n';
  const report = { schemaVersion: 1, predicateType: ENV_HYGIENE_PREDICATE_TYPE, verdict, exitCode, targetDir, nowIso, strictRotation, summary, auditedFiles, findings, notChecked, hygieneDigestSha256, markdownReport: md, dsse: null };
  if (privateKeyPem) report.dsse = signEnvHygieneDsse(report, privateKeyPem);
  return report;
}
function walkWorkspace(realRoot, state) {
  const visit = (absDir, ancestors) => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)))) {
      const rel = [...ancestors, entry.name].join('/');
      const abs = path.join(absDir, entry.name);
      if (entry.isSymbolicLink()) { state.notChecked.push({ file: rel, reason: 'symlink refused by O_NOFOLLOW' }); continue; }
      if (entry.isDirectory()) {
        if (isExcludedDirAt(ancestors, entry.name)) continue;
        const sub = openNoFollow(abs, true);
        if (!sub.ok || !isContained(realRoot, sub.realPath)) { state.notChecked.push({ file: rel, reason: sub.ok ? 'directory escapes root containment' : sub.reason }); continue; }
        visit(sub.realPath, [...ancestors, entry.name]); continue;
      }
      if (!entry.isFile()) continue;
      const readRes = readRegularFileNoFollow(abs, MAX_FILE_BYTES);
      if (!readRes.ok || !isContained(realRoot, fs.realpathSync(abs))) { state.notChecked.push({ file: rel, reason: readRes.ok ? 'file escapes root containment' : readRes.reason }); continue; }
      if (readRes.buf.subarray(0, 512).includes(0)) continue;
      const text = readRes.buf.toString('utf8');
      if (entry.name === '.gitignore') { state.audited.add(rel); state.gitignores.set(ancestors.join('/'), parseGitignoreRules(text)); }
      if (isDotenvSecretName(entry.name)) { state.audited.add(rel); state.dotenvs.push(rel); }
      if (EXAMPLE_ENV_NAMES.has(entry.name)) { state.audited.add(rel); scanEnvExample(rel, text, state.findings); }
      if (entry.name === 'key-rotation.json') { state.audited.add(rel); state.rotations.push({ rel, text }); }
      if (KEY_EXTS.has(path.extname(entry.name).toLowerCase())) state.audited.add(rel);
      if (!isTestPath(rel) && scanPrivateKeyMaterial(rel, text, state.findings)) state.audited.add(rel);
    }
  };
  visit(realRoot, []);
}
function auditEnvSecretsHygiene(targetDir, opts = {}) {
  const strictRotation = opts.strictRotation === true;
  const nowIso = opts.nowIso ? String(opts.nowIso) : new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) throw new Error(`Invalid nowIso timestamp: ${nowIso}`);
  let privateKeyPem = opts.privateKeyPem || null;
  if (!privateKeyPem && opts.signKeyPath) {
    const k = readRegularFileNoFollow(path.resolve(opts.signKeyPath), MAX_KEY_BYTES);
    if (!k.ok) { const e = new Error(`Signing key error: ${k.reason}`); e.code = k.code; throw e; }
    privateKeyPem = k.buf.toString('utf8');
  }
  if (typeof targetDir !== 'string' || !targetDir.trim()) return finalizeReport('', nowIso, strictRotation, [], [], [{ file: '.', reason: 'targetDir is required' }], privateKeyPem);
  const resolved = path.resolve(targetDir.trim());
  const rootOpen = openNoFollow(resolved, true);
  if (!rootOpen.ok) return finalizeReport(resolved, nowIso, strictRotation, [], [], [{ file: '.', reason: rootOpen.reason }], privateKeyPem);
  const state = { audited: new Set(), findings: [], notChecked: [], gitignores: new Map(), dotenvs: [], rotations: [] };
  walkWorkspace(rootOpen.realPath, state);
  for (const rel of state.dotenvs) if (!isIgnoredByGitignore(rel, state.gitignores)) state.findings.push(makeFinding('env-hygiene:unignored-dotenv', 'BLOCKED', 'CWE-200', rel, null, null, `${rel} is present without a matching .gitignore ignore rule`));
  if (opts.rotationManifestPath) {
    const mPath = path.resolve(opts.rotationManifestPath);
    const mRes = readRegularFileNoFollow(mPath, MAX_FILE_BYTES);
    const mRel = isContained(rootOpen.realPath, mPath) ? path.relative(rootOpen.realPath, mPath).split(path.sep).join('/') : path.basename(mPath);
    if (!mRes.ok) state.notChecked.push({ file: mRel, reason: mRes.reason });
    else { state.audited.add(mRel); scanRotationManifest(mRel, mRes.buf.toString('utf8'), nowMs, strictRotation, state.findings, state.notChecked); }
  } else for (const rf of state.rotations) scanRotationManifest(rf.rel, rf.text, nowMs, strictRotation, state.findings, state.notChecked);
  return finalizeReport(rootOpen.realPath, nowIso, strictRotation, [...state.audited], state.findings, state.notChecked, privateKeyPem);
}
module.exports = { ENV_HYGIENE_PREDICATE_TYPE, auditEnvSecretsHygiene, signEnvHygieneDsse, verifyEnvHygieneDsse, readRegularFileNoFollow, writeJsonAtomicNoFollow };
