'use strict';

/**
 * Offline Ed25519-Signed Legacy Security Baseline & Downward-Only Drift Ratchet.
 * Locks Day-1 SARIF findings cryptographically, blocks any regression (BLOCKED),
 * and ratchets strictly downward whenever legacy findings are resolved.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const BASELINE_RATCHET_PREDICATE_TYPE = 'https://gatetest.io/schemas/security-baseline-ratchet/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_JSON_BYTES = 20 * 1024 * 1024;
const MAX_KEY_BYTES = 256 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const escMd = (v) => String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const exitCodeForVerdict = (v) => ((v === 'PASSED' || v === 'ADVISORY') ? 0 : (v === 'BLOCKED' ? 1 : 2));
const normalizeText = (raw) => String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
const normalizeArtifactUri = (u) => (typeof u === 'string' && u.trim() ? (u.trim().replace(/^file:\/\//i, '').replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/{2,}/g, '/') || '<unknown>') : '<unknown>');

function safeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8'); const bb = Buffer.from(b, 'utf8');
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}
function readRegularFileNoFollow(filePath, maxBytes = MAX_JSON_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return { ok: false, reason: 'invalid file path' };
  const resolved = path.resolve(filePath.trim());
  let fd = null;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not a regular file' };
    if (st.size > maxBytes) return { ok: false, reason: `exceeds ${maxBytes} byte cap` };
    return { ok: true, buf: fs.readFileSync(fd), path: resolved };
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { ok: false, reason: 'symlink refused via O_NOFOLLOW' };
    if (err && err.code === 'ENOENT') return { ok: false, reason: 'file does not exist' };
    return { ok: false, reason: err ? (err.code || err.message) : 'read error' };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
  }
}
function readJsonInput(input, label) {
  if (typeof input === 'string') {
    const raw = readRegularFileNoFollow(input, MAX_JSON_BYTES);
    if (!raw.ok) return { ok: false, reason: `Unable to read ${label}: ${raw.reason}` };
    try { return { ok: true, value: JSON.parse(raw.buf.toString('utf8')) }; } catch (err) { return { ok: false, reason: `Malformed JSON in ${label}: ${err.message}` }; }
  }
  return (input && typeof input === 'object' && !Array.isArray(input)) ? { ok: true, value: input } : { ok: false, reason: `Missing or invalid ${label} input` };
}
function readKeyPemInput(pemOpt, pathOpt, label) {
  if (typeof pemOpt === 'string' && pemOpt.trim()) return { ok: true, pem: pemOpt };
  if (typeof pathOpt !== 'string' || !pathOpt.trim()) return { ok: true, pem: null };
  const raw = readRegularFileNoFollow(pathOpt, MAX_KEY_BYTES);
  return raw.ok ? { ok: true, pem: raw.buf.toString('utf8') } : { ok: false, reason: `Unable to read ${label}: ${raw.reason}` };
}

function writeBaselineFileNoFollow(filePath, payloadObj) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) throw new Error('Invalid output file path');
  const resolved = path.resolve(filePath.trim());
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const dirStat = fs.lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error(`Refusing non-directory or symlink parent: ${dir}`);
  const realDir = fs.realpathSync(dir);
  const target = path.join(realDir, path.basename(resolved));
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Refusing symlink or non-regular output target: ${target}`);
  } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  const buf = Buffer.from(`${JSON.stringify(payloadObj, null, 2)}\n`, 'utf8');
  const tmpPath = path.join(realDir, `.gt-ratchet-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o644);
    for (let w = 0; w < buf.length;) w += fs.writeSync(fd, buf, w, buf.length - w);
    fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    fs.renameSync(tmpPath, target);
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
    fs.rmSync(tmpPath, { force: true }); throw err;
  }
  return { path: target, bytes: buf.length, sha256: sha256Hex(buf) };
}

function fingerprintSarifResult(result, ruleLevels = null) {
  const ruleId = normalizeText(result && (result.ruleId || (result.rule && result.rule.id)) || 'unknown-rule') || 'unknown-rule';
  const phys = Array.isArray(result && result.locations) && result.locations[0] && result.locations[0].physicalLocation;
  const artifactUri = normalizeArtifactUri(phys && phys.artifactLocation && phys.artifactLocation.uri);
  const level = normalizeText((result && result.level) || (ruleLevels && ruleLevels.get(ruleId)) || 'warning').toLowerCase();
  const detail = normalizeText((result && result.message && (result.message.text || result.message.markdown)) || (phys && phys.region && phys.region.snippet && phys.region.snippet.text) || '');
  return { fingerprint: sha256Hex(canonicalJson({ ruleId, artifactUri, level, detail })), ruleId, artifactUri, level, detail };
}

function extractSarifFindings(sarifObj) {
  if (!sarifObj || typeof sarifObj !== 'object' || Array.isArray(sarifObj) || !Array.isArray(sarifObj.runs)) return { ok: false, reason: 'SARIF input must be a JSON object containing a runs[] array' };
  const items = [];
  for (const run of sarifObj.runs) {
    if (!run || typeof run !== 'object' || Array.isArray(run)) return { ok: false, reason: 'SARIF runs[] contains a non-object entry' };
    if (run.results !== undefined && !Array.isArray(run.results)) return { ok: false, reason: 'SARIF run.results must be an array' };
    const ruleLevels = new Map();
    for (const r of (run.tool && run.tool.driver && Array.isArray(run.tool.driver.rules) ? run.tool.driver.rules : [])) {
      if (r && typeof r.id === 'string' && r.defaultConfiguration && r.defaultConfiguration.level) ruleLevels.set(r.id, r.defaultConfiguration.level);
    }
    for (const result of run.results || []) {
      if (!result || typeof result !== 'object' || Array.isArray(result) || result.kind === 'pass' || result.kind === 'notApplicable') continue;
      items.push(fingerprintSarifResult(result, ruleLevels));
    }
  }
  return { ok: true, items };
}

function buildSnapshotFromItems(items, nowIso) {
  const byFp = new Map();
  for (const item of items) {
    const cur = byFp.get(item.fingerprint);
    if (cur) cur.count += 1; else byFp.set(item.fingerprint, { ...item, count: 1 });
  }
  const fingerprintCounts = {}; const entries = []; let entryCount = 0;
  for (const fp of [...byFp.keys()].sort(cmpStr)) {
    const entry = byFp.get(fp);
    fingerprintCounts[fp] = entry.count; entries.push(entry); entryCount += entry.count;
  }
  const baselineDigestSha256 = sha256Hex(canonicalJson({ schema: BASELINE_RATCHET_PREDICATE_TYPE, fingerprintCounts, entries }));
  return { schema: BASELINE_RATCHET_PREDICATE_TYPE, createdAt: nowIso || new Date().toISOString(), entryCount, uniqueFingerprints: entries.length, fingerprintCounts, entries, baselineDigestSha256 };
}

function signBaselineSnapshot(snapshot, privateKeyPem, opts = {}) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported baseline signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const keyId = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: opts.subjectName || 'security-baseline.json', digest: { sha256: snapshot.baselineDigestSha256 } }],
    predicateType: BASELINE_RATCHET_PREDICATE_TYPE,
    predicate: opts.keyId ? { ...snapshot, signerId: String(opts.keyId) } : snapshot,
  };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { keyId, envelope: { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyId, sig }] } };
}

function createSignedBaseline(sarifInput, opts = {}) {
  const sarifRes = readJsonInput(sarifInput, 'SARIF');
  if (!sarifRes.ok) return { ok: false, verdict: 'NOT CHECKED', exitCode: 2, reason: sarifRes.reason };
  const extracted = extractSarifFindings(sarifRes.value);
  if (!extracted.ok) return { ok: false, verdict: 'NOT CHECKED', exitCode: 2, reason: extracted.reason };
  const keyRes = readKeyPemInput(opts.privateKeyPem, opts.privateKeyPath, 'private key');
  if (!keyRes.ok) return { ok: false, verdict: 'NOT CHECKED', exitCode: 2, reason: keyRes.reason };
  const baseline = buildSnapshotFromItems(extracted.items, opts.now);
  if (!keyRes.pem) return { ok: true, verdict: 'PASSED', exitCode: 0, signed: false, keyId: null, baseline, envelope: null, artifact: baseline };
  try {
    const { keyId, envelope } = signBaselineSnapshot(baseline, keyRes.pem, opts);
    return { ok: true, verdict: 'PASSED', exitCode: 0, signed: true, keyId, baseline, envelope, artifact: envelope };
  } catch (err) { return { ok: false, verdict: 'NOT CHECKED', exitCode: 2, reason: `Signing failed: ${err.message}` }; }
}

function validateSnapshotObject(snap) {
  if (!snap || typeof snap !== 'object' || Array.isArray(snap) || snap.schema !== BASELINE_RATCHET_PREDICATE_TYPE
      || !snap.fingerprintCounts || typeof snap.fingerprintCounts !== 'object' || Array.isArray(snap.fingerprintCounts) || !Array.isArray(snap.entries)) {
    return { ok: false, malformed: true, reason: 'Baseline snapshot schema or structure is invalid' };
  }
  for (const [fp, count] of Object.entries(snap.fingerprintCounts)) {
    if (!/^[0-9a-f]{64}$/.test(fp) || !Number.isInteger(count) || count < 1) return { ok: false, malformed: true, reason: `Invalid fingerprint count for "${fp}"` };
  }
  const recomputed = sha256Hex(canonicalJson({ schema: BASELINE_RATCHET_PREDICATE_TYPE, fingerprintCounts: snap.fingerprintCounts, entries: snap.entries }));
  return safeEqualText(recomputed, snap.baselineDigestSha256)
    ? { ok: true, snapshot: snap }
    : { ok: false, malformed: false, reason: 'baseline-digest-mismatch', detail: 'Baseline digest does not match entries/fingerprintCounts' };
}

function verifyBaselineEnvelope(envelope, publicKeyPem) {
  const bad = (detail) => ({ ok: false, reason: 'baseline-signature-invalid', detail });
  if (!publicKeyPem) return bad('Signed baseline requires a trusted Ed25519 public key for verification');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return bad(`Unsupported DSSE payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || !envelope.signatures.length) return bad('DSSE payload or signatures invalid');
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return bad(`Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return bad(`Invalid Ed25519 public key: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const matched = envelope.signatures.filter((s) => s && typeof s === 'object' && safeEqualText(s.keyid, expectedKeyId));
  if (!matched.length || !matched.some((s) => { const b = decodeStrictBase64(s.sig); return Boolean(b && b.length === 64 && crypto.verify(null, pae, pubKey, b)); })) {
    return bad('DSSE Ed25519 signature verification failed');
  }
  let stmt;
  try { stmt = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return bad(`Invalid DSSE statement JSON: ${err.message}`); }
  if (!stmt || stmt._type !== IN_TOTO_STATEMENT_TYPE || stmt.predicateType !== BASELINE_RATCHET_PREDICATE_TYPE) return bad('Invalid in-toto statement or predicateType');
  const sc = validateSnapshotObject(stmt.predicate);
  if (!sc.ok) return bad(sc.detail || sc.reason);
  const subjDigest = Array.isArray(stmt.subject) && stmt.subject[0] && stmt.subject[0].digest && stmt.subject[0].digest.sha256;
  return safeEqualText(subjDigest, sc.snapshot.baselineDigestSha256) ? { ok: true, keyId: expectedKeyId, snapshot: sc.snapshot } : bad('Subject digest mismatch');
}

const emptyEval = (verdict, reason, detail, signature, currentCount = 0) => ({
  verdict, exitCode: exitCodeForVerdict(verdict), reason, detail: detail || reason, signature,
  baselineCount: 0, currentCount, newFindings: [], resolvedFindings: [], remainingFindings: [], ratchetTightened: false, nextBaseline: null,
});

function evaluateRatchet(opts = {}) {
  const { baselineInput, currentSarifInput, publicKeyPem, publicKeyPath, requireSignature = false, failOnStaleBaseline = false, warnOnUnratchetedDebt = false, now } = opts;
  const ncSig = { status: 'not-checked', signed: false, keyId: null };
  const baseRead = readJsonInput((baselineInput && typeof baselineInput === 'object' && baselineInput.artifact) ? baselineInput.artifact : baselineInput, 'baseline');
  if (!baseRead.ok) return emptyEval('NOT CHECKED', 'baseline-unreadable', baseRead.reason, ncSig);
  const sarifRead = readJsonInput(currentSarifInput, 'SARIF');
  if (!sarifRead.ok) return emptyEval('NOT CHECKED', 'sarif-unreadable', sarifRead.reason, ncSig);
  const extracted = extractSarifFindings(sarifRead.value);
  if (!extracted.ok) return emptyEval('NOT CHECKED', 'sarif-malformed', extracted.reason, ncSig);
  const pubRead = readKeyPemInput(publicKeyPem, publicKeyPath, 'public key');
  if (!pubRead.ok) return emptyEval('NOT CHECKED', 'pubkey-unreadable', pubRead.reason, ncSig);

  const rawBase = baseRead.value;
  const isEnvelope = Boolean(rawBase && typeof rawBase === 'object' && ('payloadType' in rawBase || 'payload' in rawBase || 'signatures' in rawBase));
  let snapshot; let signature;
  if (isEnvelope) {
    const v = verifyBaselineEnvelope(rawBase, pubRead.pem);
    if (!v.ok) return emptyEval('BLOCKED', v.reason, v.detail, { status: 'invalid', signed: true, keyId: null }, extracted.items.length);
    snapshot = v.snapshot; signature = { status: 'verified', signed: true, keyId: v.keyId };
  } else {
    if (requireSignature) return emptyEval('BLOCKED', 'baseline-signature-invalid', 'Unsigned baseline rejected because signature is required', { status: 'unsigned', signed: false, keyId: null }, extracted.items.length);
    const sc = validateSnapshotObject(rawBase);
    if (!sc.ok) return emptyEval(sc.malformed ? 'NOT CHECKED' : 'BLOCKED', sc.malformed ? 'baseline-malformed' : sc.reason, sc.detail || sc.reason, { status: 'unsigned', signed: false, keyId: null }, extracted.items.length);
    snapshot = sc.snapshot; signature = { status: 'unsigned', signed: false, keyId: null };
  }

  const baseMeta = new Map(snapshot.entries.map((e) => [e.fingerprint, e]));
  const currCounts = new Map(); const currMeta = new Map();
  for (const item of extracted.items) { currCounts.set(item.fingerprint, (currCounts.get(item.fingerprint) || 0) + 1); if (!currMeta.has(item.fingerprint)) currMeta.set(item.fingerprint, item); }
  const newFindings = []; const resolvedFindings = []; const remainingFindings = []; const nextItems = [];
  for (const fp of [...new Set([...Object.keys(snapshot.fingerprintCounts), ...currCounts.keys()])].sort(cmpStr)) {
    const bCount = snapshot.fingerprintCounts[fp] || 0; const cCount = currCounts.get(fp) || 0;
    const m = currMeta.get(fp) || baseMeta.get(fp) || { fingerprint: fp, ruleId: 'unknown-rule', artifactUri: '<unknown>', level: 'warning', detail: '' };
    const item = { fingerprint: fp, ruleId: m.ruleId, artifactUri: m.artifactUri, level: m.level, detail: m.detail };
    for (let i = 0; i < Math.min(bCount, cCount); i += 1) { remainingFindings.push(item); nextItems.push(item); }
    for (let i = 0; i < Math.max(0, cCount - bCount); i += 1) newFindings.push({ ...item, baselineCount: bCount, currentCount: cCount });
    for (let i = 0; i < Math.max(0, bCount - cCount); i += 1) resolvedFindings.push({ ...item, baselineCount: bCount, currentCount: cCount });
  }
  const ratchetTightened = resolvedFindings.length > 0 && newFindings.length === 0;
  const nextBaseline = buildSnapshotFromItems(nextItems, now || new Date().toISOString());
  let verdict = 'PASSED'; let reason = ratchetTightened ? 'baseline-ratchet-tightened' : 'zero-regressions';
  let detail = ratchetTightened ? `Zero regressions; ${resolvedFindings.length} legacy finding(s) resolved and ratcheted downward` : 'Zero new security regressions against baseline';
  if (newFindings.length > 0) { verdict = 'BLOCKED'; reason = 'security-regression-detected'; detail = `${newFindings.length} new security regression(s) exceed locked baseline`; }
  else if (failOnStaleBaseline && resolvedFindings.length > 0) { verdict = 'BLOCKED'; reason = 'stale-baseline-requires-ratchet'; detail = `${resolvedFindings.length} legacy finding(s) resolved; commit tightened baseline`; }
  else if (warnOnUnratchetedDebt && resolvedFindings.length > 0) { verdict = 'ADVISORY'; reason = 'baseline-ratchet-available'; detail = `${resolvedFindings.length} legacy finding(s) resolved; tighten baseline to lock in progress`; }
  return { verdict, exitCode: exitCodeForVerdict(verdict), reason, detail, signature, baselineCount: snapshot.entryCount, currentCount: extracted.items.length, newFindings, resolvedFindings, remainingFindings, ratchetTightened, nextBaseline };
}

function renderMarkdown(result) {
  const r = result || {}; const sig = r.signature || { status: 'not-checked', keyId: null };
  const lines = [
    `## Security Baseline Ratchet: \`${r.verdict || 'NOT CHECKED'}\``, '',
    `- **Reason:** \`${escMd(r.reason || 'unknown')}\` — ${escMd(r.detail || '')}`,
    `- **Baseline Signature:** \`${escMd(sig.status)}\`${sig.keyId ? ` (\`keyid=${escMd(sig.keyId.slice(0, 16))}\`)` : ''}`,
    `- **Ratchet Tightened:** ${r.ratchetTightened ? 'yes (commit tightened baseline)' : 'no'}`, '',
    '| Metric | Count |', '| --- | ---: |',
    `| Locked Baseline Findings | ${r.baselineCount || 0} |`, `| Current SARIF Findings | ${r.currentCount || 0} |`,
    `| New Regressions (Blocked) | ${(r.newFindings || []).length} |`, `| Resolved Legacy Findings | ${(r.resolvedFindings || []).length} |`, `| Remaining Legacy Findings | ${(r.remainingFindings || []).length} |`,
  ];
  if (Array.isArray(r.newFindings) && r.newFindings.length) lines.push('', '### New Security Regressions', '', '| Rule | File | Level | Fingerprint |', '| --- | --- | --- | --- |', ...r.newFindings.map((f) => `| \`${escMd(f.ruleId)}\` | \`${escMd(f.artifactUri)}\` | \`${escMd(f.level)}\` | \`${escMd(String(f.fingerprint).slice(0, 12))}\` |`));
  if (Array.isArray(r.resolvedFindings) && r.resolvedFindings.length) lines.push('', '### Resolved Legacy Debt (Ratcheted Downward)', '', ...r.resolvedFindings.map((f) => `- \`${escMd(f.ruleId)}\` in \`${escMd(f.artifactUri)}\` (\`${escMd(String(f.fingerprint).slice(0, 12))}\`)`));
  return `${lines.join('\n')}\n`;
}
module.exports = { BASELINE_RATCHET_PREDICATE_TYPE, fingerprintSarifResult, createSignedBaseline, signBaselineSnapshot, evaluateRatchet, renderMarkdown, writeBaselineFileNoFollow, readKeyPemInput };
