'use strict';

/** Offline Zero-Egress Enterprise Multi-Repo Fleet Posture Rollup & CSP-Locked HTML Heat-Map Generator. */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const { isExcludedDir } = require('./walk-excludes');
const PKG_VERSION = require('../../package.json').version;

const FLEET_ROLLUP_PREDICATE_TYPE = 'https://gatetest.io/attestations/fleet-posture-rollup/v1';
const FLEET_HTML_CSP = "default-src 'none'; style-src 'unsafe-inline';";
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const MAX_WALK_DEPTH = 4;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const VALID_STATUSES = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const STATUS_MAP = { PASSED: 'PASSED', PASS: 'PASSED', BLOCKED: 'BLOCKED', FAILED: 'BLOCKED', FAIL: 'BLOCKED', ADVISORY: 'ADVISORY', WARN: 'ADVISORY', WARNING: 'ADVISORY', 'NOT CHECKED': 'NOT CHECKED', INCOMPLETE: 'NOT CHECKED' };
const SEV_MAP = { BLOCKED: 'BLOCKED', ERROR: 'BLOCKED', CRITICAL: 'BLOCKED', HIGH: 'BLOCKED', FAIL: 'BLOCKED', ADVISORY: 'ADVISORY', WARNING: 'ADVISORY', WARN: 'ADVISORY', MEDIUM: 'ADVISORY', LOW: 'ADVISORY', NOTE: 'ADVISORY' };

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const isWithinRoot = (root, cand) => { const r = path.relative(root, cand); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const closeSafe = (fd) => { try { fs.closeSync(fd); } catch (err) { return err.code || 'CLOSE_ERR'; } return null; };
const safeHexEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a.toLowerCase(), 'utf8'), Buffer.from(b.toLowerCase(), 'utf8'));
const decodeStrictBase64 = (v) => { if (typeof v !== 'string' || !v.length || v.length % 4 !== 0 || !STRICT_B64_RE.test(v)) return null; const b = Buffer.from(v, 'base64'); return b.toString('base64') === v ? b : null; };
const escapeHtml = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const stripSchemes = (v) => String(v == null ? '' : v).replace(/https?:\/\//gi, '');
const mdCell = (v) => String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
const isReportFileName = (n) => n.endsWith('.json') || n.endsWith('.sarif');
const unitIdFromFile = (n) => n.replace(/\.(?:dsse\.json|sarif\.json|sarif|json)$/i, '') || n;
const scoreToGrade = (s) => (s === null ? 'N/A' : (s >= 90 ? 'A' : (s >= 80 ? 'B' : (s >= 70 ? 'C' : (s >= 60 ? 'D' : 'F')))));
const normalizeStatus = (raw) => STATUS_MAP[String(raw || '').trim().toUpperCase().replace(/_/g, ' ')] || null;
const normalizeSeverity = (raw) => SEV_MAP[String(raw || '').trim().toUpperCase()] || null;

function readRegularFileAtomic(filePath, maxBytes = MAX_REPORT_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return { ok: false, code: 'invalid-path', reason: 'Empty or invalid path' };
  let fd;
  try { fd = fs.openSync(path.resolve(filePath), fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    const code = err && (err.code === 'ELOOP' || err.code === 'EMLINK') ? 'symlink-refused' : (err && err.code === 'ENOENT' ? 'file-not-found' : 'file-unreadable');
    return { ok: false, code, reason: `${code}: ${filePath}` };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'not-regular-file', reason: `Not a regular file: ${filePath}` };
    if (st.size > maxBytes) return { ok: false, code: 'file-too-large', reason: `File exceeds ${maxBytes} bytes: ${filePath}` };
    return { ok: true, buffer: fs.readFileSync(fd), bytes: st.size };
  } catch (err) { return { ok: false, code: 'file-unreadable', reason: `Cannot read ${filePath}: ${err.code || err.message}` }; }
  finally { closeSafe(fd); }
}

function writeFileAtomic(outPath, text) {
  const abs = path.resolve(outPath);
  try { if (fs.lstatSync(abs).isSymbolicLink()) { const e = new Error(`Refusing to overwrite symlink: ${outPath}`); e.code = 'ELOOP'; throw e; } }
  catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, text, 'utf8'); fs.closeSync(fd); fd = undefined; fs.renameSync(tmp, abs);
    return abs;
  } catch (err) {
    if (fd !== undefined) closeSafe(fd);
    try { fs.rmSync(tmp, { force: true }); } catch (rmErr) { err.cleanupError = rmErr.code; }
    throw err;
  }
}

function parsePublicKey(publicKeyPem) {
  try {
    const pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return { ok: false, reason: `Public key must be ed25519, got "${pubKey.asymmetricKeyType}"` };
    return { ok: true, pubKey, keyId: keyIdForPublicKey(pubKey) };
  } catch (err) { return { ok: false, reason: `Invalid public key PEM: ${err.message}` }; }
}

function verifyDsseEd25519(envelope, parsedKey) {
  if (!envelope || typeof envelope !== 'object' || typeof envelope.payloadType !== 'string' || !envelope.payloadType) return { ok: false, reason: 'DSSE envelope missing payloadType' };
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return { ok: false, reason: 'DSSE envelope contains no signatures' };
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return { ok: false, reason: 'DSSE payload is not valid canonical base64' };
  const pae = dssePae(envelope.payloadType, payloadBuf);
  for (const s of envelope.signatures) {
    if (!s || typeof s !== 'object') continue;
    if (typeof s.keyid === 'string' && s.keyid.trim() && !safeHexEqual(s.keyid.trim(), parsedKey.keyId)) continue;
    const sigBuf = decodeStrictBase64(s.sig);
    if (sigBuf && sigBuf.length === 64 && crypto.verify(null, pae, parsedKey.pubKey, sigBuf)) return { ok: true, keyId: parsedKey.keyId, payloadBuf };
  }
  return { ok: false, reason: 'Ed25519 DSSE PAE signature verification failed against trusted public key' };
}

function extractReportData(doc, relPath) {
  const findings = []; let declaredStatus = null; let blockers = 0; let advisories = 0; let notCheckedCount = 0;
  const t = (doc && doc._type === IN_TOTO_STATEMENT_TYPE && doc.predicate && typeof doc.predicate === 'object') ? doc.predicate : doc;
  if (!t || typeof t !== 'object' || Array.isArray(t)) return { valid: false, reason: 'Report payload is not a JSON object' };
  const h = t.honesty;
  if (h && (h.nothingChecked === true || h.reportOnly === true || h.budgetLimited === true || h.interrupted)) declaredStatus = 'NOT CHECKED';
  const exp = normalizeStatus(t.verdict || t.gateStatus || t.status || (t.gatetest && t.gatetest.gateStatus));
  // Rule: unrecognised JSON never counts as clean. Require a known verdict, a findings list/summary, or non-empty runs/results.
  const recognised = Boolean(exp) || Array.isArray(t.findings) || (t.findings && typeof t.findings === 'object')
    || (Array.isArray(t.runs) && t.runs.length > 0) || (Array.isArray(t.results) && t.results.length > 0);
  if (!recognised) return { valid: false, reason: 'unrecognised-report-shape: no verdict, findings, runs or results' };
  if (exp === 'NOT CHECKED') declaredStatus = 'NOT CHECKED';
  else if (!declaredStatus && exp) declaredStatus = exp;
  if (Array.isArray(t.notChecked) && t.notChecked.length > 0) notCheckedCount += t.notChecked.length;

  const push = (ruleId, sev) => {
    const norm = normalizeSeverity(sev);
    if (!norm) return;
    findings.push({ ruleId: typeof ruleId === 'string' && ruleId.trim() ? ruleId.trim() : 'unspecified-rule', severity: norm, file: relPath });
    if (norm === 'BLOCKED') blockers += 1; else advisories += 1;
  };
  if (Array.isArray(t.findings)) {
    for (const f of t.findings) { if (f && typeof f === 'object' && !f.suppressed && f.passed !== true) push(f.ruleId || f.rule || f.name || f.id, f.severity || f.level || 'ADVISORY'); }
  } else if (t.findings && typeof t.findings === 'object') { blockers += Number(t.findings.blocking) || 0; advisories += Number(t.findings.warnings) || 0; }
  for (const mod of Array.isArray(t.results) ? t.results : []) {
    for (const c of (mod && Array.isArray(mod.checks) ? mod.checks : [])) {
      if (c && !c.passed && !c.suppressed) push(c.ruleId || (mod.module && c.name ? `${mod.module}:${c.name}` : c.name), c.severity || 'ADVISORY');
    }
  }
  for (const run of Array.isArray(t.runs) ? t.runs : []) {
    for (const r of (run && Array.isArray(run.results) ? run.results : [])) { if (r && typeof r === 'object') push(r.ruleId, (r.properties && r.properties.severity) || r.level || 'warning'); }
  }
  return { valid: true, declaredStatus, findings, blockers, advisories, notCheckedCount };
}

function collectUnitFiles(dirPath, rootReal, depth, files, refusals) {
  let entries;
  try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); }
  catch (err) { refusals.push({ path: path.relative(rootReal, dirPath) || '.', reason: `dir-unreadable:${err.code || err.message}` }); return; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const full = path.join(dirPath, e.name);
    const rel = path.relative(rootReal, full).split(path.sep).join('/');
    let st;
    try { st = fs.lstatSync(full); } catch (err) { refusals.push({ path: rel, reason: `stat-failed:${err.code || err.message}` }); continue; }
    if (st.isSymbolicLink()) { refusals.push({ path: rel, reason: 'symlink-refused' }); continue; }
    if (st.isDirectory()) {
      if (isExcludedDir(e.name) || depth >= MAX_WALK_DEPTH) continue;
      let realSub;
      try { realSub = fs.realpathSync(full); } catch (err) { refusals.push({ path: rel, reason: `realpath-failed:${err.code || err.message}` }); continue; }
      if (!isWithinRoot(rootReal, realSub)) { refusals.push({ path: rel, reason: 'path-traversal' }); continue; }
      collectUnitFiles(realSub, rootReal, depth + 1, files, refusals);
    } else if (st.isFile() && isReportFileName(e.name)) files.push({ full, rel });
  }
}

function evaluateUnit(unitId, files, refusals, parsedKey) {
  let reportsCount = 0; let envelopesCount = 0; let verifiedEnvelopes = 0; let invalidEnvelopes = 0; let unverifiedEnvelopes = 0;
  let blockers = 0; let advisories = 0; let notCheckedCount = refusals.length;
  let sawBlocked = false; let sawAdvisory = false; let sawNotChecked = false;
  const findings = []; const ruleSet = new Set();
  const failFile = (rel, reason) => { refusals.push({ path: rel, reason }); notCheckedCount += 1; };
  for (const { full, rel } of files) {
    const r = readRegularFileAtomic(full);
    if (!r.ok) { failFile(rel, `${r.code}:${r.reason}`); continue; }
    let doc;
    try { doc = JSON.parse(r.buffer.toString('utf8')); } catch (err) { failFile(rel, `invalid-json:${err.message}`); continue; }
    reportsCount += 1;
    if (doc && typeof doc === 'object' && typeof doc.payloadType === 'string' && typeof doc.payload === 'string' && Array.isArray(doc.signatures)) {
      envelopesCount += 1;
      let payloadBuf;
      if (parsedKey) {
        const sigRes = verifyDsseEd25519(doc, parsedKey);
        if (!sigRes.ok) {
          invalidEnvelopes += 1; blockers += 1; sawBlocked = true;
          findings.push({ ruleId: 'fleet-envelope-signature-invalid', severity: 'BLOCKED', file: rel, message: sigRes.reason });
          ruleSet.add('fleet-envelope-signature-invalid'); continue;
        }
        verifiedEnvelopes += 1; payloadBuf = sigRes.payloadBuf;
      } else {
        payloadBuf = decodeStrictBase64(doc.payload);
        if (!payloadBuf) { failFile(rel, 'invalid-dsse-payload-base64'); continue; }
        unverifiedEnvelopes += 1; failFile(rel, 'dsse-envelope-unverified: no public key given, signature not checked');
      }
      try { doc = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { failFile(rel, `invalid-dsse-json:${err.message}`); continue; }
    }
    const ex = extractReportData(doc, rel);
    if (!ex.valid) { failFile(rel, ex.reason); continue; }
    blockers += ex.blockers; advisories += ex.advisories; notCheckedCount += ex.notCheckedCount;
    if (ex.declaredStatus === 'BLOCKED') sawBlocked = true;
    else if (ex.declaredStatus === 'NOT CHECKED') sawNotChecked = true;
    else if (ex.declaredStatus === 'ADVISORY') sawAdvisory = true;
    for (const f of ex.findings) { findings.push(f); ruleSet.add(f.ruleId); }
  }
  const status = (reportsCount === 0 && invalidEnvelopes === 0) ? 'NOT CHECKED'
    : (blockers > 0 || invalidEnvelopes > 0 || sawBlocked ? 'BLOCKED' : (notCheckedCount > 0 || sawNotChecked ? 'NOT CHECKED' : (advisories > 0 || sawAdvisory ? 'ADVISORY' : 'PASSED')));
  const rawScore = Math.max(0, Math.min(100, 100 - (blockers * 35) - (advisories * 5)));
  const score = status === 'NOT CHECKED' ? null : (status === 'BLOCKED' ? Math.min(rawScore, 69) : rawScore);
  return { id: unitId, status, score, grade: scoreToGrade(score), reportsCount, envelopesCount, verifiedEnvelopes, unverifiedEnvelopes, invalidEnvelopes, blockers, advisories, notCheckedCount, ruleIds: [...ruleSet].sort(), findings };
}

function computeSystemicRules(units) {
  const map = new Map();
  for (const u of units) {
    const perUnit = new Map();
    for (const f of u.findings) {
      const c = perUnit.get(f.ruleId) || { total: 0, blocking: 0, advisory: 0 };
      c.total += 1; if (f.severity === 'BLOCKED') c.blocking += 1; else c.advisory += 1;
      perUnit.set(f.ruleId, c);
    }
    for (const [ruleId, c] of perUnit.entries()) {
      const e = map.get(ruleId) || { ruleId, unitCount: 0, totalFindings: 0, blockingCount: 0, advisoryCount: 0, units: [] };
      e.unitCount += 1; e.totalFindings += c.total; e.blockingCount += c.blocking; e.advisoryCount += c.advisory; e.units.push(u.id); map.set(ruleId, e);
    }
  }
  return [...map.values()].filter((r) => r.unitCount >= 2).map((r) => ({ ...r, units: r.units.sort() })).sort((a, b) => (b.unitCount - a.unitCount) || a.ruleId.localeCompare(b.ruleId));
}

function finalizeRollup(fleetName, units, notChecked, generatedAt) {
  const totalUnits = units.length;
  const evaluatedUnits = units.filter((u) => u.status !== 'NOT CHECKED').length;
  const [passed, blocked, advisory, notCheckedUnits] = ['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED'].map((s) => units.filter((u) => u.status === s).length);
  const status = totalUnits === 0 ? 'NOT CHECKED' : (blocked > 0 ? 'BLOCKED' : ((notCheckedUnits > 0 || notChecked.length > 0) ? 'NOT CHECKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED')));
  const scores = units.map((u) => u.score).filter((s) => typeof s === 'number');
  const score = scores.length > 0 ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;
  const sum = (fn) => units.reduce((acc, u) => acc + fn(u), 0);
  const summary = { totalUnits, evaluatedUnits, passed, blocked, advisory, notChecked: notCheckedUnits, coveragePct: totalUnits > 0 ? Math.round((evaluatedUnits / totalUnits) * 100) : 0, totalReports: sum((u) => u.reportsCount), verifiedEnvelopes: sum((u) => u.verifiedEnvelopes), invalidEnvelopes: sum((u) => u.invalidEnvelopes), totalBlockers: sum((u) => u.blockers), totalAdvisories: sum((u) => u.advisories), score, grade: scoreToGrade(score) };
  const core = { schemaVersion: 1, fleetName, status, summary, units, systemicRules: computeSystemicRules(units), notChecked };
  return { schema: FLEET_ROLLUP_PREDICATE_TYPE, engineVersion: PKG_VERSION, ...core, evidenceDigestSha256: sha256Hex(canonicalJson(core)), exitCode: status === 'BLOCKED' ? 1 : (status === 'NOT CHECKED' ? 2 : 0), generatedAt: generatedAt || new Date().toISOString() };
}

function rollupFleetPosture(fleetDir, opts = {}) {
  const fleetName = typeof opts.fleetName === 'string' && opts.fleetName.trim() ? opts.fleetName.trim() : (typeof fleetDir === 'string' && fleetDir.trim() ? path.basename(path.resolve(fleetDir)) : 'fleet');
  const abort = (p, reason) => finalizeRollup(fleetName, [], [{ path: p, reason }], opts.generatedAt);
  if (typeof fleetDir !== 'string' || !fleetDir.trim() || fleetDir.includes('\0')) return abort(String(fleetDir || ''), 'invalid-fleet-dir');
  let parsedKey = null;
  if (opts.publicKeyPem) { const k = parsePublicKey(opts.publicKeyPem); if (!k.ok) return abort('publicKeyPem', `invalid-public-key:${k.reason}`); parsedKey = k; }
  const absRoot = path.resolve(fleetDir);
  let rootStat; let rootReal; let entries;
  try { rootStat = fs.lstatSync(absRoot); } catch (err) { return abort(fleetDir, `fleet-dir-unreadable:${err.code || err.message}`); }
  if (rootStat.isSymbolicLink()) return abort(fleetDir, 'symlink-refused');
  if (!rootStat.isDirectory()) return abort(fleetDir, 'not-a-directory');
  try { rootReal = fs.realpathSync(absRoot); entries = fs.readdirSync(rootReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
  catch (err) { return abort(fleetDir, `fleet-dir-unreadable:${err.code || err.message}`); }
  const units = []; const notChecked = [];
  for (const e of entries) {
    const full = path.join(rootReal, e.name);
    let st;
    try { st = fs.lstatSync(full); } catch (err) { notChecked.push({ path: e.name, reason: `stat-failed:${err.code || err.message}` }); continue; }
    if (st.isSymbolicLink()) { notChecked.push({ path: e.name, reason: 'symlink-refused' }); continue; }
    if (st.isDirectory()) {
      if (isExcludedDir(e.name)) continue;
      let subReal;
      try { subReal = fs.realpathSync(full); } catch (err) { notChecked.push({ path: e.name, reason: `realpath-failed:${err.code || err.message}` }); continue; }
      if (!isWithinRoot(rootReal, subReal)) { notChecked.push({ path: e.name, reason: 'path-traversal' }); continue; }
      const files = []; const refusals = []; collectUnitFiles(subReal, rootReal, 1, files, refusals);
      notChecked.push(...refusals); units.push(evaluateUnit(e.name, files, refusals, parsedKey));
    } else if (st.isFile() && isReportFileName(e.name)) {
      const refusals = []; units.push(evaluateUnit(unitIdFromFile(e.name), [{ full, rel: e.name }], refusals, parsedKey)); notChecked.push(...refusals);
    }
  }
  return finalizeRollup(fleetName, units, notChecked, opts.generatedAt);
}

function renderFleetMarkdown(rollup) {
  const s = rollup.summary;
  const unitRows = rollup.units.length === 0 ? '| _None_ | NOT CHECKED | N/A | - | 0 | 0 | 0 |'
    : rollup.units.map((u) => `| ${mdCell(u.id)} | ${u.status} | ${u.grade} | ${u.score === null ? '-' : u.score} | ${u.blockers} | ${u.advisories} | ${u.reportsCount} |`).join('\n');
  const sysRows = rollup.systemicRules.length === 0 ? '- None.' : rollup.systemicRules.map((r) => `- \`${mdCell(r.ruleId)}\`: ${r.unitCount} units (${r.units.map(mdCell).join(', ')}) — ${r.blockingCount} blocking, ${r.advisoryCount} advisory`).join('\n');
  const gapRows = rollup.notChecked.length === 0 ? '- None.' : rollup.notChecked.map((n) => `- \`${mdCell(n.path)}\`: ${mdCell(n.reason)}`).join('\n');
  return [`# Fleet Posture Rollup: ${mdCell(rollup.fleetName)} (${rollup.status})`, `- **Grade / Score:** \`${s.grade}\` (${s.score === null ? 'N/A' : `${s.score}/100`}) | **Coverage:** ${s.coveragePct}% (${s.evaluatedUnits}/${s.totalUnits} units)`, `- **Totals:** ${s.passed} PASSED · ${s.advisory} ADVISORY · ${s.blocked} BLOCKED · ${s.notChecked} NOT CHECKED | ${s.totalBlockers} blockers · ${s.totalAdvisories} advisories`, `- **Evidence SHA-256:** \`${rollup.evidenceDigestSha256}\``, '', '## Fleet Units', '| Unit | Status | Grade | Score | Blockers | Advisories | Reports |', '| --- | --- | --- | --- | --- | --- | --- |', unitRows, '', '## Systemic Rules (2+ Units)', sysRows, '', '## Not Checked / Refused', gapRows, ''].join('\n');
}

function renderFleetHtmlHeatmap(rollup) {
  const s = rollup.summary;
  const cls = (st) => (st === 'PASSED' ? 'p' : (st === 'BLOCKED' ? 'b' : (st === 'ADVISORY' ? 'a' : 'n')));
  const tiles = rollup.units.length === 0 ? '<p class="m">No fleet units evaluated (NOT CHECKED).</p>'
    : rollup.units.map((u) => `<article class="tile ${cls(u.status)}"><div class="u">${escapeHtml(stripSchemes(u.id))}</div><div class="g">${escapeHtml(u.grade)} · ${u.score === null ? 'N/A' : `${u.score}/100`}</div><div class="s">${escapeHtml(u.status)} · ${u.blockers}B / ${u.advisories}A</div></article>`).join('');
  const sysRows = rollup.systemicRules.length === 0 ? '<tr><td colspan="4">None</td></tr>' : rollup.systemicRules.map((r) => `<tr><td><code>${escapeHtml(stripSchemes(r.ruleId))}</code></td><td>${r.unitCount}</td><td>${r.blockingCount}/${r.advisoryCount}</td><td>${escapeHtml(stripSchemes(r.units.join(', ')))}</td></tr>`).join('');
  const gapRows = rollup.notChecked.length === 0 ? '<li>None</li>' : rollup.notChecked.map((n) => `<li><code>${escapeHtml(stripSchemes(n.path))}</code>: ${escapeHtml(stripSchemes(n.reason))}</li>`).join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${FLEET_HTML_CSP}"><title>${escapeHtml(stripSchemes(rollup.fleetName))} Fleet Posture</title><style>body{font-family:system-ui,sans-serif;margin:24px;background:#f8fafc;color:#0f172a}h1{margin:0 0 8px}h2{margin:20px 0 8px;font-size:14px;text-transform:uppercase;color:#334155}.kpi,.grid{display:grid;gap:10px}.kpi{grid-template-columns:repeat(4,1fr);margin:14px 0}.grid{grid-template-columns:repeat(auto-fill,minmax(190px,1fr))}.card,.tile{border:1px solid #cbd5e1;border-radius:8px;padding:10px;background:#fff}.tile.p{border-left:5px solid #15803d;background:#f0fdf4}.tile.a{border-left:5px solid #b45309;background:#fffbeb}.tile.b{border-left:5px solid #b91c1c;background:#fef2f2}.tile.n{border-left:5px solid #475569;background:#f1f5f9}.u{font-weight:700;word-break:break-word}.g{font-size:18px;font-weight:800;margin:4px 0}.s,.m{font-size:12px;color:#475569}table{width:100%;border-collapse:collapse;background:#fff;font-size:12px}th,td{border:1px solid #cbd5e1;padding:6px 8px;text-align:left}th{background:#f1f5f9}code{font-family:monospace}</style></head><body><h1>Fleet Posture: ${escapeHtml(stripSchemes(rollup.fleetName))} (${escapeHtml(rollup.status)})</h1><div class="kpi"><div class="card"><div class="m">Grade / Score</div><div class="g">${escapeHtml(s.grade)} (${s.score === null ? 'N/A' : s.score})</div></div><div class="card"><div class="m">Coverage</div><div class="g">${s.coveragePct}% (${s.evaluatedUnits}/${s.totalUnits})</div></div><div class="card"><div class="m">Blockers / Advisories</div><div class="g">${s.totalBlockers} / ${s.totalAdvisories}</div></div><div class="card"><div class="m">Verified Envelopes</div><div class="g">${s.verifiedEnvelopes}</div></div></div><h2>Unit Heat-Map</h2><section class="grid">${tiles}</section><h2>Systemic Rules (2+ Units)</h2><table><thead><tr><th>Rule</th><th>Units</th><th>B/A</th><th>Affected Units</th></tr></thead><tbody>${sysRows}</tbody></table><h2>Not Checked</h2><ul>${gapRows}</ul><p class="m">Zero-JS Zero-Egress Fleet Rollup · SHA-256: <code>${escapeHtml(rollup.evidenceDigestSha256)}</code></p></body></html>`;
}

function signFleetRollup(rollup, privateKeyPem) {
  if (!rollup || typeof rollup !== 'object' || !VALID_STATUSES.has(rollup.status)) throw new TypeError('Valid fleet rollup object is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: String(rollup.fleetName || 'fleet'), digest: { sha256: rollup.evidenceDigestSha256 } }], predicateType: FLEET_ROLLUP_PREDICATE_TYPE, predicate: rollup }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyFleetRollupEnvelope(envelope, publicKeyPem) {
  const fail = (reason, configError = false) => ({ ok: false, verified: false, configError, reason });
  const keyRes = parsePublicKey(publicKeyPem);
  if (!keyRes.ok) return fail(keyRes.reason, true);
  if (!envelope || typeof envelope !== 'object' || envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail('Invalid DSSE v1 envelope');
  const sigRes = verifyDsseEd25519(envelope, keyRes);
  if (!sigRes.ok) return fail(sigRes.reason);
  let st;
  try { st = JSON.parse(sigRes.payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!st || st._type !== IN_TOTO_STATEMENT_TYPE || st.predicateType !== FLEET_ROLLUP_PREDICATE_TYPE) return fail('Unexpected in-toto statement type or predicateType');
  const p = st.predicate;
  if (!p || !VALID_STATUSES.has(p.status) || !p.summary) return fail('Invalid fleet rollup predicate');
  if (p.status === 'PASSED' && (p.summary.blocked > 0 || p.summary.notChecked > 0 || (Array.isArray(p.notChecked) && p.notChecked.length > 0))) return fail('Honesty violation in attested fleet rollup');
  return { ok: true, verified: true, keyId: sigRes.keyId, status: p.status, evidenceDigestSha256: p.evidenceDigestSha256, statement: st };
}

module.exports = { FLEET_ROLLUP_PREDICATE_TYPE, FLEET_HTML_CSP, readRegularFileAtomic, writeFileAtomic, rollupFleetPosture, renderFleetMarkdown, renderFleetHtmlHeatmap, signFleetRollup, verifyFleetRollupEnvelope };
