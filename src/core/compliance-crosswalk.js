'use strict';

/** Offline Zero-Egress 10-Framework Regulatory Compliance Crosswalk & Deduplicated Root-Cause Aggregator (Ed25519 DSSE v1). */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const { isExcludedDir } = require('./walk-excludes');

const FRAMEWORKS = Object.freeze(['SOC2', 'ISO27001', 'DORA', 'NIS2', 'HIPAA', 'PCI_DSS_4', 'NIST_SSDF', 'NIST_800_53', 'EU_AI_ACT', 'EU_CRA']);
const FRAMEWORK_SET = new Set(FRAMEWORKS);
const CROSSWALK_PREDICATE_TYPE = 'https://gatetest.io/attestation/compliance-crosswalk/v1';
const CROSSWALK_SCHEMA_VERSION = '1.0.0';
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const INVALID_SIG_RULE = 'crosswalk-envelope-signature-invalid';
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const CROSSWALK_DOMAINS = Object.freeze([
  { prefixes: ['secret', 'credential', 'token-leak', 'hardcoded-key', 'env-audit'], cwes: ['CWE-798', 'CWE-259', 'CWE-321', 'CWE-522'], controls: { SOC2: 'CC6.1', ISO27001: 'A.8.24', DORA: 'Art.9(2)', NIS2: 'Art.21(2)(i)', HIPAA: '164.312(a)(2)(i)', PCI_DSS_4: 'Req.3.5', NIST_SSDF: 'PW.4', NIST_800_53: 'IA-5', EU_CRA: 'Annex I(1)(2)(c)' } },
  { prefixes: ['auth', 'rbac', 'idor', 'access', 'session', 'cookie', 'jwt', 'csrf', 'privilege', 'tenant'], cwes: ['CWE-287', 'CWE-285', 'CWE-862', 'CWE-863', 'CWE-639', 'CWE-384', 'CWE-352'], controls: { SOC2: 'CC6.1', ISO27001: 'A.8.3', DORA: 'Art.9(4)(c)', NIS2: 'Art.21(2)(i)', HIPAA: '164.312(a)(1)', PCI_DSS_4: 'Req.7.2', NIST_SSDF: 'PW.1', NIST_800_53: 'AC-3', EU_CRA: 'Annex I(1)(2)(d)' } },
  { prefixes: ['sqli', 'sql-injection', 'xss', 'cmdi', 'command-injection', 'ssrf', 'path-traversal', 'deserial', 'rce', 'injection', 'xxe'], cwes: ['CWE-89', 'CWE-79', 'CWE-78', 'CWE-94', 'CWE-918', 'CWE-22', 'CWE-502', 'CWE-611'], controls: { SOC2: 'CC6.6', ISO27001: 'A.8.28', DORA: 'Art.9(2)', NIS2: 'Art.21(2)(e)', HIPAA: '164.312(c)(1)', PCI_DSS_4: 'Req.6.2.4', NIST_SSDF: 'PW.7', NIST_800_53: 'SI-10', EU_CRA: 'Annex I(1)(2)(a)' } },
  { prefixes: ['crypto', 'tls', 'pki', 'cert', 'cipher', 'hash', INVALID_SIG_RULE, 'signature', 'dsse'], cwes: ['CWE-327', 'CWE-326', 'CWE-295', 'CWE-347', 'CWE-345', 'CWE-330'], controls: { SOC2: 'CC6.7', ISO27001: 'A.8.24', DORA: 'Art.9(2)', NIS2: 'Art.21(2)(h)', HIPAA: '164.312(e)(2)(ii)', PCI_DSS_4: 'Req.4.2', NIST_SSDF: 'PS.2', NIST_800_53: 'SC-13', EU_CRA: 'Annex I(1)(2)(e)' } },
  { prefixes: ['slsa', 'sbom', 'supply-chain', 'dep', 'lockfile', 'ci-', 'workflow', 'oci', 'container', 'docker'], cwes: ['CWE-829', 'CWE-494', 'CWE-354', 'CWE-1104', 'CWE-1357'], controls: { SOC2: 'CC8.1', ISO27001: 'A.5.19', DORA: 'Art.28', NIS2: 'Art.21(2)(d)', PCI_DSS_4: 'Req.6.3.2', NIST_SSDF: 'PW.4', NIST_800_53: 'SR-3', EU_CRA: 'Annex I(2)(1)' } },
  { prefixes: ['ai-', 'ai:', 'aibom', 'model-', 'pickle', 'prompt-injection', 'agent-policy', 'mcp-'], cwes: ['CWE-1427', 'CWE-1426', 'CWE-1428'], controls: { SOC2: 'CC3.2', ISO27001: 'A.8.28', DORA: 'Art.8', NIS2: 'Art.21(2)(a)', NIST_SSDF: 'PO.3', NIST_800_53: 'SA-11', EU_AI_ACT: 'Art.9/Art.15', EU_CRA: 'Annex I(1)(2)(a)' } },
  { prefixes: ['pii', 'phi', 'hipaa', 'gdpr', 'retention', 'db-audit', 'prisma', 'schema-pii', 'data-leak', 'redact'], cwes: ['CWE-359', 'CWE-312', 'CWE-311', 'CWE-200', 'CWE-532'], controls: { SOC2: 'P4.1', ISO27001: 'A.5.34', DORA: 'Art.9(2)', HIPAA: '164.312(a)(2)(iv)', PCI_DSS_4: 'Req.3.4', NIST_800_53: 'SC-28', EU_AI_ACT: 'Art.10', EU_CRA: 'Annex I(1)(2)(e)' } },
  { prefixes: ['iac', 'terraform', 'k8s', 'kube', 'cors', 'csp', 'header', 'hsts', 'firewall', 'network', 'cloud'], cwes: ['CWE-16', 'CWE-732', 'CWE-942', 'CWE-693', 'CWE-284'], controls: { SOC2: 'CC6.6', ISO27001: 'A.8.9', DORA: 'Art.9(1)', NIS2: 'Art.21(2)(e)', HIPAA: '164.312(e)(1)', PCI_DSS_4: 'Req.1.2', NIST_SSDF: 'PO.5', NIST_800_53: 'CM-6', EU_CRA: 'Annex I(1)(2)(b)' } },
  { prefixes: ['audit-log', 'logging', 'incident', 'cra-', 'backup', 'resilience', 'rate-limit', 'dos', 'monitoring'], cwes: ['CWE-778', 'CWE-400', 'CWE-770', 'CWE-223'], controls: { SOC2: 'CC7.2', ISO27001: 'A.8.15', DORA: 'Art.17', NIS2: 'Art.21(2)(b)', HIPAA: '164.312(b)', PCI_DSS_4: 'Req.10.2', NIST_SSDF: 'RV.1', NIST_800_53: 'AU-2', EU_CRA: 'Art.14' } },
]);

const sha256Hex = (d) => crypto.createHash('sha256').update(d).digest('hex');
const closeQuiet = (fd) => { try { fs.closeSync(fd); } catch { /* error-ok: fd cleanup */ } };
const isWithinRoot = (root, cand) => { const r = path.relative(root, cand); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const safeHexEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a.toLowerCase(), 'utf8'), Buffer.from(b.toLowerCase(), 'utf8'));
const decodeStrictBase64 = (v) => { if (typeof v !== 'string' || !v.length || v.length % 4 !== 0 || !STRICT_B64_RE.test(v)) return null; const b = Buffer.from(v, 'base64'); return b.toString('base64') === v ? b : null; };
const csvCell = (v) => { const s = String(v ?? ''); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const escapeMd = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const normCwe = (c) => { const m = /^cwe-?(\d+)$/i.exec(String(c || '').trim()); return m ? `CWE-${m[1]}` : null; };
const normSeverity = (s) => (/^(blocked|error|critical|high)$/i.test(String(s || '').trim()) ? 'BLOCKED' : 'ADVISORY');
const buildCore = (p) => ({ schemaVersion: p.schemaVersion, verdict: p.verdict, summary: p.summary, frameworks: p.frameworks, highLeverageFindings: p.highLeverageFindings, deduplicatedFindings: p.deduplicatedFindings, artifacts: p.artifacts, notChecked: p.notChecked });
const mergeControls = (dest, src) => { for (const [fw, list] of Object.entries(src)) { if (!dest[fw]) dest[fw] = new Set(); for (const c of list) dest[fw].add(c); } };
const finalizeControls = (map) => Object.fromEntries(FRAMEWORKS.filter((fw) => map[fw] && map[fw].size > 0).map((fw) => [fw, [...map[fw]].sort()]));

function readRegularFileNoFollow(filePath, maxBytes = MAX_FILE_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return { ok: false, code: 'invalid-path', reason: 'Empty or invalid path' };
  const abs = path.resolve(filePath);
  let lst;
  try { lst = fs.lstatSync(abs); } catch (err) { return { ok: false, code: err && err.code === 'ENOENT' ? 'file-not-found' : 'file-unreadable', reason: `${err.code || err.message}: ${filePath}` }; }
  if (lst.isSymbolicLink()) return { ok: false, code: 'symlink-refused', reason: `Symlink refused: ${filePath}` };
  if (!lst.isFile()) return { ok: false, code: 'not-regular-file', reason: `Not a regular file: ${filePath}` };
  let fd;
  try { fd = fs.openSync(abs, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) { return { ok: false, code: err && (err.code === 'ELOOP' || err.code === 'EMLINK') ? 'symlink-refused' : 'file-unreadable', reason: `${err.code || err.message}: ${filePath}` }; }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'not-regular-file', reason: `Not a regular file: ${filePath}` };
    if (st.size > maxBytes) return { ok: false, code: 'file-too-large', reason: `Exceeds ${maxBytes} bytes: ${filePath}` };
    return { ok: true, abs, buffer: fs.readFileSync(fd), bytes: st.size };
  } catch (err) { return { ok: false, code: 'file-unreadable', reason: `${err.code || err.message}: ${filePath}` }; }
  finally { closeQuiet(fd); }
}

function writeFileAtomic(outPath, text) {
  const abs = path.resolve(outPath);
  try { if (fs.lstatSync(abs).isSymbolicLink()) throw Object.assign(new Error(`Symlink refused: ${outPath}`), { code: 'ELOOP' }); } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, text, 'utf8'); fs.closeSync(fd); fd = undefined; fs.renameSync(tmp, abs); return abs;
  } catch (err) { if (fd !== undefined) closeQuiet(fd); try { fs.rmSync(tmp, { force: true }); } catch { /* error-ok: temp cleanup */ } throw err; }
}

function verifyDsseEd25519(envelope, publicKeyPem) {
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return { ok: false, configError: true, reason: `Public key must be ed25519, got "${pubKey.asymmetricKeyType}"` };
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return { ok: false, configError: true, reason: `Invalid public key PEM: ${err.message}` }; }
  if (!envelope || typeof envelope !== 'object' || envelope.payloadType !== DSSE_PAYLOAD_TYPE) return { ok: false, reason: 'Invalid DSSE v1 payloadType' };
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return { ok: false, reason: 'DSSE payload is not valid canonical base64' };
  if (!Array.isArray(envelope.signatures) || !envelope.signatures.length) return { ok: false, reason: 'DSSE envelope contains no signatures' };
  const pae = dssePae(envelope.payloadType, payloadBuf);
  for (const s of envelope.signatures) {
    if (!s || typeof s !== 'object' || (typeof s.keyid === 'string' && s.keyid.trim() && !safeHexEqual(s.keyid.trim(), expectedKeyId))) continue;
    const sigBuf = decodeStrictBase64(s.sig);
    if (sigBuf && sigBuf.length === 64 && crypto.verify(null, pae, pubKey, sigBuf)) return { ok: true, keyId: expectedKeyId, payloadBuf };
  }
  return { ok: false, reason: 'Ed25519 DSSE PAE signature verification failed against trusted public key' };
}

function mapFindingToFrameworks(item) {
  const token = `${item.ruleId || ''} ${item.module || ''}`.toLowerCase();
  const cwes = (Array.isArray(item.cwes) ? item.cwes : [item.cwe]).map(normCwe).filter(Boolean);
  const map = {};
  const add = (fw, ctrl) => { if (FRAMEWORK_SET.has(fw)) { if (!map[fw]) map[fw] = new Set(); map[fw].add(ctrl); } };
  for (const dom of CROSSWALK_DOMAINS) {
    if (dom.prefixes.some((p) => token.includes(p)) || cwes.some((c) => dom.cwes.includes(c))) { for (const [fw, ctrl] of Object.entries(dom.controls)) add(fw, ctrl); }
  }
  for (const fw of Array.isArray(item.frameworks) ? item.frameworks : []) add(String(fw || '').toUpperCase(), 'Mapped');
  const controls = finalizeControls(map);
  return { controls, frameworks: Object.keys(controls), cwes: [...new Set(cwes)].sort() };
}

function extractEvidence(doc, relPath) {
  const findings = []; const passedSignals = [];
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { findings, passedSignals };
  const pushF = (f, mod) => {
    const ruleId = String(f.ruleId || f.rule || f.name || mod || 'unknown-rule').trim();
    findings.push({ ruleId, module: String(f.module || mod || '').trim(), severity: normSeverity(f.severity || f.level), cwes: [f.cwe, ...(Array.isArray(f.cwes) ? f.cwes : [])].map(normCwe).filter(Boolean), frameworks: Array.isArray(f.frameworks) ? f.frameworks : [], file: String(f.file || relPath), line: Number.isInteger(f.line) ? f.line : null, message: String(f.message || f.title || `Finding ${ruleId}`), artifact: relPath });
  };
  const visitChecks = (list, mod) => {
    for (const c of Array.isArray(list) ? list : []) {
      if (!c || typeof c !== 'object' || c.suppressed) continue;
      if (c.passed === true) passedSignals.push({ ruleId: c.ruleId || c.name || mod, module: c.module || mod, cwe: c.cwe, frameworks: c.frameworks });
      else if (c.passed === false) pushF(c, mod);
    }
  };
  for (const f of [...(Array.isArray(doc.findings) ? doc.findings : []), ...(Array.isArray(doc.failures) ? doc.failures : [])]) { if (f && typeof f === 'object' && !f.suppressed) pushF(f, doc.module); }
  for (const r of Array.isArray(doc.results) ? doc.results : []) {
    if (!r || typeof r !== 'object') continue;
    visitChecks(r.checks, r.module);
    if ((!Array.isArray(r.checks) || !r.checks.length) && (r.status === 'passed' || r.passed === true) && r.module) passedSignals.push({ ruleId: r.module, module: r.module });
  }
  visitChecks(doc.checks, doc.module);
  for (const c of Array.isArray(doc.passedChecks) ? doc.passedChecks : []) { if (c && typeof c === 'object') passedSignals.push(c); }
  if (String(doc.verdict || doc.gateStatus || '').toUpperCase() === 'PASSED') {
    for (const ruleId of Array.isArray(doc.rulesChecked) ? doc.rulesChecked : []) passedSignals.push({ ruleId });
    for (const fw of Array.isArray(doc.frameworks) ? doc.frameworks : []) passedSignals.push({ frameworks: [fw] });
  }
  return { findings, passedSignals };
}

function collectInputFiles(inDir, notChecked) {
  const abort = (p, code, reason) => { notChecked.push({ path: p, code, reason }); return null; };
  if (typeof inDir !== 'string' || !inDir.trim() || inDir.includes('\0')) return abort(String(inDir || ''), 'invalid-path', 'Input directory is required');
  const abs = path.resolve(inDir); let lst; let rootReal;
  try { lst = fs.lstatSync(abs); } catch (err) { return abort(inDir, 'dir-unreadable', `${err.code || err.message}`); }
  if (lst.isSymbolicLink()) return abort(inDir, 'symlink-refused', 'Input directory is a symlink');
  if (!lst.isDirectory()) return abort(inDir, 'not-a-directory', 'Input path is not a directory');
  try { rootReal = fs.realpathSync(abs); } catch (err) { return abort(inDir, 'dir-unreadable', `${err.code || err.message}`); }
  const files = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir).sort(); } catch (err) { notChecked.push({ path: path.relative(rootReal, dir) || '.', code: 'dir-unreadable', reason: `${err.code || err.message}` }); return; }
    for (const name of entries) {
      const full = path.join(dir, name); const rel = path.relative(abs, full).split(path.sep).join('/'); let st;
      try { st = fs.lstatSync(full); } catch (err) { notChecked.push({ path: rel, code: 'file-unreadable', reason: `${err.code || err.message}` }); continue; }
      if (st.isSymbolicLink()) { notChecked.push({ path: rel, code: 'symlink-refused', reason: `Symlink refused: ${rel}` }); continue; }
      if (st.isDirectory()) {
        if (isExcludedDir(name)) continue;
        let subReal; try { subReal = fs.realpathSync(full); } catch (err) { notChecked.push({ path: rel, code: 'dir-unreadable', reason: `${err.code || err.message}` }); continue; }
        if (!isWithinRoot(rootReal, subReal)) { notChecked.push({ path: rel, code: 'symlink-refused', reason: `Directory escapes root: ${rel}` }); continue; }
        walk(full);
      } else if (st.isFile() && name.endsWith('.json')) files.push({ full, rel });
    }
  };
  walk(abs);
  return { rootReal, files };
}

function aggregateCrosswalk(inDir, opts = {}) {
  const notChecked = []; const artifacts = []; const rawFindings = [];
  const fwArtifacts = Object.fromEntries(FRAMEWORKS.map((fw) => [fw, new Set()]));
  const fwControls = Object.fromEntries(FRAMEWORKS.map((fw) => [fw, new Set()]));
  const fwBlocked = Object.fromEntries(FRAMEWORKS.map((fw) => [fw, new Set()]));
  const fwAdvisory = Object.fromEntries(FRAMEWORKS.map((fw) => [fw, new Set()]));

  if (opts.publicKeyPem) {
    try { if (crypto.createPublicKey(opts.publicKeyPem).asymmetricKeyType !== 'ed25519') notChecked.push({ path: 'verify-pub', code: 'invalid-public-key', reason: 'Public key must be ed25519' }); }
    catch (err) { notChecked.push({ path: 'verify-pub', code: 'invalid-public-key', reason: `Invalid public key PEM: ${err.message}` }); }
  }
  const collected = notChecked.length === 0 ? collectInputFiles(inDir, notChecked) : null;
  if (collected && !collected.files.length && !notChecked.length) notChecked.push({ path: String(inDir), code: 'empty-dir', reason: 'No .json or .dsse.json evidence files found' });

  for (const item of collected ? collected.files : []) {
    let parentReal; try { parentReal = fs.realpathSync(path.dirname(item.full)); } catch (err) { notChecked.push({ path: item.rel, code: 'file-unreadable', reason: `${err.code || err.message}` }); continue; }
    if (!isWithinRoot(collected.rootReal, parentReal)) { notChecked.push({ path: item.rel, code: 'symlink-refused', reason: `File escapes root: ${item.rel}` }); continue; }
    const rd = readRegularFileNoFollow(item.full, opts.maxBytes || MAX_FILE_BYTES);
    if (!rd.ok) { notChecked.push({ path: item.rel, code: rd.code, reason: rd.reason }); continue; }
    let parsed; try { parsed = JSON.parse(rd.buffer.toString('utf8')); } catch (err) { notChecked.push({ path: item.rel, code: 'invalid-json', reason: err.message }); continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { notChecked.push({ path: item.rel, code: 'invalid-json', reason: 'Expected JSON object' }); continue; }

    const isDsse = item.rel.endsWith('.dsse.json') || (typeof parsed.payloadType === 'string' && typeof parsed.payload === 'string' && Array.isArray(parsed.signatures));
    let payloadDoc = parsed; let signatureStatus = 'unsigned'; let signerKeyId = null;
    if (isDsse) {
      let pBuf;
      if (opts.publicKeyPem) {
        const vr = verifyDsseEd25519(parsed, opts.publicKeyPem);
        if (!vr.ok) {
          artifacts.push({ path: item.rel, format: 'dsse', sha256: sha256Hex(rd.buffer), signatureStatus: 'invalid', signerKeyId: null });
          rawFindings.push({ ruleId: INVALID_SIG_RULE, module: 'crypto', severity: 'BLOCKED', cwes: ['CWE-347'], frameworks: [], file: item.rel, line: null, message: vr.reason, artifact: item.rel });
          continue;
        }
        signatureStatus = 'verified'; signerKeyId = vr.keyId; pBuf = vr.payloadBuf;
      } else {
        signatureStatus = 'unverified'; pBuf = decodeStrictBase64(parsed.payload);
        if (!pBuf) { notChecked.push({ path: item.rel, code: 'invalid-dsse', reason: 'Invalid canonical base64 payload' }); continue; }
      }
      try { const st = JSON.parse(pBuf.toString('utf8')); payloadDoc = st && st._type === IN_TOTO_STATEMENT_TYPE && st.predicate ? st.predicate : st; }
      catch (err) { notChecked.push({ path: item.rel, code: 'invalid-json', reason: `Invalid DSSE payload JSON: ${err.message}` }); continue; }
    }
    artifacts.push({ path: item.rel, format: isDsse ? 'dsse' : 'json', sha256: sha256Hex(rd.buffer), signatureStatus, signerKeyId });
    const ev = extractEvidence(payloadDoc, item.rel);
    rawFindings.push(...ev.findings);
    for (const sig of ev.passedSignals) { const m = mapFindingToFrameworks(sig); for (const fw of m.frameworks) { fwArtifacts[fw].add(item.rel); for (const c of m.controls[fw]) fwControls[fw].add(c); } }
  }

  const dedupMap = new Map();
  for (const f of rawFindings) {
    const key = `${f.ruleId}|${f.file}|${f.line ?? ''}`; const m = mapFindingToFrameworks(f);
    if (!dedupMap.has(key)) dedupMap.set(key, { ruleId: f.ruleId, severity: f.severity, file: f.file, line: f.line, message: f.message, cwes: new Set(), artifacts: new Set(), controls: {} });
    const cur = dedupMap.get(key);
    if (f.severity === 'BLOCKED') cur.severity = 'BLOCKED';
    cur.artifacts.add(f.artifact); for (const c of m.cwes) cur.cwes.add(c); mergeControls(cur.controls, m.controls);
  }
  const deduplicatedFindings = [...dedupMap.values()].map((e) => {
    const controls = finalizeControls(e.controls); const fws = Object.keys(controls);
    return { ruleId: e.ruleId, severity: e.severity, file: e.file, line: e.line, message: e.message, cwes: [...e.cwes].sort(), artifacts: [...e.artifacts].sort(), frameworks: fws, frameworkCount: fws.length, controls };
  }).sort((a, b) => a.ruleId.localeCompare(b.ruleId) || a.file.localeCompare(b.file) || ((a.line || 0) - (b.line || 0)));

  const byRule = new Map();
  for (const f of deduplicatedFindings) {
    for (const fw of f.frameworks) { for (const art of f.artifacts) fwArtifacts[fw].add(art); for (const c of f.controls[fw]) fwControls[fw].add(c); (f.severity === 'BLOCKED' ? fwBlocked : fwAdvisory)[fw].add(f.ruleId); }
    if (!byRule.has(f.ruleId)) byRule.set(f.ruleId, { ruleId: f.ruleId, severity: f.severity, occurrenceCount: 0, artifacts: new Set(), cwes: new Set(), controls: {}, message: f.message });
    const r = byRule.get(f.ruleId); r.occurrenceCount += 1;
    if (f.severity === 'BLOCKED') r.severity = 'BLOCKED';
    for (const a of f.artifacts) r.artifacts.add(a); for (const c of f.cwes) r.cwes.add(c); mergeControls(r.controls, f.controls);
  }
  const highLeverageFindings = [...byRule.values()].map((r) => {
    const controls = finalizeControls(r.controls); const fws = Object.keys(controls);
    return { ruleId: r.ruleId, severity: r.severity, frameworkCount: fws.length, frameworks: fws, controls, occurrenceCount: r.occurrenceCount, artifacts: [...r.artifacts].sort(), cwes: [...r.cwes].sort(), message: r.message };
  }).filter((r) => r.frameworkCount >= 2).sort((a, b) => (b.frameworkCount - a.frameworkCount) || a.ruleId.localeCompare(b.ruleId));

  const frameworks = Object.fromEntries(FRAMEWORKS.map((fw) => {
    const blockedCount = fwBlocked[fw].size; const advisoryCount = fwAdvisory[fw].size; const evidenceArtifactCount = fwArtifacts[fw].size;
    return [fw, { status: blockedCount > 0 ? 'BLOCKED' : (advisoryCount > 0 ? 'ADVISORY' : (evidenceArtifactCount > 0 ? 'PASSED' : 'NOT CHECKED')), blockedCount, advisoryCount, evidenceArtifactCount, controls: [...fwControls[fw]].sort() }];
  }));
  const assessed = FRAMEWORKS.filter((fw) => frameworks[fw].status !== 'NOT CHECKED').length;
  const verdict = notChecked.length > 0 || !artifacts.length || assessed === 0 ? 'NOT CHECKED' : (deduplicatedFindings.some((f) => f.severity === 'BLOCKED') ? 'BLOCKED' : (deduplicatedFindings.some((f) => f.severity === 'ADVISORY') ? 'ADVISORY' : 'PASSED'));
  const summary = { artifactsIngested: artifacts.length, verifiedEnvelopes: artifacts.filter((a) => a.signatureStatus === 'verified').length, invalidEnvelopes: artifacts.filter((a) => a.signatureStatus === 'invalid').length, rawFindingsCount: rawFindings.length, deduplicatedFindingsCount: deduplicatedFindings.length, highLeverageCount: highLeverageFindings.length, frameworksAssessed: assessed, frameworksNotChecked: FRAMEWORKS.length - assessed };
  const core = buildCore({ schemaVersion: CROSSWALK_SCHEMA_VERSION, verdict, summary, frameworks, highLeverageFindings, deduplicatedFindings, artifacts, notChecked });
  return { schema: CROSSWALK_PREDICATE_TYPE, ...core, exitCode: verdict === 'NOT CHECKED' ? 2 : (verdict === 'BLOCKED' ? 1 : 0), crosswalkDigestSha256: sha256Hex(canonicalJson(core)), generatedAt: opts.generatedAt || new Date().toISOString() };
}

function renderCsv(report) {
  const rows = [['framework', 'frameworkStatus', 'controlId', 'ruleId', 'severity', 'frameworkCount', 'occurrenceCount', 'artifacts', 'message']];
  for (const fw of FRAMEWORKS) {
    const st = (report.frameworks && report.frameworks[fw]) || { status: 'NOT CHECKED', controls: [] };
    const list = [...(report.highLeverageFindings || []).filter((f) => f.controls && f.controls[fw]), ...(report.deduplicatedFindings || []).filter((f) => f.frameworkCount === 1 && f.controls && f.controls[fw])];
    if (!list.length) rows.push([fw, st.status, (st.controls || []).join(';'), '', '', 0, 0, '', st.status === 'NOT CHECKED' ? 'No evidence artifacts ingested' : 'Passed']);
    else for (const f of list) rows.push([fw, st.status, f.controls[fw].join(';'), f.ruleId, f.severity, f.frameworkCount, f.occurrenceCount || 1, (f.artifacts || []).join(';'), f.message]);
  }
  return `${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

function renderMarkdown(report) {
  const s = report.summary || {};
  const lines = [
    `# Sovereign 10-Framework Compliance Crosswalk: ${report.verdict}`, '',
    `- **Artifacts:** ${s.artifactsIngested || 0} (Verified DSSE: ${s.verifiedEnvelopes || 0}, Invalid DSSE: ${s.invalidEnvelopes || 0}) | **Findings:** ${s.deduplicatedFindingsCount || 0} (High-Leverage: ${s.highLeverageCount || 0})`,
    `- **Frameworks Assessed:** ${s.frameworksAssessed || 0}/${FRAMEWORKS.length} (Not Checked: ${s.frameworksNotChecked || 0}) | **SHA-256:** \`${report.crosswalkDigestSha256}\``, '',
    '| Framework | Status | Blocking | Advisory | Evidence | Controls |', '| --- | --- | ---: | ---: | ---: | --- |',
    ...FRAMEWORKS.map((fw) => { const f = report.frameworks[fw]; return `| ${fw} | **${f.status}** | ${f.blockedCount} | ${f.advisoryCount} | ${f.evidenceArtifactCount} | ${escapeMd(f.controls.join(', ') || 'none')} |`; }),
  ];
  if (report.highLeverageFindings.length) lines.push('', '## High-Leverage Root-Cause Fixes (>=2 Frameworks)', '', '| Rule ID | Severity | Frameworks | Occurrences |', '| --- | --- | --- | ---: |', ...report.highLeverageFindings.map((f) => `| \`${escapeMd(f.ruleId)}\` | **${f.severity}** | ${f.frameworkCount}: ${f.frameworks.join(', ')} | ${f.occurrenceCount} |`));
  if (report.notChecked.length) lines.push('', '## Not Checked', ...report.notChecked.map((n) => `- \`${escapeMd(n.path)}\` (${n.code}): ${escapeMd(n.reason)}`));
  lines.push('', '> Technical compliance readiness evidence only; not legal advice.');
  return `${lines.join('\n')}\n`;
}

function signCrosswalkAttestation(report, privateKeyPem) {
  if (!report || typeof report !== 'object' || !VALID_VERDICTS.has(report.verdict)) throw new TypeError('Valid crosswalk report is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: 'sovereign-compliance-crosswalk', digest: { sha256: report.crosswalkDigestSha256 } }], predicateType: CROSSWALK_PREDICATE_TYPE, predicate: report }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyCrosswalkAttestation(envelope, publicKeyPem) {
  const fail = (reason, status = 'invalid') => ({ ok: false, verified: false, status, reason });
  if (!publicKeyPem) return fail('No trusted Ed25519 public key provided', 'not-checked');
  const sigRes = verifyDsseEd25519(envelope, publicKeyPem);
  if (!sigRes.ok) return fail(sigRes.reason, sigRes.configError ? 'not-checked' : 'invalid');
  let statement; try { statement = JSON.parse(sigRes.payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== CROSSWALK_PREDICATE_TYPE) return fail('Unexpected in-toto statement or predicateType');
  const pred = statement.predicate;
  if (!pred || !VALID_VERDICTS.has(pred.verdict) || !pred.frameworks || typeof pred.frameworks !== 'object') return fail('Invalid crosswalk predicate');
  for (const fw of FRAMEWORKS) { if (!pred.frameworks[fw] || (pred.frameworks[fw].status === 'PASSED' && pred.frameworks[fw].evidenceArtifactCount === 0)) return fail(`Honesty violation: ${fw} cannot be PASSED with zero evidence artifacts`); }
  if (!safeHexEqual(sha256Hex(canonicalJson(buildCore(pred))), pred.crosswalkDigestSha256)) return fail('Crosswalk digest mismatch in signed predicate');
  return { ok: true, verified: true, status: 'verified', keyId: sigRes.keyId, verdict: pred.verdict, crosswalkDigestSha256: pred.crosswalkDigestSha256, statement };
}

module.exports = { FRAMEWORKS, CROSSWALK_PREDICATE_TYPE, CROSSWALK_SCHEMA_VERSION, INVALID_SIG_RULE, readRegularFileNoFollow, writeFileAtomic, mapFindingToFrameworks, aggregateCrosswalk, renderCsv, renderMarkdown, signCrosswalkAttestation, verifyCrosswalkAttestation };
