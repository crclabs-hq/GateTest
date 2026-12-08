'use strict';

/**
 * Sovereign Enterprise Multi-Tool SARIF 2.1.0 Policy Gate & Expiring Signed Waiver Enforcer.
 * Evaluates SARIF 2.1.0 runs deterministically, enforces fail-closed expiring Ed25519 DSSE waivers,
 * and emits offline-verifiable Ed25519 DSSE v1 in-toto attestations with O_NOFOLLOW file I/O.
 */

const fs = require('fs');
const path = require('path');
const { validateSarif210 } = require('./sarif-validator');
const { canonicalJson, sha256Hex, safeHexEqual, signDsseStatement, verifyDsseStatement } = require('./dsse-envelope');
const { writeFileAtomic } = require('./atomic-write');

const SCHEMA_VERSION = '1.0.0';
const SARIF_GATE_PREDICATE_TYPE = 'https://gatetest.io/attestations/sarif-policy-gate/v1';
const WAIVER_BUNDLE_PREDICATE_TYPE = 'https://gatetest.io/attestations/sarif-waiver-bundle/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_READ_BYTES = 32 * 1024 * 1024;
const LEVEL_RANK = Object.freeze({ error: 0, warning: 1, note: 2, none: 3 });
const VALID_LEVELS = new Set(Object.keys(LEVEL_RANK));
const VALID_VERDICTS = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);

const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const strTrim = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
const escMd = (v) => String(v === undefined || v === null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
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

const writeFileAtomicNoFollow = (outPath, content) => {
  const payload = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  try {
    return writeFileAtomic(typeof outPath === 'string' ? outPath.trim() : outPath, payload, { mode: 0o644, ensureDir: true, label: 'SARIF gate output (O_NOFOLLOW)' });
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'ERR_PATH_ESCAPE')) err.code = 'SYMLINK_REFUSED';
    else if (err && (err.code === 'EISDIR' || err.code === 'ERR_NON_REGULAR_FILE')) err.code = 'NOT_REGULAR_FILE';
    else if (err && err.code === 'EINVAL') err.code = 'INVALID_PATH';
    throw err;
  }
};

function signWaiverBundle(waivers, privateKeyPem, opts = {}) {
  if (!Array.isArray(waivers)) throw new TypeError('waivers must be an array');
  const waiversSha256 = sha256Hex(canonicalJson(waivers));
  const predicate = { schemaVersion: SCHEMA_VERSION, issuedAt: opts.issuedAt || null, waiversSha256, waivers };
  return signDsseStatement(predicate, privateKeyPem, {
    predicateType: WAIVER_BUNDLE_PREDICATE_TYPE,
    keyId: opts.keyId,
    subjects: [{ name: strTrim(opts.subject) || 'sarif-waiver-bundle', digest: { sha256: waiversSha256 } }],
  });
}

function verifyWaiverBundleDsse(envelope, publicKeyPem) {
  const res = verifyDsseStatement(envelope, publicKeyPem, { predicateType: WAIVER_BUNDLE_PREDICATE_TYPE });
  if (!res.ok) return { ok: false, status: res.status === 'not-checked' ? 'NOT CHECKED' : 'INVALID', reason: res.reason };
  const pred = res.predicate; const sub = res.statement.subject[0];
  if (!Array.isArray(pred.waivers) || !sub || !sub.digest) return { ok: false, status: 'INVALID', reason: 'Signed waiver statement missing waivers or subject digest' };
  const actualSha = sha256Hex(canonicalJson(pred.waivers));
  if (!safeHexEqual(actualSha, pred.waiversSha256) || !safeHexEqual(actualSha, sub.digest.sha256)) return { ok: false, status: 'INVALID', reason: 'Signed waiver bundle digest mismatch' };
  return { ok: true, status: 'VERIFIED', keyId: res.keyId, waivers: pred.waivers };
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
  if (options.privateKeyPem) {
    const predicate = { schemaVersion: SCHEMA_VERSION, evaluatedAt: nowIso, verdict, exitCode, gateDigestSha256, tools: extracted.tools, policy, waiverSignatureValid: waiverRes.waiverSignatureValid, summary, activeFindings, appliedWaivers, refusedWaivers, notChecked };
    result.dsse = signDsseStatement(predicate, options.privateKeyPem, {
      predicateType: SARIF_GATE_PREDICATE_TYPE,
      keyId: options.keyId,
      subjects: [{ name: strTrim(options.subject) || 'sarif-policy-gate', digest: { sha256: gateDigestSha256 } }],
    });
  }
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
  const res = verifyDsseStatement(dsseEnvelope, publicKeyPem, { predicateType: SARIF_GATE_PREDICATE_TYPE });
  if (!res.ok) return { ok: false, status: res.status === 'not-checked' ? 'NOT CHECKED' : 'INVALID', reason: res.reason };
  const stmt = res.statement; const pred = res.predicate; const sub = stmt.subject[0];
  if (!sub || !sub.digest || !VALID_VERDICTS.has(pred.verdict) || !isPlainObj(pred.summary)) return { ok: false, status: 'INVALID', reason: 'DSSE statement missing valid predicate, verdict, or subject digest' };
  if (!safeHexEqual(pred.gateDigestSha256, sub.digest.sha256)) return { ok: false, status: 'INVALID', reason: 'SARIF gate digest mismatch between subject and predicate' };
  if (pred.verdict === 'PASSED' && (pred.summary.validRunCount === 0 || pred.summary.blockingCount > 0 || pred.summary.appliedWaiverCount > 0 || pred.waiverSignatureValid === false || pred.summary.notCheckedCount > 0)) return { ok: false, status: 'INVALID', reason: 'Honesty violation: PASSED attestation cannot have 0 runs, blocking findings, waivers, or notChecked items' };
  return { ok: true, status: 'VERIFIED', keyId: res.keyId, predicateType: stmt.predicateType, verdict: pred.verdict, exitCode: pred.exitCode, gateDigestSha256: pred.gateDigestSha256, statement: stmt, predicate: pred };
}

module.exports = {
  SCHEMA_VERSION, SARIF_GATE_PREDICATE_TYPE, WAIVER_BUNDLE_PREDICATE_TYPE, computeSarifFingerprint,
  readFileAtomicNoFollow, writeFileAtomicNoFollow, signWaiverBundle, verifyWaiverBundleDsse,
  evaluateSarifPolicyGate, evaluateSarifFiles, verifySarifGateDsse,
};
