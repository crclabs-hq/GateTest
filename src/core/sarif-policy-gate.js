'use strict';

/**
 * Sovereign Enterprise Multi-Tool SARIF 2.1.0 Policy Gate & Expiring Signed Waiver Enforcer.
 * Evaluates SARIF 2.1.0 runs deterministically, enforces fail-closed expiring Ed25519 DSSE waivers,
 * and emits offline-verifiable Ed25519 DSSE v1 in-toto attestations with O_NOFOLLOW file I/O.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { validateSarif210 } = require('./sarif-validator');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const SCHEMA_VERSION = '1.0.0';
const SARIF_GATE_PREDICATE_TYPE = 'https://gatetest.io/attestations/sarif-policy-gate/v1';
const WAIVER_BUNDLE_PREDICATE_TYPE = 'https://gatetest.io/attestations/sarif-waiver-bundle/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_READ_BYTES = 32 * 1024 * 1024;
const LEVEL_RANK = Object.freeze({ error: 0, warning: 1, note: 2, none: 3 });
const VALID_LEVELS = new Set(Object.keys(LEVEL_RANK));
const VALID_VERDICTS = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const strTrim = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
const escMd = (v) => String(v === undefined || v === null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const safeHexEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
};
const normalizeArtifactPath = (raw) => {
  if (typeof raw !== 'string') return '';
  let out = raw.trim().replace(/\\/g, '/');
  while (out.startsWith('./')) out = out.slice(2);
  return out;
};
const computeSarifFingerprint = (ruleId, file, line) => sha256Hex(`${ruleId}|${file}|${Number.isInteger(line) && line >= 1 ? String(line) : ''}`);

function readFileAtomicNoFollow(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return { ok: false, code: 'INVALID_PATH', reason: 'File path must be a non-empty string without null bytes' };
  const resolved = path.resolve(filePath.trim());
  let fd;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOT_REGULAR_FILE', reason: `Not a regular file: ${filePath}` };
    if (st.size > MAX_READ_BYTES) return { ok: false, code: 'FILE_TOO_LARGE', reason: `File exceeds ${MAX_READ_BYTES} byte limit: ${filePath}` };
    return { ok: true, path: resolved, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    const code = err && err.code ? err.code : 'IO_ERROR';
    if (code === 'ELOOP' || code === 'EMLINK') return { ok: false, code: 'SYMLINK_REFUSED', reason: `Symlink refused via O_NOFOLLOW: ${filePath}` };
    return { ok: false, code, reason: `Failed to read ${filePath}: ${err && err.message ? err.message : code}` };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function writeFileAtomicNoFollow(outPath, content) {
  if (typeof outPath !== 'string' || !outPath.trim() || outPath.includes('\0')) { const e = new Error('Output path must be a non-empty string without null bytes'); e.code = 'INVALID_PATH'; throw e; }
  const resolved = path.resolve(outPath.trim());
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const target = path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved));
  const payload = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  let fd;
  try {
    fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | O_NOFOLLOW, 0o644);
    if (!fs.fstatSync(fd).isFile()) { const e = new Error(`Refusing non-regular output target: ${outPath}`); e.code = 'NOT_REGULAR_FILE'; throw e; }
    fs.ftruncateSync(fd, 0);
    for (let off = 0; off < payload.length; off += fs.writeSync(fd, payload, off, payload.length - off)) { /* write loop */ }
    fs.fsyncSync(fd);
    return target;
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) { const e = new Error(`Symlink output target refused via O_NOFOLLOW: ${outPath}`); e.code = 'SYMLINK_REFUSED'; throw e; }
    throw err;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function signDsseStatement(statement, privateKeyPem) {
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyRawDsse(envelope, publicKeyPem) {
  const fail = (reason, status = 'INVALID') => ({ ok: false, status, reason });
  if (!isPlainObj(envelope)) return fail('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return fail('No trusted Ed25519 public key provided', 'NOT CHECKED');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or not canonical base64');
  if (!Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('DSSE envelope missing signatures');
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const matching = envelope.signatures.filter((s) => isPlainObj(s) && safeHexEqual(s.keyid, expectedKeyId));
  if (!matching.length) return fail(`DSSE keyid mismatch for trusted public key "${expectedKeyId}"`);
  const pae = dssePae(envelope.payloadType, payloadBuf);
  if (!matching.some((e) => { const b = decodeStrictBase64(e.sig); return Boolean(b && b.length === 64 && crypto.verify(null, pae, pubKey, b)); })) return fail('DSSE Ed25519 signature verification failed');
  try { return { ok: true, keyId: expectedKeyId, payload: JSON.parse(payloadBuf.toString('utf8')) }; }
  catch (err) { return fail(`Decoded DSSE payload is invalid JSON: ${err.message}`); }
}

function signWaiverBundle(waivers, privateKeyPem, opts = {}) {
  if (!Array.isArray(waivers)) throw new TypeError('waivers must be an array');
  const waiversSha256 = sha256Hex(canonicalJson(waivers));
  return signDsseStatement({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: strTrim(opts.subject) || 'sarif-waiver-bundle', digest: { sha256: waiversSha256 } }], predicateType: WAIVER_BUNDLE_PREDICATE_TYPE, predicate: { schemaVersion: SCHEMA_VERSION, issuedAt: opts.issuedAt || null, waiversSha256, waivers } }, privateKeyPem);
}

function verifyWaiverBundleDsse(envelope, publicKeyPem) {
  const verified = verifyRawDsse(envelope, publicKeyPem);
  if (!verified.ok) return verified;
  const body = verified.payload;
  if (isPlainObj(body) && body._type === IN_TOTO_STATEMENT_TYPE && body.predicateType === WAIVER_BUNDLE_PREDICATE_TYPE) {
    const pred = body.predicate; const sub = Array.isArray(body.subject) ? body.subject[0] : null;
    if (!isPlainObj(pred) || !Array.isArray(pred.waivers) || !sub || !sub.digest) return { ok: false, status: 'INVALID', reason: 'Signed waiver statement missing waivers or subject digest' };
    const actualSha = sha256Hex(canonicalJson(pred.waivers));
    if (!safeHexEqual(actualSha, pred.waiversSha256) || !safeHexEqual(actualSha, sub.digest.sha256)) return { ok: false, status: 'INVALID', reason: 'Signed waiver bundle digest mismatch' };
    return { ok: true, status: 'VERIFIED', keyId: verified.keyId, waivers: pred.waivers };
  }
  const waivers = isPlainObj(body) && Array.isArray(body.waivers) ? body.waivers : (Array.isArray(body) ? body : null);
  return waivers ? { ok: true, status: 'VERIFIED', keyId: verified.keyId, waivers } : { ok: false, status: 'INVALID', reason: 'Decoded DSSE waiver bundle does not contain a waivers array' };
}

function validateWaiverEntry(w, nowMs) {
  if (!isPlainObj(w)) return { ok: false, reason: 'Waiver entry must be a plain object' };
  const ruleId = strTrim(w.ruleId); const reason = strTrim(w.reason); const approvedBy = strTrim(w.approvedBy); const expiresAtIso = strTrim(w.expiresAtIso);
  const file = w.file === undefined || w.file === null ? null : normalizeArtifactPath(String(w.file));
  if (!ruleId || !reason || !approvedBy || !expiresAtIso) return { ok: false, reason: `Waiver for ${ruleId || 'unknown'} missing ruleId, reason, approvedBy, or expiresAtIso` };
  const expMs = Date.parse(expiresAtIso);
  if (Number.isNaN(expMs) || Number.isNaN(nowMs) || expMs <= nowMs) return { ok: false, reason: `Waiver for ${ruleId} expired or has invalid expiresAtIso (${expiresAtIso})` };
  if (w.file !== undefined && w.file !== null && !file) return { ok: false, reason: `Waiver for ${ruleId} has empty file filter` };
  return { ok: true, waiver: { ruleId, file, reason, approvedBy, expiresAtIso } };
}

function resolveCandidateWaivers(opts, refusedWaivers) {
  const isDsse = (v) => isPlainObj(v) && typeof v.payloadType === 'string' && Array.isArray(v.signatures);
  const envelope = opts.waiversEnvelope || (isDsse(opts.waivers) ? opts.waivers : null);
  if (envelope) {
    if (!opts.waiverPublicKeyPem) { refusedWaivers.push({ waiver: null, reason: 'Signed waiver envelope provided without trusted waiverPublicKeyPem' }); return { waivers: [], waiverSignatureValid: false, waiverKeyId: null }; }
    const ver = verifyWaiverBundleDsse(envelope, opts.waiverPublicKeyPem);
    if (!ver.ok) { refusedWaivers.push({ waiver: null, reason: `Signed waiver bundle rejected: ${ver.reason}` }); return { waivers: [], waiverSignatureValid: false, waiverKeyId: null }; }
    return { waivers: ver.waivers, waiverSignatureValid: true, waiverKeyId: ver.keyId };
  }
  if (opts.waiverPublicKeyPem && opts.waivers !== undefined && opts.waivers !== null) { refusedWaivers.push({ waiver: null, reason: 'waiverPublicKeyPem requires a signed DSSE waiver envelope; unsigned waivers refused' }); return { waivers: [], waiverSignatureValid: false, waiverKeyId: null }; }
  if (opts.waivers === undefined || opts.waivers === null) return { waivers: [], waiverSignatureValid: null, waiverKeyId: null };
  if (!Array.isArray(opts.waivers)) { refusedWaivers.push({ waiver: opts.waivers, reason: 'waivers must be an array or signed DSSE envelope' }); return { waivers: [], waiverSignatureValid: null, waiverKeyId: null }; }
  return { waivers: opts.waivers, waiverSignatureValid: null, waiverKeyId: null };
}

function extractDeduplicatedFindings(sarifDocs) {
  const notChecked = []; const tools = new Set(); const byFp = new Map();
  let validRunCount = 0; let rawFindingCount = 0;
  if (!Array.isArray(sarifDocs)) { notChecked.push({ source: 'sarifDocs', reason: 'sarifDocs must be an array of SARIF 2.1.0 logs' }); return { validRunCount, rawFindingCount, tools: [], findings: [], notChecked }; }
  sarifDocs.forEach((entry, idx) => {
    const isWrap = isPlainObj(entry) && ('doc' in entry || 'sarif' in entry);
    const rawDoc = isWrap ? (entry.doc !== undefined ? entry.doc : entry.sarif) : entry;
    const label = isWrap && strTrim(entry.source || entry.label) ? strTrim(entry.source || entry.label) : `sarif[${idx}]`;
    let parsed = rawDoc;
    if (typeof rawDoc === 'string') { try { parsed = JSON.parse(rawDoc); } catch (err) { notChecked.push({ source: label, reason: `Invalid SARIF JSON: ${err.message}` }); return; } }
    const validation = validateSarif210(parsed);
    if (!validation.ok) { notChecked.push({ source: label, reason: validation.errors.join('; ') }); return; }
    for (const run of parsed.runs) {
      validRunCount += 1; const toolName = String(run.tool.driver.name).trim(); tools.add(toolName);
      for (const res of run.results || []) {
        rawFindingCount += 1;
        const phys = (res.locations && res.locations[0] && res.locations[0].physicalLocation) || {};
        const file = normalizeArtifactPath(phys.artifactLocation && phys.artifactLocation.uri);
        const line = phys.region && Number.isInteger(phys.region.startLine) ? phys.region.startLine : null;
        const ruleId = String(res.ruleId).trim(); const level = VALID_LEVELS.has(res.level) ? res.level : 'warning';
        const fp = computeSarifFingerprint(ruleId, file, line); const existing = byFp.get(fp);
        if (existing) {
          if (!existing.tools.includes(toolName)) existing.tools.push(toolName);
          if (LEVEL_RANK[level] < LEVEL_RANK[existing.level]) existing.level = level;
        } else byFp.set(fp, { fingerprint: fp, toolName, tools: [toolName], ruleId, level, file, line, message: String(res.message.text).trim() });
      }
    }
  });
  const findings = [...byFp.values()].map((f) => { const t = [...f.tools].sort(cmpStr); return { ...f, toolName: t[0], tools: t }; })
    .sort((a, b) => (LEVEL_RANK[a.level] - LEVEL_RANK[b.level]) || cmpStr(a.file, b.file) || ((a.line || 0) - (b.line || 0)) || cmpStr(a.ruleId, b.ruleId) || cmpStr(a.fingerprint, b.fingerprint));
  return { validRunCount, rawFindingCount, tools: [...tools].sort(cmpStr), findings, notChecked };
}

function renderGateMarkdown(res) {
  const s = res.summary;
  const lines = [
    '# Sovereign SARIF Policy Gate Report', '', '| Field | Value |', '| --- | --- |',
    `| Verdict | **${escMd(res.verdict)}** |`, `| Exit Code | \`${res.exitCode}\` |`, `| Tools | ${escMd(res.tools.join(', ') || 'none')} |`,
    `| Valid Runs / Blocking | ${s.validRunCount} / ${s.blockingCount} |`, `| Applied / Refused Waivers | ${s.appliedWaiverCount} / ${s.refusedWaiverCount} |`, `| Gate Digest | \`${res.gateDigestSha256}\` |`, '',
  ];
  if (res.activeFindings.length) lines.push('## Active Findings', '', '| Level | Tool | Rule | Location | Message |', '| --- | --- | --- | --- | --- |', ...res.activeFindings.map((f) => `| ${escMd(f.level)} | ${escMd(f.tools.join(', '))} | \`${escMd(f.ruleId)}\` | \`${escMd(f.line ? `${f.file}:${f.line}` : f.file)}\` | ${escMd(f.message)} |`), '');
  if (res.refusedWaivers.length) lines.push('## Refused Waivers', '', ...res.refusedWaivers.map((rw) => `- ${escMd(rw.reason)}`), '');
  if (res.notChecked.length) lines.push('## NOT CHECKED Disclosures', '', ...res.notChecked.map((nc) => `- **${escMd(nc.source)}**: ${escMd(nc.reason)}`), '');
  return lines.join('\n');
}

function evaluateSarifPolicyGate(sarifDocs, opts = {}) {
  const options = isPlainObj(opts) ? opts : {};
  const nowIso = strTrim(options.nowIso) || new Date().toISOString(); const nowMs = Date.parse(nowIso);
  const rawLevels = Array.isArray(options.failOnLevels) && options.failOnLevels.length ? options.failOnLevels : ['error'];
  const failOnLevels = [...new Set(rawLevels.map((l) => strTrim(l).toLowerCase()).filter((l) => VALID_LEVELS.has(l)))];
  const failOnSet = new Set(failOnLevels.length ? failOnLevels : ['error']);
  const maxWarnings = Number.isInteger(options.maxWarnings) && options.maxWarnings >= 0 ? options.maxWarnings : null;
  const extracted = extractDeduplicatedFindings(sarifDocs);
  const notChecked = [...extracted.notChecked, ...(Array.isArray(options.extraNotChecked) ? options.extraNotChecked : [])];
  const refusedWaivers = []; const waiverRes = resolveCandidateWaivers(options, refusedWaivers); const validWaivers = [];
  for (const w of waiverRes.waivers) { const c = validateWaiverEntry(w, nowMs); if (c.ok) validWaivers.push({ ...c.waiver, matchedFingerprints: [] }); else refusedWaivers.push({ waiver: w, reason: c.reason }); }
  const activeFindings = []; const waivedFindings = [];
  for (const f of extracted.findings) {
    const m = validWaivers.find((w) => w.ruleId === f.ruleId && (!w.file || w.file === f.file));
    if (m) { m.matchedFingerprints.push(f.fingerprint); waivedFindings.push({ ...f, waivedBy: { approvedBy: m.approvedBy, expiresAtIso: m.expiresAtIso, reason: m.reason } }); }
    else activeFindings.push(f);
  }
  const appliedWaivers = validWaivers.filter((w) => w.matchedFingerprints.length > 0);
  const blockingFindings = activeFindings.filter((f) => failOnSet.has(f.level));
  const warningCount = activeFindings.filter((f) => f.level === 'warning').length;
  let verdict = 'PASSED'; let exitCode = 0;
  if (extracted.validRunCount === 0 || options.symlinkRefused === true) { verdict = 'NOT CHECKED'; exitCode = 2; }
  else if (waiverRes.waiverSignatureValid === false || blockingFindings.length > 0 || (maxWarnings !== null && warningCount > maxWarnings)) { verdict = 'BLOCKED'; exitCode = 1; }
  else if (notChecked.length > 0) { verdict = 'NOT CHECKED'; exitCode = 2; }
  else if (activeFindings.length > 0 || appliedWaivers.length > 0) { verdict = 'ADVISORY'; exitCode = 0; }
  const policy = { failOnLevels: [...failOnSet], maxWarnings };
  const summary = { validRunCount: extracted.validRunCount, rawFindingCount: extracted.rawFindingCount, deduplicatedCount: extracted.rawFindingCount - extracted.findings.length, findingCount: extracted.findings.length, activeCount: activeFindings.length, blockingCount: blockingFindings.length, warningCount, waivedCount: waivedFindings.length, appliedWaiverCount: appliedWaivers.length, refusedWaiverCount: refusedWaivers.length, notCheckedCount: notChecked.length };
  const digestBody = { schemaVersion: SCHEMA_VERSION, verdict, exitCode, tools: extracted.tools, policy, waiverSignatureValid: waiverRes.waiverSignatureValid, summary, findings: extracted.findings, activeFindings, waivedFindings, appliedWaivers, refusedWaivers, notChecked };
  const gateDigestSha256 = sha256Hex(canonicalJson(digestBody));
  const result = { ...digestBody, evaluatedAt: nowIso, waiverKeyId: waiverRes.waiverKeyId, gateDigestSha256, markdownReport: '', dsse: null };
  result.markdownReport = renderGateMarkdown(result);
  if (options.privateKeyPem) result.dsse = signDsseStatement({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: strTrim(options.subject) || 'sarif-policy-gate', digest: { sha256: gateDigestSha256 } }], predicateType: SARIF_GATE_PREDICATE_TYPE, predicate: { schemaVersion: SCHEMA_VERSION, evaluatedAt: nowIso, verdict, exitCode, gateDigestSha256, tools: extracted.tools, policy, waiverSignatureValid: waiverRes.waiverSignatureValid, summary, activeFindings, appliedWaivers, refusedWaivers, notChecked } }, options.privateKeyPem);
  return result;
}

function evaluateSarifFiles(sarifPaths, opts = {}) {
  const options = isPlainObj(opts) ? { ...opts } : {};
  const extraNotChecked = []; const docs = []; let symlinkRefused = false;
  if (!Array.isArray(sarifPaths) || !sarifPaths.length) extraNotChecked.push({ source: 'sarifPaths', reason: 'No SARIF file paths supplied' });
  else for (const filePath of sarifPaths) {
    const r = readFileAtomicNoFollow(filePath);
    if (!r.ok) { if (r.code === 'SYMLINK_REFUSED') symlinkRefused = true; extraNotChecked.push({ source: String(filePath), reason: r.reason }); }
    else docs.push({ source: String(filePath), doc: r.content });
  }
  if (options.waiversPath) {
    const wr = readFileAtomicNoFollow(options.waiversPath);
    if (!wr.ok) { if (wr.code === 'SYMLINK_REFUSED') symlinkRefused = true; extraNotChecked.push({ source: String(options.waiversPath), reason: wr.reason }); }
    else {
      try {
        const p = JSON.parse(wr.content);
        if (isPlainObj(p) && typeof p.payloadType === 'string' && Array.isArray(p.signatures)) options.waiversEnvelope = p;
        else options.waivers = isPlainObj(p) && Array.isArray(p.waivers) ? p.waivers : p;
      } catch (err) { extraNotChecked.push({ source: String(options.waiversPath), reason: `Invalid waivers JSON: ${err.message}` }); }
    }
  }
  return evaluateSarifPolicyGate(docs, { ...options, extraNotChecked, symlinkRefused });
}

function verifySarifGateDsse(dsseEnvelope, publicKeyPem) {
  const verified = verifyRawDsse(dsseEnvelope, publicKeyPem);
  if (!verified.ok) return verified;
  const stmt = verified.payload;
  if (!isPlainObj(stmt) || stmt._type !== IN_TOTO_STATEMENT_TYPE || stmt.predicateType !== SARIF_GATE_PREDICATE_TYPE) return { ok: false, status: 'INVALID', reason: 'DSSE statement _type or predicateType mismatch' };
  const pred = stmt.predicate; const sub = Array.isArray(stmt.subject) ? stmt.subject[0] : null;
  if (!isPlainObj(pred) || !sub || !sub.digest || !VALID_VERDICTS.has(pred.verdict) || !isPlainObj(pred.summary)) return { ok: false, status: 'INVALID', reason: 'DSSE statement missing valid predicate, verdict, or subject digest' };
  if (!safeHexEqual(pred.gateDigestSha256, sub.digest.sha256)) return { ok: false, status: 'INVALID', reason: 'SARIF gate digest mismatch between subject and predicate' };
  if (pred.verdict === 'PASSED' && (pred.summary.validRunCount === 0 || pred.summary.blockingCount > 0 || pred.summary.appliedWaiverCount > 0 || pred.waiverSignatureValid === false || pred.summary.notCheckedCount > 0)) return { ok: false, status: 'INVALID', reason: 'Honesty violation: PASSED attestation cannot have 0 runs, blocking findings, waivers, or notChecked items' };
  return { ok: true, status: 'VERIFIED', keyId: verified.keyId, predicateType: stmt.predicateType, verdict: pred.verdict, exitCode: pred.exitCode, gateDigestSha256: pred.gateDigestSha256, statement: stmt, predicate: pred };
}

module.exports = {
  SCHEMA_VERSION, SARIF_GATE_PREDICATE_TYPE, WAIVER_BUNDLE_PREDICATE_TYPE, computeSarifFingerprint,
  readFileAtomicNoFollow, writeFileAtomicNoFollow, signWaiverBundle, verifyWaiverBundleDsse,
  evaluateSarifPolicyGate, evaluateSarifFiles, verifySarifGateDsse,
};
