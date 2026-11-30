'use strict';

/** Offline Zero-Egress Multi-Tool SARIF 2.1.0 Merger, Suppression Auditor & Policy Evaluator (Ed25519 DSSE v1). */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const { isExcludedDir } = require('./walk-excludes');
const PKG_VERSION = require('../../package.json').version;

const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const SARIF_VERSION = '2.1.0';
const SARIF_POLICY_PREDICATE_TYPE = 'https://gatetest.io/schemas/sarif-policy-evaluation/v1';
const TOOL_NAME = 'GateTest SARIF Policy Evaluator';
const TOOL_INFO_URI = 'https://gatetest.io';
const MAX_SARIF_BYTES = 32 * 1024 * 1024;
const MAX_POLICY_BYTES = 1 * 1024 * 1024;
const MAX_WALK_DEPTH = 16;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const LEVEL_RANK = Object.freeze({ none: 0, note: 1, warning: 2, error: 3 });
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const DEFAULT_POLICY = Object.freeze({ requiredTools: Object.freeze([]), maxErrors: 0, maxWarnings: null, bannedRuleIds: Object.freeze([]), requireSuppressionJustification: true });

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const failRes = (code, reason) => ({ ok: false, code, reason });
const closeQuiet = (fd) => { try { fs.closeSync(fd); } catch { /* error-ok: descriptor cleanup */ } };
const isWithinRoot = (root, cand) => { const r = path.relative(root, cand); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const safeHexEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a.toLowerCase(), 'utf8'), Buffer.from(b.toLowerCase(), 'utf8'));
const decodeStrictBase64 = (v) => { if (typeof v !== 'string' || !v.length || v.length % 4 !== 0 || !STRICT_B64_RE.test(v)) return null; const b = Buffer.from(v, 'base64'); return b.toString('base64') === v ? b : null; };
const isSarifName = (name) => name.endsWith('.sarif') || name.endsWith('.sarif.json');
const normalizeLevel = (raw, fallback = 'warning') => { const s = String(raw || fallback || 'warning').toLowerCase().trim(); return Object.prototype.hasOwnProperty.call(LEVEL_RANK, s) ? s : 'warning'; };

function openRegularNoFollow(absPath, label) {
  let fd;
  try { fd = fs.openSync(absPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return failRes('symlink-refused', `Symlink refused: ${label}`);
    if (err && err.code === 'ENOENT') return failRes('file-not-found', `File not found: ${label}`);
    return failRes('file-unreadable', `Cannot open ${label}: ${err.code || err.message}`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) { closeQuiet(fd); return failRes('not-regular-file', `Not a regular file: ${label}`); }
    return { ok: true, fd, size: st.size };
  } catch (err) { closeQuiet(fd); return failRes('file-unreadable', `Cannot stat ${label}: ${err.code || err.message}`); }
}

function readRegularFileAtomic(filePath, maxBytes = MAX_SARIF_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return failRes('invalid-path', 'Empty or invalid file path');
  const opened = openRegularNoFollow(path.resolve(filePath), filePath);
  if (!opened.ok) return opened;
  try {
    if (opened.size > maxBytes) return failRes('file-too-large', `File exceeds ${maxBytes} bytes: ${filePath}`);
    return { ok: true, buffer: fs.readFileSync(opened.fd), bytes: opened.size };
  } catch (err) { return failRes('file-unreadable', `Cannot read ${filePath}: ${err.code || err.message}`); }
  finally { closeQuiet(opened.fd); }
}

function writeFileAtomic(outPath, text) {
  const abs = path.resolve(outPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
    fs.writeFileSync(fd, text, 'utf8');
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, abs);
    return abs;
  } catch (err) {
    if (fd !== undefined) closeQuiet(fd);
    try { fs.rmSync(tmp, { force: true }); } catch { /* error-ok: temp file cleanup */ }
    throw err;
  }
}

function collectSarifFiles(inDir) {
  if (typeof inDir !== 'string' || !inDir.trim() || inDir.includes('\0')) return failRes('invalid-path', 'Input directory must be a non-empty path');
  const absRoot = path.resolve(inDir);
  let rootLstat;
  try { rootLstat = fs.lstatSync(absRoot); } catch (err) { return failRes('dir-unreadable', `Cannot stat "${inDir}": ${err.code || err.message}`); }
  if (rootLstat.isSymbolicLink()) return failRes('symlink-refused', `Input directory is a symlink: ${inDir}`);
  if (!rootLstat.isDirectory()) return failRes('not-a-directory', `Input path is not a directory: ${inDir}`);
  let rootReal;
  try { rootReal = fs.realpathSync(absRoot); } catch (err) { return failRes('dir-unreadable', `Cannot resolve "${inDir}": ${err.code || err.message}`); }
  const files = [];
  const walk = (dir, depth) => {
    if (depth > MAX_WALK_DEPTH) return failRes('walk-depth-exceeded', `Directory nesting exceeded ${MAX_WALK_DEPTH}`);
    let curReal; let entries;
    try { curReal = fs.realpathSync(dir); } catch (err) { return failRes('dir-unreadable', `Cannot resolve dir: ${err.code || err.message}`); }
    if (!isWithinRoot(rootReal, curReal)) return failRes('symlink-refused', `Directory escapes root boundary: ${dir}`);
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
    catch (err) { return failRes('dir-unreadable', `Cannot read dir: ${err.code || err.message}`); }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(absRoot, full).split(path.sep).join('/');
      if (entry.isSymbolicLink()) return failRes('symlink-refused', `Symlink refused inside input dir: ${rel}`);
      if (entry.isDirectory()) { if (!isExcludedDir(entry.name)) { const sub = walk(full, depth + 1); if (!sub.ok) return sub; } }
      else if (entry.isFile() && isSarifName(entry.name)) files.push({ absPath: full, relPath: rel });
    }
    return { ok: true };
  };
  const walked = walk(absRoot, 0);
  if (!walked.ok) return walked;
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { ok: true, files, rootReal };
}

function normalizePolicy(raw) {
  if (raw === undefined || raw === null) return { ok: true, policy: { ...DEFAULT_POLICY, requiredTools: [], bannedRuleIds: [] } };
  if (typeof raw !== 'object' || Array.isArray(raw)) return failRes('invalid-policy', 'Policy must be a JSON object');
  const strList = (v, n) => v === undefined ? { ok: true, list: [] } : (!Array.isArray(v) ? failRes('invalid-policy', `Policy "${n}" must be an array`) : { ok: true, list: [...new Set(v.map((x) => String(x || '').trim()).filter(Boolean))].sort() });
  const intOrNull = (v, fb, n) => v === undefined ? { ok: true, value: fb } : (v === null ? { ok: true, value: null } : (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? { ok: true, value: v } : failRes('invalid-policy', `Policy "${n}" must be a non-negative integer or null`)));
  const req = strList(raw.requiredTools, 'requiredTools'); if (!req.ok) return req;
  const banned = strList(raw.bannedRuleIds, 'bannedRuleIds'); if (!banned.ok) return banned;
  const maxErr = intOrNull(raw.maxErrors, DEFAULT_POLICY.maxErrors, 'maxErrors'); if (!maxErr.ok) return maxErr;
  const maxWarn = intOrNull(raw.maxWarnings, DEFAULT_POLICY.maxWarnings, 'maxWarnings'); if (!maxWarn.ok) return maxWarn;
  return { ok: true, policy: { requiredTools: req.list, maxErrors: maxErr.value, maxWarnings: maxWarn.value, bannedRuleIds: banned.list, requireSuppressionJustification: raw.requireSuppressionJustification === undefined ? true : Boolean(raw.requireSuppressionJustification) } };
}

function loadPolicy(policyInput) {
  if (policyInput === undefined || policyInput === null) return normalizePolicy(null);
  if (typeof policyInput !== 'string') return normalizePolicy(policyInput);
  const r = readRegularFileAtomic(policyInput, MAX_POLICY_BYTES);
  if (!r.ok) return r;
  try { return normalizePolicy(JSON.parse(r.buffer.toString('utf8'))); } catch (err) { return failRes('invalid-policy-json', `Invalid policy JSON: ${err.message}`); }
}

function extractLocation(res) {
  const loc = Array.isArray(res.locations) ? res.locations.find((l) => l && l.physicalLocation) : null;
  const phys = loc && loc.physicalLocation;
  const uri = phys && phys.artifactLocation && typeof phys.artifactLocation.uri === 'string' ? phys.artifactLocation.uri.trim().replace(/\\/g, '/').replace(/^\.\//, '') : '';
  const startLine = phys && phys.region && Number.isInteger(phys.region.startLine) && phys.region.startLine > 0 ? phys.region.startLine : 0;
  return { uri, startLine };
}

function buildMergedSarif(entries, ruleMap, meta) {
  const toSarifResult = (e) => {
    const item = { ruleId: e.ruleId, level: e.level, message: { text: e.message || e.ruleId }, properties: { dedupKey: e.dedupKey, tools: e.tools } };
    if (e.uri || e.startLine > 0) item.locations = [{ physicalLocation: { artifactLocation: { uri: e.uri || 'unknown' }, ...(e.startLine > 0 ? { region: { startLine: e.startLine } } : {}) } }];
    if (e.suppressions.length > 0) item.suppressions = e.suppressions;
    return item;
  };
  const tools = Array.isArray(meta.toolsIngested) ? meta.toolsIngested : [];
  if (tools.length === 0) {
    const rules = [...ruleMap.values()].sort((a, b) => a.id.localeCompare(b.id));
    return { $schema: SARIF_SCHEMA, version: SARIF_VERSION, runs: [{ tool: { driver: { name: TOOL_NAME, version: PKG_VERSION, informationUri: TOOL_INFO_URI, rules } }, results: entries.map(toSarifResult), properties: meta }], properties: meta };
  }
  // One run per source tool so attribution survives the merge; a result several tools reported appears in each of their runs.
  const runs = tools.map((tool) => {
    const mine = entries.filter((e) => e.tools.some((t) => t.toLowerCase() === tool.toLowerCase()));
    const ids = new Set(mine.map((e) => e.ruleId));
    const rules = [...ruleMap.values()].filter((r) => ids.has(r.id)).sort((a, b) => a.id.localeCompare(b.id));
    return { tool: { driver: { name: tool, rules } }, results: mine.map(toSarifResult), properties: { mergedBy: `${TOOL_NAME} ${PKG_VERSION}`, sourceTool: tool } };
  });
  return { $schema: SARIF_SCHEMA, version: SARIF_VERSION, runs, properties: { ...meta, mergedBy: `${TOOL_NAME} ${PKG_VERSION}`, informationUri: TOOL_INFO_URI } };
}

function buildReport(b) {
  const violations = b.violations || [];
  const notChecked = b.notChecked || [];
  const verdict = notChecked.length > 0 ? 'NOT CHECKED' : (violations.some((v) => v.severity === 'BLOCKED') ? 'BLOCKED' : (violations.some((v) => v.severity === 'ADVISORY') ? 'ADVISORY' : 'PASSED'));
  const exitCode = verdict === 'NOT CHECKED' ? 2 : (verdict === 'BLOCKED' ? 1 : 0);
  const policyDigestSha256 = sha256Hex(canonicalJson(b.policy));
  const counts = b.counts || { rawResults: 0, deduplicatedResults: 0, duplicatesRemoved: 0, activeErrors: 0, activeWarnings: 0, suppressed: 0, unjustifiedSuppressions: 0 };
  const mergedSarif = b.mergedSarif || buildMergedSarif([], new Map(), { verdict, toolsIngested: [], filesIngested: 0, policyDigestSha256 });
  const mergedSarifSha256 = sha256Hex(canonicalJson(mergedSarif));
  const core = { verdict, filesIngested: b.filesIngested || [], toolsIngested: b.toolsIngested || [], counts, policy: b.policy, violations, notChecked, policyDigestSha256, mergedSarifSha256 };
  return { schema: SARIF_POLICY_PREDICATE_TYPE, ...core, exitCode, inDir: b.inDir || null, evaluationDigestSha256: sha256Hex(canonicalJson(core)), evaluatedAt: b.evaluatedAt || new Date().toISOString(), mergedSarif };
}

function evaluateSarifPolicy(inDir, opts = {}) {
  const polRes = loadPolicy(opts.policy);
  const basePolicy = polRes.ok ? polRes.policy : { ...DEFAULT_POLICY, requiredTools: [], bannedRuleIds: [] };
  const abort = (target, reason) => buildReport({ inDir, policy: basePolicy, notChecked: [{ path: target, reason }], evaluatedAt: opts.evaluatedAt });
  if (!polRes.ok) return abort(typeof opts.policy === 'string' ? opts.policy : 'policy', `${polRes.code}:${polRes.reason}`);
  const discovered = collectSarifFiles(inDir);
  if (!discovered.ok) return abort(String(inDir || '<missing>'), `${discovered.code}:${discovered.reason}`);
  if (discovered.files.length === 0) return abort(String(inDir), 'no-sarif-files:No .sarif or .sarif.json files found');

  const toolsMap = new Map(); const ruleMap = new Map(); const dedup = new Map(); const filesIngested = [];
  let rawResults = 0; let duplicatesRemoved = 0;
  for (const f of discovered.files) {
    const read = readRegularFileAtomic(f.absPath, opts.maxBytes || MAX_SARIF_BYTES);
    if (!read.ok) return abort(f.relPath, `${read.code}:${read.reason}`);
    let doc;
    try { doc = JSON.parse(read.buffer.toString('utf8')); } catch (err) { return abort(f.relPath, `invalid-json:${err.message}`); }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.version !== SARIF_VERSION || !Array.isArray(doc.runs)) return abort(f.relPath, 'invalid-sarif:Expected SARIF version "2.1.0" with runs[] array');
    filesIngested.push(f.relPath);
    for (const run of doc.runs) {
      if (!run || typeof run !== 'object' || !run.tool || !run.tool.driver || typeof run.tool.driver.name !== 'string' || !run.tool.driver.name.trim()) return abort(f.relPath, 'invalid-sarif:Run missing tool.driver.name');
      const toolName = run.tool.driver.name.trim();
      toolsMap.set(toolName.toLowerCase(), toolName);
      const runRuleLevels = new Map();
      for (const rule of Array.isArray(run.tool.driver.rules) ? run.tool.driver.rules : []) {
        if (!rule || typeof rule.id !== 'string' || !rule.id.trim()) continue;
        const rid = rule.id.trim();
        runRuleLevels.set(rid, normalizeLevel(rule.defaultConfiguration && rule.defaultConfiguration.level, 'warning'));
        if (!ruleMap.has(rid)) ruleMap.set(rid, { id: rid, shortDescription: rule.shortDescription || { text: rid }, defaultConfiguration: { level: runRuleLevels.get(rid) } });
      }
      for (const res of Array.isArray(run.results) ? run.results : []) {
        if (!res || typeof res !== 'object') continue;
        rawResults += 1;
        const ruleId = String(res.ruleId || (res.rule && res.rule.id) || 'unknown-rule').trim();
        const { uri, startLine } = extractLocation(res);
        const level = normalizeLevel(res.level, runRuleLevels.get(ruleId) || 'warning');
        const message = String((res.message && (res.message.text || res.message.markdown)) || '').trim();
        const suppressions = Array.isArray(res.suppressions) ? res.suppressions : [];
        const isSuppressed = suppressions.length > 0;
        const hasUnjustified = suppressions.some((s) => !s || typeof s !== 'object' || typeof s.justification !== 'string' || !s.justification.trim());
        const dedupKey = `${ruleId}|${uri}|${startLine}`;
        const prev = dedup.get(dedupKey);
        if (prev) {
          duplicatesRemoved += 1; prev.tools.add(toolName);
          if (LEVEL_RANK[level] > LEVEL_RANK[prev.level]) prev.level = level;
          if (!prev.message && message) prev.message = message;
          prev.isSuppressed = prev.isSuppressed && isSuppressed;
          prev.hasUnjustified = prev.hasUnjustified || hasUnjustified;
          if (suppressions.length > 0) prev.suppressions.push(...suppressions);
        } else dedup.set(dedupKey, { dedupKey, ruleId, uri, startLine, level, message, isSuppressed, hasUnjustified, suppressions: [...suppressions], tools: new Set([toolName]) });
      }
    }
  }

  // Rule: nothing ingested is not a pass. SARIF with runs: [] carries no scanner evidence.
  if (toolsMap.size === 0) return abort(String(inDir), 'no-sarif-runs:SARIF files contained zero runs, so no scanner evidence was ingested');
  const entries = [...dedup.values()].map((e) => ({ ...e, tools: [...e.tools].sort() })).sort((a, b) => a.dedupKey.localeCompare(b.dedupKey));
  const toolsIngested = [...toolsMap.values()].sort((a, b) => a.localeCompare(b));
  const violations = []; const bannedSet = new Set(basePolicy.bannedRuleIds);
  let activeErrors = 0; let activeWarnings = 0; let suppressed = 0; let unjustifiedSuppressions = 0;
  for (const reqTool of basePolicy.requiredTools) {
    if (!toolsMap.has(reqTool.toLowerCase())) violations.push({ ruleId: 'sarif-required-tool-missing', severity: 'BLOCKED', tool: reqTool, message: `Required scanner tool "${reqTool}" missing from ingested SARIF runs` });
  }
  for (const e of entries) {
    if (e.hasUnjustified) {
      unjustifiedSuppressions += 1;
      if (basePolicy.requireSuppressionJustification) violations.push({ ruleId: 'sarif-unjustified-suppression', severity: 'BLOCKED', targetRuleId: e.ruleId, uri: e.uri, startLine: e.startLine, message: `Suppressed finding "${e.ruleId}" at ${e.uri || '<unknown>'}:${e.startLine} missing non-empty justification` });
    }
    if (e.isSuppressed) { suppressed += 1; continue; }
    if (e.level === 'error') activeErrors += 1;
    else if (e.level === 'warning') activeWarnings += 1;
    if (bannedSet.has(e.ruleId)) violations.push({ ruleId: 'sarif-banned-rule-triggered', severity: 'BLOCKED', targetRuleId: e.ruleId, uri: e.uri, startLine: e.startLine, message: `Banned rule "${e.ruleId}" triggered at ${e.uri || '<unknown>'}:${e.startLine}` });
  }
  if (typeof basePolicy.maxErrors === 'number' && activeErrors > basePolicy.maxErrors) violations.push({ ruleId: 'sarif-blocking-error-threshold', severity: 'BLOCKED', count: activeErrors, threshold: basePolicy.maxErrors, message: `Active unsuppressed error count (${activeErrors}) exceeds maxErrors (${basePolicy.maxErrors})` });
  if (typeof basePolicy.maxWarnings === 'number' && activeWarnings > basePolicy.maxWarnings) violations.push({ ruleId: 'sarif-warning-threshold-exceeded', severity: 'ADVISORY', count: activeWarnings, threshold: basePolicy.maxWarnings, message: `Active unsuppressed warning count (${activeWarnings}) exceeds maxWarnings (${basePolicy.maxWarnings})` });

  const counts = { rawResults, deduplicatedResults: entries.length, duplicatesRemoved, activeErrors, activeWarnings, suppressed, unjustifiedSuppressions };
  const verdictHint = violations.some((v) => v.severity === 'BLOCKED') ? 'BLOCKED' : (violations.some((v) => v.severity === 'ADVISORY') ? 'ADVISORY' : 'PASSED');
  const mergedSarif = buildMergedSarif(entries, ruleMap, { verdict: verdictHint, toolsIngested, filesIngested: filesIngested.length, ...counts, policyDigestSha256: sha256Hex(canonicalJson(basePolicy)) });
  return buildReport({ inDir, filesIngested, toolsIngested, counts, policy: basePolicy, violations, notChecked: [], mergedSarif, evaluatedAt: opts.evaluatedAt });
}

function summarizeReport(report) { const { mergedSarif: _omit, ...summary } = report; return summary; }

function renderMarkdown(report) {
  const c = report.counts || {};
  const lines = [`# SARIF Policy Evaluation: ${report.verdict}`, `- **Files:** ${report.filesIngested.length} | **Tools:** ${report.toolsIngested.join(', ') || 'none'}`, `- **Findings:** ${c.deduplicatedResults || 0} unique (${c.duplicatesRemoved || 0} deduped), ${c.activeErrors || 0} errors, ${c.activeWarnings || 0} warnings, ${c.suppressed || 0} suppressed`, `- **Evaluation SHA-256:** \`${report.evaluationDigestSha256}\``];
  if (report.violations.length > 0) lines.push('', '## Policy Violations', ...report.violations.map((v) => `- **[${v.severity}]** \`${v.ruleId}\`: ${v.message}`));
  if (report.notChecked.length > 0) lines.push('', '## Not Checked', ...report.notChecked.map((n) => `- \`${n.path}\` (${n.reason})`));
  return `${lines.join('\n')}\n`;
}

function signSarifPolicyReport(report, privateKeyPem) {
  if (!report || typeof report !== 'object' || !VALID_VERDICTS.has(report.verdict)) throw new TypeError('Valid SARIF policy evaluation report is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: path.basename(String(report.inDir || 'sarif-bundle')), digest: { sha256: report.evaluationDigestSha256 } }], predicateType: SARIF_POLICY_PREDICATE_TYPE, predicate: summarizeReport(report) }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifySarifPolicyEnvelope(envelope, publicKeyPem) {
  const fail = (reason, configError = false) => ({ ok: false, verified: false, configError, reason });
  if (!envelope || typeof envelope !== 'object' || envelope.payloadType !== DSSE_PAYLOAD_TYPE || !Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('Invalid DSSE v1 envelope');
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Public key must be ed25519, got "${pubKey.asymmetricKeyType}"`, true);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`, true); }
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('DSSE payload is not valid canonical base64');
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const verifiedSig = envelope.signatures.some((e) => e && typeof e === 'object' && (!e.keyid || !String(e.keyid).trim() || safeHexEqual(String(e.keyid).trim(), expectedKeyId)) && (() => { const s = decodeStrictBase64(e.sig); return Boolean(s && s.length === 64 && crypto.verify(null, pae, pubKey, s)); })());
  if (!verifiedSig) return fail('Ed25519 DSSE PAE signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== SARIF_POLICY_PREDICATE_TYPE) return fail('Unexpected in-toto statement or predicateType');
  const pred = statement.predicate;
  if (!pred || !VALID_VERDICTS.has(pred.verdict)) return fail('Invalid evaluation predicate verdict');
  if (pred.verdict === 'PASSED' && ((Array.isArray(pred.violations) && pred.violations.some((v) => v && v.severity === 'BLOCKED')) || (Array.isArray(pred.notChecked) && pred.notChecked.length > 0))) return fail('Honesty violation in attested evaluation report');
  const coreDigest = sha256Hex(canonicalJson({ verdict: pred.verdict, filesIngested: pred.filesIngested, toolsIngested: pred.toolsIngested, counts: pred.counts, policy: pred.policy, violations: pred.violations, notChecked: pred.notChecked, policyDigestSha256: pred.policyDigestSha256, mergedSarifSha256: pred.mergedSarifSha256 }));
  if (!safeHexEqual(coreDigest, pred.evaluationDigestSha256)) return fail('Evaluation digest mismatch in attested predicate');
  return { ok: true, verified: true, keyId: expectedKeyId, verdict: pred.verdict, evaluationDigestSha256: pred.evaluationDigestSha256, mergedSarifSha256: pred.mergedSarifSha256, statement };
}

module.exports = { SARIF_SCHEMA, SARIF_VERSION, SARIF_POLICY_PREDICATE_TYPE, DEFAULT_POLICY, readRegularFileAtomic, writeFileAtomic, collectSarifFiles, loadPolicy, evaluateSarifPolicy, summarizeReport, renderMarkdown, signSarifPolicyReport, verifySarifPolicyEnvelope };
