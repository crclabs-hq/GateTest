'use strict';

/** Offline Zero-Egress Air-Gap SBOM + Local Advisory/KEV/EPSS Catalog & VEX Triage Engine (Ed25519 DSSE v1). */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const { isExcludedDir } = require('./walk-excludes');

const KEV_TRIAGE_SCHEMA = 'https://gatetest.io/schemas/offline-kev-triage/v1';
const DEFAULT_MAX_CATALOG_AGE_DAYS = 14;
const HIGH_EPSS_THRESHOLD = 0.7;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MS_PER_DAY = 86_400_000;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const RULE_IDS = Object.freeze({
  ACTIVE_EXPLOIT: 'kev-active-exploit-present',
  HIGH_EPSS: 'kev-high-epss-unpatched',
  STALE_CATALOG: 'kev-stale-offline-catalog',
  UNJUSTIFIED_VEX: 'kev-unjustified-vex-exemption',
  MEDIUM_PENDING: 'kev-medium-advisory-pending',
});

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const failRes = (code, reason) => ({ ok: false, code, reason });
const isWithinRoot = (root, cand) => { const r = path.relative(root, cand); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const closeQuiet = (fd) => { try { fs.closeSync(fd); } catch (err) { return Boolean(err); } return false; };
const safeHexEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a.toLowerCase(), 'utf8'), Buffer.from(b.toLowerCase(), 'utf8'));
const decodeStrictBase64 = (v) => { if (typeof v !== 'string' || !v.length || v.length % 4 !== 0 || !STRICT_B64_RE.test(v)) return null; const b = Buffer.from(v, 'base64'); return b.toString('base64') === v ? b : null; };
const normPkg = (s) => String(s || '').trim().toLowerCase();

function readRegularFileSafe(filePath, opts = {}) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return failRes('invalid-path', 'Empty or invalid file path');
  const absPath = path.resolve(filePath);
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : MAX_FILE_BYTES;
  if (opts.baseDir) {
    let baseReal;
    try { baseReal = fs.realpathSync(path.resolve(opts.baseDir)); } catch (err) { return failRes('base-unreadable', `Base dir unavailable: ${err.code || err.message}`); }
    if (!isWithinRoot(baseReal, absPath)) return failRes('path-traversal', `Path escapes baseDir: ${filePath}`);
    let cur = baseReal;
    for (const seg of path.relative(baseReal, absPath).split(path.sep).filter(Boolean).slice(0, -1)) {
      if (isExcludedDir(seg)) return failRes('excluded-dir', `Excluded directory refused: ${seg}`);
      cur = path.join(cur, seg);
      try { if (fs.lstatSync(cur).isSymbolicLink()) return failRes('symlink-refused', `Symlink dir refused: ${filePath}`); }
      catch (err) { return failRes(err.code === 'ENOENT' ? 'file-not-found' : 'file-unreadable', `Cannot stat parent: ${filePath}`); }
    }
    try { if (!isWithinRoot(baseReal, fs.realpathSync(path.dirname(absPath)))) return failRes('symlink-refused', `Symlink escape refused: ${filePath}`); }
    catch (err) { return failRes(err.code === 'ENOENT' ? 'file-not-found' : 'file-unreadable', `Parent unavailable: ${filePath}`); }
  }
  let lst;
  try { lst = fs.lstatSync(absPath); } catch (err) { return failRes(err.code === 'ENOENT' ? 'file-not-found' : 'file-unreadable', `Cannot stat ${filePath}: ${err.code || err.message}`); }
  if (lst.isSymbolicLink()) return failRes('symlink-refused', `Symlink refused: ${filePath}`);
  if (!lst.isFile()) return failRes('not-regular-file', `Not a regular file: ${filePath}`);
  let fd;
  try { fd = fs.openSync(absPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); } catch (err) {
    return failRes(err && (err.code === 'ELOOP' || err.code === 'EMLINK') ? 'symlink-refused' : (err && err.code === 'ENOENT' ? 'file-not-found' : 'file-unreadable'), `Cannot open ${filePath}: ${err.code || err.message}`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return failRes('not-regular-file', `Not a regular file: ${filePath}`);
    if (st.size === 0) return failRes('empty-file', `File is empty: ${filePath}`);
    if (st.size > maxBytes) return failRes('file-too-large', `File exceeds ${maxBytes} bytes: ${filePath}`);
    const buffer = fs.readFileSync(fd);
    return { ok: true, buffer, bytes: buffer.length, sha256: sha256Hex(buffer) };
  } catch (err) { return failRes('file-unreadable', `Cannot read ${filePath}: ${err.code || err.message}`); }
  finally { closeQuiet(fd); }
}

function writeFileAtomic(outPath, text) {
  const abs = path.resolve(outPath);
  try { if (fs.lstatSync(abs).isSymbolicLink()) throw new Error(`Refusing to overwrite symlink: ${outPath}`); }
  catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
    fs.writeFileSync(fd, text, 'utf8'); fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, abs); return abs;
  } catch (err) {
    if (fd !== undefined) closeQuiet(fd);
    try { fs.rmSync(tmp, { force: true }); } catch (rmErr) { void rmErr; }
    throw err;
  }
}

function parsePurl(purl) {
  if (typeof purl !== 'string' || !purl.startsWith('pkg:')) return null;
  const noQual = purl.split('?')[0].split('#')[0].slice(4);
  const slashIdx = noQual.indexOf('/');
  if (slashIdx <= 0) return null;
  const body = noQual.slice(slashIdx + 1);
  const atIdx = body.lastIndexOf('@');
  const decode = (v) => { try { return decodeURIComponent(v); } catch (err) { return err ? v : v; } };
  return { name: decode(atIdx > 0 ? body.slice(0, atIdx) : body).trim(), version: decode(atIdx > 0 ? body.slice(atIdx + 1) : '').trim() };
}

function parseSemver(v) {
  const clean = String(v || '').trim().replace(/^v/i, '').split('+')[0];
  const dashIdx = clean.indexOf('-');
  const core = (dashIdx === -1 ? clean : clean.slice(0, dashIdx)).split('.');
  if (core.length < 1 || core.length > 3 || core.some((p) => !/^\d+$/.test(p))) return null;
  return { major: Number(core[0]), minor: Number(core[1] || 0), patch: Number(core[2] || 0), pre: dashIdx === -1 ? '' : clean.slice(dashIdx + 1) };
}

function compareSemver(aStr, bStr) {
  const a = parseSemver(aStr); const b = parseSemver(bStr);
  if (!a || !b) return String(aStr).trim() === String(bStr).trim() ? 0 : null;
  const d = (a.major - b.major) || (a.minor - b.minor) || (a.patch - b.patch);
  if (d !== 0) return d;
  return a.pre === b.pre ? 0 : (!a.pre ? 1 : (!b.pre ? -1 : (a.pre < b.pre ? -1 : 1)));
}

function matchesAffectedVersions(version, affectedVersions) {
  if (!version || !Array.isArray(affectedVersions) || affectedVersions.length === 0) return false;
  return affectedVersions.some((expr) => {
    if (typeof expr !== 'string' || !expr.trim()) return false;
    const parts = expr.trim().split(/[\s,]+/).filter(Boolean);
    return parts.length > 0 && parts.every((tok) => {
      if (tok === '*') return true;
      const m = /^(<=|>=|<|>|=)?\s*(.+)$/.exec(tok);
      if (!m) return false;
      const op = m[1] || '='; const cmp = compareSemver(version, m[2]);
      if (cmp === null) return op === '=' && String(version).trim() === m[2].trim();
      return op === '=' ? cmp === 0 : (op === '<' ? cmp < 0 : (op === '<=' ? cmp <= 0 : (op === '>' ? cmp > 0 : cmp >= 0)));
    });
  });
}

function loadJsonSource(input, label, opts = {}) {
  if (input && typeof input === 'object' && !Array.isArray(input)) return { ok: true, data: input, sha256: sha256Hex(canonicalJson(input)), source: label };
  if (typeof input !== 'string' || !input.trim()) return failRes('missing-input', `Missing ${label} input`);
  const read = readRegularFileSafe(input, opts);
  if (!read.ok) return read;
  try {
    const parsed = JSON.parse(read.buffer.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return failRes('invalid-json-shape', `${label} must be a JSON object`);
    return { ok: true, data: parsed, sha256: read.sha256, source: input };
  } catch (err) { return failRes('invalid-json', `Invalid JSON in ${label}: ${err.message}`); }
}

function extractComponents(sbomObj) {
  if (!Array.isArray(sbomObj.components) || sbomObj.components.length === 0) return null;
  const out = [];
  for (const c of sbomObj.components) {
    if (!c || typeof c !== 'object') continue;
    const p = parsePurl(c.purl);
    let name = typeof c.name === 'string' && c.name.trim() ? c.name.trim() : (p ? p.name : '');
    if (typeof c.group === 'string' && c.group.trim() && name && !name.includes('/')) name = `${c.group.trim()}/${name}`;
    const version = typeof c.version === 'string' && c.version.trim() ? c.version.trim() : (p ? p.version : '');
    if (name && version) out.push({ name, canonicalName: normPkg(name), version, purl: typeof c.purl === 'string' ? c.purl.trim() : null });
  }
  return out.length > 0 ? out : null;
}

function buildReport(b) {
  const findings = (b.findings || []).slice().sort((a, z) => `${a.ruleId}|${a.advisoryId || ''}|${a.package || ''}|${a.version || ''}`.localeCompare(`${z.ruleId}|${z.advisoryId || ''}|${z.package || ''}|${z.version || ''}`));
  const matches = (b.matches || []).slice().sort((a, z) => `${a.advisoryId}|${a.package}|${a.version}`.localeCompare(`${z.advisoryId}|${z.package}|${z.version}`));
  const notChecked = b.notChecked || [];
  const verdict = notChecked.length > 0 ? 'NOT CHECKED' : (findings.some((f) => f.severity === 'BLOCKED') ? 'BLOCKED' : (findings.some((f) => f.severity === 'ADVISORY') ? 'ADVISORY' : 'PASSED'));
  const summary = {
    componentsScanned: b.componentsScanned || 0, advisoriesLoaded: b.advisoriesLoaded || 0, matchedAdvisories: matches.length,
    exemptedMatches: matches.filter((m) => m.exempted).length, blockingFindings: findings.filter((f) => f.severity === 'BLOCKED').length,
    advisoryFindings: findings.filter((f) => f.severity === 'ADVISORY').length, notCheckedCount: notChecked.length,
  };
  const core = { verdict, summary, catalogGeneratedAt: b.catalogGeneratedAt || null, catalogAgeDays: b.catalogAgeDays ?? null, maxCatalogAgeDays: b.maxCatalogAgeDays ?? DEFAULT_MAX_CATALOG_AGE_DAYS, sbomSha256: b.sbomSha256 || null, catalogSha256: b.catalogSha256 || null, vexSha256: b.vexSha256 || null, matches, findings, notChecked };
  return { schema: KEV_TRIAGE_SCHEMA, ...core, exitCode: verdict === 'NOT CHECKED' ? 2 : (verdict === 'BLOCKED' ? 1 : 0), triageDigestSha256: sha256Hex(canonicalJson(core)), evaluatedAt: b.evaluatedAt || new Date().toISOString() };
}

function triageOfflineKev(opts = {}) {
  const notChecked = []; const findings = []; const matches = [];
  const maxCatalogAgeDays = opts.maxCatalogAgeDays === undefined ? DEFAULT_MAX_CATALOG_AGE_DAYS : Number(opts.maxCatalogAgeDays);
  const nowStr = opts.now !== undefined ? String(opts.now).trim() : new Date().toISOString();
  const nowMs = Date.parse(nowStr);
  const abort = (target, reason) => { notChecked.push({ target, reason }); return buildReport({ notChecked, maxCatalogAgeDays: Number.isFinite(maxCatalogAgeDays) ? maxCatalogAgeDays : DEFAULT_MAX_CATALOG_AGE_DAYS, evaluatedAt: Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : new Date().toISOString() }); };
  if (!Number.isFinite(nowMs)) return abort('now', `invalid-timestamp:Invalid --now "${nowStr}"`);
  if (!Number.isFinite(maxCatalogAgeDays) || maxCatalogAgeDays < 0) return abort('maxCatalogAgeDays', `invalid-option:Invalid maxCatalogAgeDays "${opts.maxCatalogAgeDays}"`);

  const readOpts = opts.baseDir ? { baseDir: opts.baseDir } : {};
  const sbomRes = loadJsonSource(opts.sbom, 'sbom', readOpts);
  if (!sbomRes.ok) return abort(String(opts.sbom || 'sbom'), `${sbomRes.code}:${sbomRes.reason}`);
  const components = extractComponents(sbomRes.data);
  if (!components) return abort(sbomRes.source, 'empty-sbom:SBOM contains no valid components');

  const catRes = loadJsonSource(opts.catalog, 'catalog', readOpts);
  if (!catRes.ok) return abort(String(opts.catalog || 'catalog'), `${catRes.code}:${catRes.reason}`);
  const genMs = typeof catRes.data.generated_at === 'string' ? Date.parse(catRes.data.generated_at) : Number.NaN;
  if (!Number.isFinite(genMs)) return abort(catRes.source, 'invalid-catalog:Catalog missing valid generated_at ISO timestamp');
  if (!Array.isArray(catRes.data.advisories) || catRes.data.advisories.length === 0) return abort(catRes.source, 'empty-catalog:Catalog contains no advisories');

  // Rule: a malformed advisory is never silently skipped to a clean verdict; the run is NOT CHECKED and names it.
  const malformed = [];
  catRes.data.advisories.forEach((adv, i) => {
    const name = adv && typeof adv === 'object' && typeof adv.id === 'string' && adv.id.trim() ? adv.id.trim() : `advisories[${i}]`;
    const problems = [];
    if (!adv || typeof adv !== 'object' || Array.isArray(adv)) problems.push('advisory is not an object');
    else {
      if (typeof adv.id !== 'string' || !adv.id.trim()) problems.push('id must be a non-empty string');
      if (typeof adv.package !== 'string' || !adv.package.trim()) problems.push('package must be a non-empty string');
      if (!Array.isArray(adv.affected_versions) || adv.affected_versions.length === 0 || adv.affected_versions.some((x) => typeof x !== 'string' || !x.trim())) problems.push('affected_versions must be a non-empty array of version-range strings');
    }
    if (problems.length) malformed.push({ target: name, reason: `malformed-advisory:${problems.join('; ')}` });
  });
  if (malformed.length) {
    notChecked.push(...malformed);
    return buildReport({ notChecked, maxCatalogAgeDays, evaluatedAt: new Date(nowMs).toISOString() });
  }

  let vexSha256 = null; const validExemptions = new Map();
  if (opts.vex !== undefined && opts.vex !== null && opts.vex !== '') {
    const vexRes = loadJsonSource(opts.vex, 'vex', readOpts);
    if (!vexRes.ok) return abort(String(opts.vex), `${vexRes.code}:${vexRes.reason}`);
    if (!Array.isArray(vexRes.data.statements)) return abort(vexRes.source, 'invalid-vex:VEX document missing statements array');
    vexSha256 = vexRes.sha256;
    for (const stmt of vexRes.data.statements) {
      if (!stmt || typeof stmt !== 'object' || String(stmt.status || '').trim().toLowerCase() !== 'not_affected') continue;
      const advId = typeof stmt.advisory_id === 'string' ? stmt.advisory_id.trim() : '';
      const justification = typeof stmt.justification === 'string' ? stmt.justification.trim() : '';
      if (!justification) findings.push({ ruleId: RULE_IDS.UNJUSTIFIED_VEX, severity: 'BLOCKED', advisoryId: advId || null, package: stmt.package || null, version: null, message: `VEX exemption for ${advId || 'unknown'} (${stmt.package || '*'}) claims not_affected without justification` });
      else if (advId) validExemptions.set(`${advId.toLowerCase()}|${normPkg(stmt.package) || '*'}`, justification);
    }
  }

  const catalogAgeDays = Math.round(((nowMs - genMs) / MS_PER_DAY) * 1000) / 1000;
  if (catalogAgeDays > maxCatalogAgeDays) findings.push({ ruleId: RULE_IDS.STALE_CATALOG, severity: 'BLOCKED', advisoryId: null, package: null, version: null, message: `Offline advisory catalog is ${catalogAgeDays}d old (exceeds max ${maxCatalogAgeDays}d)` });

  for (const comp of components) {
    for (const adv of catRes.data.advisories) {
      if (!adv || typeof adv !== 'object' || typeof adv.id !== 'string' || !adv.id.trim()) continue;
      if (normPkg(adv.package) !== comp.canonicalName || !matchesAffectedVersions(comp.version, adv.affected_versions)) continue;
      const advId = adv.id.trim(); const sev = String(adv.severity || 'unknown').trim().toLowerCase();
      const kev = adv.kev === true; const epss = typeof adv.epss === 'number' && Number.isFinite(adv.epss) ? adv.epss : null;
      const fixVersion = typeof adv.fix_version === 'string' && adv.fix_version.trim() ? adv.fix_version.trim() : null;
      const just = validExemptions.get(`${advId.toLowerCase()}|${comp.canonicalName}`) || validExemptions.get(`${advId.toLowerCase()}|*`) || null;
      const exempted = Boolean(just);
      matches.push({ advisoryId: advId, package: comp.name, version: comp.version, severity: sev, kev, epss, fixVersion, vexStatus: exempted ? 'not_affected' : 'affected', vexJustification: just, exempted });
      if (exempted) continue;
      if (kev) findings.push({ ruleId: RULE_IDS.ACTIVE_EXPLOIT, severity: 'BLOCKED', advisoryId: advId, package: comp.name, version: comp.version, message: `Active exploited advisory ${advId} affects ${comp.name}@${comp.version}${fixVersion ? ` (fix: ${fixVersion})` : ''}` });
      if ((sev === 'critical' || sev === 'high') && epss !== null && epss >= HIGH_EPSS_THRESHOLD) findings.push({ ruleId: RULE_IDS.HIGH_EPSS, severity: 'BLOCKED', advisoryId: advId, package: comp.name, version: comp.version, message: `High-EPSS (${epss}) ${sev} advisory ${advId} affects ${comp.name}@${comp.version}${fixVersion ? ` (fix: ${fixVersion})` : ''}` });
      if (sev === 'medium') findings.push({ ruleId: RULE_IDS.MEDIUM_PENDING, severity: 'ADVISORY', advisoryId: advId, package: comp.name, version: comp.version, message: `Medium advisory ${advId} pending triage for ${comp.name}@${comp.version}${fixVersion ? ` (fix: ${fixVersion})` : ''}` });
    }
  }
  return buildReport({ componentsScanned: components.length, advisoriesLoaded: catRes.data.advisories.length, catalogGeneratedAt: new Date(genMs).toISOString(), catalogAgeDays, maxCatalogAgeDays, sbomSha256: sbomRes.sha256, catalogSha256: catRes.sha256, vexSha256, matches, findings, notChecked, evaluatedAt: new Date(nowMs).toISOString() });
}

function renderMarkdown(report) {
  const s = report.summary || {};
  const lines = [`# Offline KEV / EPSS / VEX Triage: ${report.verdict}`, `- **Components:** ${s.componentsScanned || 0} | **Advisories:** ${s.advisoriesLoaded || 0} | **Matches:** ${s.matchedAdvisories || 0} (exempted: ${s.exemptedMatches || 0})`, `- **Catalog Age:** ${report.catalogAgeDays === null ? 'n/a' : `${report.catalogAgeDays}d`} (max ${report.maxCatalogAgeDays}d) | **Triage SHA-256:** \`${report.triageDigestSha256}\``];
  if (report.matches.length > 0) {
    lines.push('', '| Advisory | Package | Version | Severity | KEV | EPSS | Fix | VEX |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const m of report.matches) lines.push(`| \`${m.advisoryId}\` | ${m.package} | ${m.version} | ${m.severity} | ${m.kev ? 'yes' : 'no'} | ${m.epss === null ? 'n/a' : m.epss} | ${m.fixVersion || '-'} | ${m.exempted ? `not_affected (${m.vexJustification})` : 'affected'} |`);
  }
  if (report.findings.length > 0) lines.push('', '## Findings', ...report.findings.map((f) => `- **[${f.severity}]** \`${f.ruleId}\`: ${f.message}`));
  if (report.notChecked.length > 0) lines.push('', '## Not Checked', ...report.notChecked.map((n) => `- \`${n.target}\`: ${n.reason}`));
  return `${lines.join('\n')}\n`;
}

function signTriageReport(report, privateKeyPem) {
  if (!report || typeof report !== 'object' || !VALID_VERDICTS.has(report.verdict) || !report.triageDigestSha256) throw new TypeError('Valid triage report is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: 'offline-kev-triage-report', digest: { sha256: report.triageDigestSha256 } }], predicateType: KEV_TRIAGE_SCHEMA, predicate: report }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyTriageEnvelope(envelope, publicKeyPem) {
  const fail = (reason) => ({ ok: false, verified: false, reason });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail('Invalid DSSE v1 envelope');
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('DSSE envelope missing canonical payload or signatures');
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const okSig = envelope.signatures.some((e) => e && typeof e === 'object' && safeHexEqual(e.keyid, expectedKeyId) && (() => { const b = decodeStrictBase64(e.sig); return Boolean(b && b.length === 64 && crypto.verify(null, pae, pubKey, b)); })());
  if (!okSig) return fail('Ed25519 DSSE signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== KEV_TRIAGE_SCHEMA) return fail('Unexpected in-toto statement or predicateType');
  const pred = statement.predicate;
  if (!pred || !VALID_VERDICTS.has(pred.verdict)) return fail('Invalid triage predicate verdict');
  const subjSha = statement.subject && statement.subject[0] && statement.subject[0].digest && statement.subject[0].digest.sha256;
  if (!safeHexEqual(subjSha, pred.triageDigestSha256)) return fail('Statement subject digest mismatches triageDigestSha256');
  if (pred.verdict === 'PASSED' && ((Array.isArray(pred.findings) && pred.findings.some((f) => f && f.severity === 'BLOCKED')) || (Array.isArray(pred.notChecked) && pred.notChecked.length > 0))) return fail('Honesty violation in attested triage report');
  return { ok: true, verified: true, keyId: expectedKeyId, verdict: pred.verdict, statement };
}

module.exports = { KEV_TRIAGE_SCHEMA, DEFAULT_MAX_CATALOG_AGE_DAYS, HIGH_EPSS_THRESHOLD, RULE_IDS, readRegularFileSafe, writeFileAtomic, matchesAffectedVersions, triageOfflineKev, renderMarkdown, signTriageReport, verifyTriageEnvelope };
