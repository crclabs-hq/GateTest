'use strict';
// Stale-doc checker (GT-F.150): living doc date lag + dead refs. Three-state: 'passed' | 'found' | 'not_checked'.
const fs = require('fs');
const path = require('path');
const { gitSync } = require('./hosted-mode');
const { honoured } = require('./inline-markers');
const MS_PER_DAY = 86400000;
const DEFAULT_MANIFEST = 'docs/LIVING-DOCS.json';
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DOC_DATE_RES = [
  /\blast\s+updated\b[^0-9\n]{0,16}(\d{4}-\d{2}-\d{2})/i, /\bupdated\s*[:(\-–—]\s*(?:\*\*)?(\d{4}-\d{2}-\d{2})/i,
  /\bstatus\b[^\n]{0,40}(\d{4}-\d{2}-\d{2})/i, /\brefreshed\b[^0-9\n]{0,16}(\d{4}-\d{2}-\d{2})/i,
];
const REPO_PREFIX_RE = /^(?:src|scripts|website|infra|docs|bin|lib|tests|integrations|packs)\//;
const SYSTEMD_UNIT_RE = /^gatetest-[a-z0-9@._-]+\.(?:service|timer)$/;
const ENV_VAR_RE = /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/;
const PORT_HOST_RE = /`(?:https?:\/\/)?(?:localhost|\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})(?:\/[^`]*)?`/g;
const PORT_WORD_RE = /\bport\s+`?(\d{2,5})`?\b/gi;
const SKIP_TOKEN_RE = /[\s*?<>{}$()|=\\,;~]|:\/\/|^[/@]|\.\.|^[A-Za-z][\w-]*:/;
const PLACEHOLDER_RE = /\b[vV]?X\.Y\.Z\b|\bYYYY\b|\bNNN\b/;
const GENERATED_RE = /(^|\/)(?:node_modules|\.next|\.git|\.env\.local)(\/|$)/;

function parseIsoDateMs(value) {
  const m = ISO_DATE_RE.exec(String(value || '').trim());
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(ms).toISOString().slice(0, 10) === m[0] ? ms : null;
}

function proseLines(text) {
  const out = [];
  let fenced = false;
  String(text || '').split(/\r?\n/).forEach((line, idx) => {
    if (/^\s*(?:```|~~~)/.test(line)) fenced = !fenced;
    else if (!fenced && !honoured('retired-ok', /retired-ok/i.test(line))) out.push({ line: idx + 1, text: line });
  });
  return out;
}

const isHistoricalDoc = (docPath, text) => { const n = String(docPath || '').replace(/\\/g, '/'); return n === 'HISTORY.md' || n.endsWith('/HISTORY.md') || /archived\s+snapshot/i.test(String(text || '').split(/\r?\n/, 1)[0] || ''); };
function extractDocDate(text) {
  let best = null;
  for (const { line, text: src } of proseLines(text)) for (const re of DOC_DATE_RES) {
    const m = re.exec(src);
    const ms = m ? parseIsoDateMs(m[1]) : null;
    if (ms !== null && (!best || ms > best.ms)) best = { date: m[1], ms, line, raw: m[0] };
  }
  return best ? { date: best.date, line: best.line, raw: best.raw } : null;
}
function toGitPathspec(pattern) {
  const norm = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return '';
  return norm.endsWith('/**') ? norm.slice(0, -3) : norm.endsWith('/') ? norm.replace(/\/+$/, '') : /[*?]/.test(norm) ? `:(glob)${norm}` : norm;
}
const gitRun = (root, args) => gitSync(['-c', 'core.fsmonitor=false', ...args], { hosted: false, cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function readShallowBoundary(root) {
  try {
    if (gitRun(root, ['rev-parse', '--is-shallow-repository']) !== 'true') return null;
    const file = path.resolve(root, gitRun(root, ['rev-parse', '--git-path', 'shallow']));
    return new Set(fs.readFileSync(file, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
  } catch (err) { return err ? new Set() : new Set(); } // error-ok — fallback handled by git log below
}

function defaultGetNewestCommitDate(paths, root) {
  const nc = (reason) => ({ status: 'not_checked', reason });
  try { if (gitRun(root, ['rev-parse', '--is-inside-work-tree']) !== 'true') return nc('directory is not inside a git work tree'); } catch (err) { return nc(`git history unavailable: ${err.message.split('\n')[0]}`); }
  const specs = (paths || []).map(toGitPathspec).filter(Boolean);
  if (!specs.length) return nc('no covered paths specified');
  const shallow = readShallowBoundary(root);
  let out;
  try { out = gitRun(root, ['log', '-1', '--format=%H\t%cs', '--', ...specs]); } catch (err) { return nc(`git log failed: ${err.message.split('\n')[0]}`); }
  if (!out) return nc(shallow ? 'shallow git history: commit date unavailable' : 'no git commits found for covered paths');
  const [sha, date] = out.split('\t');
  if (shallow && (shallow.size === 0 || shallow.has(sha))) return nc('shallow git history truncates commit dates');
  return parseIsoDateMs(date) === null ? nc(`unparseable git commit date "${date}"`) : { status: 'ok', date };
}

function normalizeCommitResult(raw) {
  if (raw == null) return { status: 'not_checked', reason: 'commit date unavailable' };
  if (typeof raw === 'string') return parseIsoDateMs(raw) === null ? { status: 'not_checked', reason: `invalid commit date "${raw}"` } : { status: 'ok', date: raw };
  if (raw.status === 'not_checked') return { status: 'not_checked', reason: raw.reason || 'git history unavailable' };
  if (typeof raw.date === 'string' && parseIsoDateMs(raw.date) !== null) return { status: 'ok', date: raw.date, laggingPaths: raw.laggingPaths };
  return { status: 'not_checked', reason: raw.reason || 'commit date unavailable' };
}

function findLaggingPaths(covers, docMs, graceMs, resolveDate) {
  if (covers.length <= 1) return [...covers];
  const lagging = covers.filter((cover) => {
    const res = normalizeCommitResult(resolveDate([cover]));
    return res.status === 'ok' && parseIsoDateMs(res.date) - docMs > graceMs;
  });
  return lagging.length ? lagging : [...covers];
}

function loadManifest(root, manifest, manifestPath) {
  if (manifest && Array.isArray(manifest.docs)) return { ok: true, docs: manifest.docs };
  const fullPath = path.isAbsolute(manifestPath) ? manifestPath : path.join(root, manifestPath);
  try {
    const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    return parsed && Array.isArray(parsed.docs) ? { ok: true, docs: parsed.docs } : { ok: false, reason: `${manifestPath} has no "docs" array` };
  } catch (err) { return { ok: false, reason: `failed to read ${manifestPath}: ${err.message}` }; }
}

function validateEntryDoc(entry, idx, manifestPath) {
  const doc = entry && typeof entry === 'object' ? entry.path : undefined;
  return typeof doc === 'string' && doc.trim() ? { ok: true, doc } : { ok: false, doc: `${manifestPath}#docs[${idx}]`, reason: 'malformed manifest entry: path must be a non-empty string' };
}
function isBrokenSymlink(full) {
  try { return fs.lstatSync(full).isSymbolicLink(); } catch (err) { return err ? false : false; } // error-ok — absent path is not a broken symlink
}
function readDocFile(root, doc) {
  const full = path.join(root, doc);
  try {
    if (!fs.statSync(full).isFile()) return { ok: false, reason: 'living doc path is not a regular file' };
    return { ok: true, text: fs.readFileSync(full, 'utf8') };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: false, reason: isBrokenSymlink(full) ? 'living doc is a broken symlink' : 'living doc file not found on disk' };
    return { ok: false, reason: `failed to read living doc: ${(err && (err.code || err.message)) || 'unknown error'}` };
  }
}

function checkLivingDocLag({ root = process.cwd(), manifest = null, manifestPath = DEFAULT_MANIFEST, graceDays = 0, severity = 'warning', getNewestCommitDate = null } = {}) {
  const loaded = loadManifest(root, manifest, manifestPath);
  if (!loaded.ok) return { status: 'not_checked', checkedDocs: 0, findings: [], notChecked: [{ doc: manifestPath, reason: loaded.reason }] };
  const findings = [];
  const notChecked = [];
  let checkedDocs = 0;
  const graceMs = Math.max(0, Number(graceDays) || 0) * MS_PER_DAY;
  const resolveDate = (paths, doc) => (getNewestCommitDate ? getNewestCommitDate(paths, { root, doc }) : defaultGetNewestCommitDate(paths, root));
  loaded.docs.forEach((entry, idx) => {
    const valid = validateEntryDoc(entry, idx, manifestPath);
    if (!valid.ok) { notChecked.push({ doc: valid.doc, reason: valid.reason }); return; }
    const { doc } = valid;
    const fileRes = readDocFile(root, doc);
    if (!fileRes.ok) { notChecked.push({ doc, reason: fileRes.reason }); return; }
    const covers = Array.isArray(entry.covers) ? entry.covers : [];
    if (!covers.length || isHistoricalDoc(doc, fileRes.text)) return;
    const docDateInfo = extractDocDate(fileRes.text);
    if (!docDateInfo) return;
    const commitRes = normalizeCommitResult(resolveDate(covers, doc));
    if (commitRes.status === 'not_checked') { notChecked.push({ doc, reason: commitRes.reason }); return; }
    checkedDocs += 1;
    const docMs = parseIsoDateMs(docDateInfo.date);
    if (parseIsoDateMs(commitRes.date) - docMs > graceMs) {
      const laggingPaths = Array.isArray(commitRes.laggingPaths) && commitRes.laggingPaths.length ? commitRes.laggingPaths : findLaggingPaths(covers, docMs, graceMs, (p) => resolveDate(p, doc));
      findings.push({ rule: 'stale-doc:date-lag', doc, docDate: docDateInfo.date, newestCodeDate: commitRes.date, laggingPaths, severity, message: `${doc} (${docDateInfo.date}) lags newest covered code commit (${commitRes.date}) for ${laggingPaths.join(', ')}` });
    }
  });
  if (!findings.length && !notChecked.length && checkedDocs === 0) notChecked.push({ doc: manifestPath, reason: 'no living docs with date headers and covered paths were checked' });
  return { status: findings.length ? 'found' : notChecked.length ? 'not_checked' : 'passed', checkedDocs, findings, notChecked };
}

function discoverSystemdUnits(root, notChecked = null) {
  const units = new Set();
  for (const rel of ['infra/systemd', 'scripts/deploy/systemd']) {
    const dir = path.join(root, rel);
    try {
      if (!fs.statSync(dir).isDirectory()) { if (notChecked) notChecked.push({ doc: rel, reason: 'systemd path is not a directory' }); continue; }
      for (const name of fs.readdirSync(dir)) if (/\.(?:service|timer|socket|path)$/.test(name)) units.add(name);
    } catch (err) {
      if (err && err.code !== 'ENOENT' && notChecked) notChecked.push({ doc: rel, reason: `failed to read systemd dir: ${err.code || err.message}` });
    }
  }
  return units;
}

function checkBacktickToken(doc, line, rawToken, ctx, findings) {
  const tok = rawToken.trim();
  if (!tok || SKIP_TOKEN_RE.test(tok) || PLACEHOLDER_RE.test(tok) || ctx.isAllowed(tok)) return;
  if (SYSTEMD_UNIT_RE.test(tok)) {
    if (!ctx.units.has(tok) && !ctx.units.has(tok.replace(/@[^@.]+\./, '@.'))) findings.push({ rule: 'stale-doc:deleted-systemd-unit', doc, line, reference: tok, severity: 'error', message: `${doc}:${line} references unknown or deleted systemd unit \`${tok}\`` });
    return;
  }
  const clean = tok.replace(/^\.\//, '').replace(/(?::\d+(?:-\d+)?|#.*)$/, '');
  if (REPO_PREFIX_RE.test(clean) && !GENERATED_RE.test(clean) && !ctx.isAllowed(clean) && !ctx.fileExists(clean)) {
    findings.push({ rule: 'stale-doc:deleted-file', doc, line, reference: tok, severity: 'error', message: `${doc}:${line} references deleted or missing file \`${tok}\`` });
    return;
  }
  if (ctx.envVars && tok.length >= 4 && ENV_VAR_RE.test(tok) && !ctx.envVars.has(tok)) findings.push({ rule: 'stale-doc:deleted-env-var', doc, line, reference: tok, severity: 'warning', message: `${doc}:${line} references unknown or retired env var \`${tok}\`` });
}

function checkPortReferences(doc, line, src, ctx, findings) {
  if (!ctx.ports) return;
  const seen = new Set();
  for (const re of [PORT_HOST_RE, PORT_WORD_RE]) {
    for (const m of src.matchAll(re)) {
      const portStr = m[1];
      const num = Number(portStr);
      if (num < 1 || num > 65535 || seen.has(portStr) || ctx.isAllowed(portStr)) continue;
      seen.add(portStr);
      if (!ctx.ports.has(portStr)) findings.push({ rule: 'stale-doc:stale-port', doc, line, reference: portStr, severity: 'warning', message: `${doc}:${line} references unknown or stale port ${portStr}` });
    }
  }
}

function checkDeadDocReferences(doc, text, { root = process.cwd(), fileExists = null, knownSystemdUnits = null, knownEnvVars = null, knownPorts = null, allowReferences = null } = {}) {
  if (isHistoricalDoc(doc, text)) return { doc, findings: [] };
  const allowSet = allowReferences ? new Set(allowReferences) : new Set();
  const ctx = {
    units: knownSystemdUnits ? new Set(knownSystemdUnits) : discoverSystemdUnits(root),
    envVars: knownEnvVars ? new Set(knownEnvVars) : null,
    ports: knownPorts ? new Set([...knownPorts].map(String)) : null,
    fileExists: fileExists || ((rel) => fs.existsSync(path.join(root, rel))),
    isAllowed: (ref) => allowSet.has(ref) || allowSet.has(`${doc}|${ref}`),
  };
  const findings = [];
  for (const { line, text: src } of proseLines(text)) {
    for (const m of src.matchAll(/`([^`]+)`/g)) checkBacktickToken(doc, line, m[1], ctx, findings);
    checkPortReferences(doc, line, src, ctx, findings);
  }
  return { doc, findings };
}

function checkStaleDocs(options = {}) {
  const root = options.root || process.cwd();
  const manifestPath = options.manifestPath || DEFAULT_MANIFEST;
  const loaded = loadManifest(root, options.manifest, manifestPath);
  if (!loaded.ok) return { status: 'not_checked', checkedDocs: 0, findings: [], notChecked: [{ doc: manifestPath, reason: loaded.reason }] };
  const lag = checkLivingDocLag({ ...options, root, manifest: { docs: loaded.docs }, manifestPath });
  const refFindings = [];
  const notChecked = [...lag.notChecked];
  const seenNotChecked = new Set(notChecked.map((n) => n.doc));
  const addNotChecked = (doc, reason) => { if (!seenNotChecked.has(doc)) { seenNotChecked.add(doc); notChecked.push({ doc, reason }); } };
  const checkedSet = new Set();
  const unitErrors = [];
  const units = options.knownSystemdUnits ? new Set(options.knownSystemdUnits) : discoverSystemdUnits(root, unitErrors);
  unitErrors.forEach((item) => addNotChecked(item.doc, item.reason));
  loaded.docs.forEach((entry, idx) => {
    const valid = validateEntryDoc(entry, idx, manifestPath);
    if (!valid.ok) { addNotChecked(valid.doc, valid.reason); return; }
    const fileRes = readDocFile(root, valid.doc);
    if (!fileRes.ok) { addNotChecked(valid.doc, fileRes.reason); return; }
    if (!valid.doc.endsWith('.md')) return;
    checkedSet.add(valid.doc);
    refFindings.push(...checkDeadDocReferences(valid.doc, fileRes.text, { ...options, root, knownSystemdUnits: units }).findings);
  });
  const findings = [...lag.findings, ...refFindings];
  const checkedDocs = Math.max(checkedSet.size, lag.checkedDocs);
  if (!findings.length && !notChecked.length && checkedDocs === 0) addNotChecked(manifestPath, 'no living docs were checked');
  return { status: findings.length ? 'found' : notChecked.length ? 'not_checked' : 'passed', checkedDocs, findings, notChecked };
}

module.exports = { DEFAULT_MANIFEST, parseIsoDateMs, proseLines, isHistoricalDoc, extractDocDate, discoverSystemdUnits, defaultGetNewestCommitDate, checkLivingDocLag, checkDeadDocReferences, checkStaleDocs };
