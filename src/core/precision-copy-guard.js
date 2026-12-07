'use strict';

const fs = require('fs');
const path = require('path');

const RULES = Object.freeze({ HAND_TYPED_PRECISION_PCT: 'precision-copy:hand-typed-precision-pct', HAND_TYPED_FP_RATE: 'precision-copy:hand-typed-fp-rate', HAND_TYPED_RECALL_RATIO: 'precision-copy:hand-typed-recall-ratio' });
const GENERATED_DATA_MODULES = Object.freeze(['public-precision-page-data', 'rule-standing.json', 'site-stats.json', 'precision.json']);
const DEFAULT_ALLOWLIST = Object.freeze([]);
const SKIP_DIRS = new Set(['node_modules', '.next', '.git', 'dist', 'build', 'coverage']);
const EXCLUDED_PREFIXES = ['website/app/legal/'];
const MSG = { pct: 'Hand-typed precision/recall percentage in shipped copy; import from generated JSON instead.', fp: 'Hand-typed false-positive/noise percentage in shipped copy; import from generated JSON instead.', ratio: 'Hand-typed recall/precision ratio in shipped copy; import from generated JSON instead.' };

// Strictly O(N) regexes: every quantifier is bounded (zero * or + quantifiers).
const PATTERNS = Object.freeze([
  { ruleId: RULES.HAND_TYPED_PRECISION_PCT, reason: MSG.pct, regex: /(?:(?:<=|>=|≤|≥|~|(?<![a-zA-Z0-9"'])(?:<|>))\s{0,2})?(?<![\w.])\d{1,3}(?:\.\d{1,3})?\s{0,2}%\s{1,4}(?:[a-z-]{1,20}\s{1,4})?(?:precision|recall|accuracy)\b/gi },
  { ruleId: RULES.HAND_TYPED_PRECISION_PCT, reason: MSG.pct, regex: /\b(?:precision|recall|accuracy)\s{0,4}(?:of|is|at|:|=|>=?|<=?|≥|≤|~)\s{0,4}(?:>=?|<=?|≥|≤|~)?\s{0,4}\d{1,3}(?:\.\d{1,3})?\s{0,2}%/gi },
  { ruleId: RULES.HAND_TYPED_FP_RATE, reason: MSG.fp, regex: /(?:(?:<=|>=|≤|≥|~|(?<![a-zA-Z0-9"'])(?:<|>))\s{0,2})?(?<![\w.])\d{1,3}(?:\.\d{1,3})?\s{0,2}%\s{1,4}(?:false[- ]positives?|fps?\b|noise\b)/gi },
  { ruleId: RULES.HAND_TYPED_FP_RATE, reason: MSG.fp, regex: /\b(?:false[- ]positives?(?:\s{1,2}rate)?|fps?(?:\s{1,2}rate)?|noise\s{1,2}rate)\s{0,4}(?:of|is|at|:|=|<=?|>=?|≤|≥|~)\s{0,4}(?:<=?|>=?|≤|≥|~)?\s{0,4}\d{1,3}(?:\.\d{1,3})?\s{0,2}%/gi },
  { ruleId: RULES.HAND_TYPED_RECALL_RATIO, reason: MSG.ratio, regex: /\b(?:\d{1,3},\d{3}|\d{1,5})\s{0,3}(?:of|\/)\s{0,3}(?:\d{1,3},\d{3}|\d{1,5})\s{1,4}(?:[a-z-]{1,20}\s{1,4})?(?:recall|precision|false[- ]positives?|fps?\b|planted|vulns?|vulnerabilities|bugs?|java\b)/gi },
  { ruleId: RULES.HAND_TYPED_RECALL_RATIO, reason: MSG.ratio, regex: /\b(?:recall|precision)\s{0,4}(?:of|is|at|:|=)?\s{0,4}(?:\d{1,3},\d{3}|\d{1,5})\s{0,3}(?:of|\/)\s{0,3}(?:\d{1,3},\d{3}|\d{1,5})\b/gi },
  { ruleId: RULES.HAND_TYPED_RECALL_RATIO, reason: MSG.ratio, regex: /\b0\s{1,4}of\s{1,4}(?:[1-9]\d{0,2},\d{3}|[1-9]\d{1,5})\b/gi },
]);

const INLINE_TAG_RE = /<\/?(?:span|strong|em|code|b|i|small|mark|u)(?:\s[^>\n]{0,200})?>/gi;
const MD_EMPH_RE = /\*{1,3}|__|`/g;
const BABEL_OPTS = Object.freeze({ sourceType: 'module', plugins: ['typescript', 'jsx'], tokens: false });
const DATED_COMMENT_BODY_RE = /^\s*precision-copy-dated:\s*(20\d{2}-\d{2}-\d{2})\s*$/i;
const STANDALONE_MD_DATED_RE = /^\s*<!--\s*precision-copy-dated:\s*(20\d{2}-\d{2}-\d{2})\s*-->\s*$/i;
const STANDALONE_TSX_LINE_RE = /^(?:\{\s*\})?$/;
const ISO_DATE_RE = /\b(20\d{2}-\d{2}-\d{2})\b/g;
const HISTORICAL_CUES_RE = /\b(?:measured\s{1,3}on|recorded\s{1,3}on|snapshot|as\s{1,3}of|historical\s{1,3}measurement)\b/i;
const GENERATED_IMPORT_RE = /(?:from|require\()\s{0,4}['"][^'"]{1,200}(?:public-precision-page-data|rule-standing\.json|site-stats\.json|precision\.json)['"]/;
const norm = (p) => String(p).split(path.sep).join('/');
const maskKeepNl = (s) => s.replace(/[^\n\r]/g, ' ');

let _babelParser;
function loadBabelParser(rootDir) {
  if (_babelParser) return _babelParser;
  const dirs = [null, path.resolve(__dirname, '..', '..', 'website')];
  if (rootDir) dirs.push(rootDir, path.join(rootDir, 'website'));
  for (const e of (process.env.NODE_PATH || '').split(path.delimiter).filter(Boolean)) dirs.push(e, path.resolve(e, '..', 'website'));
  for (const dir of dirs) {
    try {
      const mod = require(dir ? require.resolve('@babel/parser', { paths: [dir] }) : '@babel/parser');
      if (mod && typeof mod.parse === 'function') { _babelParser = mod; return mod; }
    } catch (err) { if (!err || err.code !== 'MODULE_NOT_FOUND') throw err; }
  }
  return null;
}

function isValidIsoDate(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = mo >= 1 && mo <= 12 && d >= 1 && d <= 31 ? new Date(Date.UTC(y, mo - 1, d)) : null;
  return Boolean(dt && dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d);
}

function maskCommentSpans(src, comments) {
  if (!Array.isArray(comments) || comments.length === 0) return src;
  const parts = [];
  let cur = 0;
  for (const c of comments.slice().sort((a, b) => a.start - b.start)) {
    if (typeof c.start !== 'number' || typeof c.end !== 'number' || c.end <= cur) continue;
    const from = Math.max(c.start, cur);
    if (from > cur) parts.push(src.slice(cur, from));
    parts.push(maskKeepNl(src.slice(from, c.end)));
    cur = c.end;
  }
  if (cur < src.length) parts.push(src.slice(cur));
  return parts.join('');
}

/** Lossless AST-backed TSX comment stripper using @babel/parser comment spans. */
function parseAndStripTsx(src, options = {}) {
  const parser = options && Object.prototype.hasOwnProperty.call(options, 'babelParser') ? options.babelParser : loadBabelParser(options && options.rootDir);
  if (!parser || typeof parser.parse !== 'function') {
    throw Object.assign(new Error('babel_parser_unavailable: @babel/parser is required to parse .tsx files'), { code: 'BABEL_PARSER_UNAVAILABLE' });
  }
  let ast;
  try { ast = parser.parse(src, BABEL_OPTS); } catch (cause) {
    throw Object.assign(new Error(`parse_failed: ${String((cause && cause.message) || cause).split('\n')[0]}`), { code: 'TSX_PARSE_FAILED' });
  }
  const comments = Array.isArray(ast.comments) ? ast.comments : [];
  const stripped = maskCommentSpans(src, comments), strippedLines = stripped.split(/\r?\n/);
  const perLine = new Map();
  for (const c of comments) {
    for (let ln = c?.loc?.start?.line || 0, end = c?.loc?.end?.line || 0; ln > 0 && ln <= end; ln += 1) perLine.set(ln, (perLine.get(ln) || 0) + 1);
  }
  const datedNextLineIdx = new Set();
  for (const c of comments) {
    if (!c?.loc?.start || c.loc.start.line !== c.loc.end?.line || perLine.get(c.loc.start.line) !== 1) continue;
    const m = DATED_COMMENT_BODY_RE.exec(c.value || '');
    if (!m || !isValidIsoDate(m[1])) continue;
    const rem = (strippedLines[c.loc.start.line - 1] || '').trim();
    if (c.type === 'CommentLine' ? rem === '' : STANDALONE_TSX_LINE_RE.test(rem)) datedNextLineIdx.add(c.loc.start.line);
  }
  return { stripped, strippedLines, datedNextLineIdx };
}

const stripTsxComments = (src, options = {}) => parseAndStripTsx(String(src), options).stripped;

function stripMdComments(src) {
  let out = '';
  for (let i = 0; i < src.length;) {
    const start = src.indexOf('<!--', i);
    if (start === -1) return out + src.slice(i);
    const end = src.indexOf('-->', start + 4), stop = end === -1 ? src.length : end + 3;
    out += src.slice(i, start) + maskKeepNl(src.slice(start, stop)); i = stop;
  }
  return out;
}

const normalizeCopyLine = (line) => line.replace(INLINE_TAG_RE, ' ').replace(MD_EMPH_RE, ' ').replace(/[ \t]+/g, ' ').trim();

function isDatedRecord(strippedLine, hasPrevDatedComment) {
  if (hasPrevDatedComment) return true;
  if (!HISTORICAL_CUES_RE.test(strippedLine)) return false;
  ISO_DATE_RE.lastIndex = 0;
  let m;
  while ((m = ISO_DATE_RE.exec(strippedLine)) !== null) if (isValidIsoDate(m[1])) return true;
  return false;
}

const isStandaloneMdDated = (line) => { const m = STANDALONE_MD_DATED_RE.exec(line || ''); return Boolean(m && isValidIsoDate(m[1])); };

const isAllowlisted = (rel, lineNum, matchText, allowlist) => allowlist.some((e) => e.file === rel && (typeof e.line !== 'number' || e.line === lineNum) && (!(e.pattern instanceof RegExp) || e.pattern.test(matchText)) && (typeof e.pattern !== 'string' || matchText.includes(e.pattern)));

function findMatchesOnText(text) {
  const raw = [];
  for (const pat of PATTERNS) {
    pat.regex.lastIndex = 0;
    let m;
    while ((m = pat.regex.exec(text)) !== null) {
      if (m[0].length === 0) { pat.regex.lastIndex += 1; continue; }
      const trimmed = m[0].trim();
      if (!trimmed) continue;
      const s = m.index + m[0].indexOf(trimmed);
      raw.push({ start: s, end: s + trimmed.length, ruleId: pat.ruleId, match: trimmed, reason: pat.reason });
    }
  }
  raw.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const deduped = [];
  for (const c of raw) if (!deduped.some((k) => c.start < k.end && c.end > k.start)) deduped.push(c);
  return deduped;
}

function scanSource(relPath, content, options = {}) {
  const rel = norm(relPath), text = String(content);
  const allowlist = Array.isArray(options.allowlist) ? options.allowlist : DEFAULT_ALLOWLIST;
  const rawLines = text.split(/\r?\n/);
  const tsx = rel.endsWith('.tsx') ? parseAndStripTsx(text, options) : null;
  const strippedLines = tsx ? tsx.strippedLines : (rel.endsWith('.md') ? stripMdComments(text) : text).split(/\r?\n/);
  const normLines = strippedLines.map(normalizeCopyLine);
  const datedFlags = strippedLines.map((ln, idx) => isDatedRecord(ln, tsx ? tsx.datedNextLineIdx.has(idx) : (idx > 0 && isStandaloneMdDated(rawLines[idx - 1]))));
  const findings = [];
  let allowlistedCount = 0;
  const record = (lineNum, rawExcerpt, hit) => {
    if (isAllowlisted(rel, lineNum, hit.match, allowlist)) { allowlistedCount += 1; return; }
    findings.push({ file: rel, line: lineNum, ruleId: hit.ruleId, match: hit.match, excerpt: rawExcerpt.trim().slice(0, 140), reason: hit.reason });
  };
  for (let i = 0; i < normLines.length; i += 1) {
    const cur = normLines[i];
    if (!datedFlags[i] && /\d/.test(cur)) for (const hit of findMatchesOnText(cur)) record(i + 1, rawLines[i] || '', hit);
    if (i + 1 < normLines.length && !datedFlags[i] && !datedFlags[i + 1] && cur && normLines[i + 1]) {
      const joined = `${cur} ${normLines[i + 1]}`;
      if (/\d/.test(joined)) for (const hit of findMatchesOnText(joined)) {
        if (hit.start < cur.length && hit.end > cur.length + 1) record(i + 1, `${(rawLines[i] || '').trim()} ${(rawLines[i + 1] || '').trim()}`, hit);
      }
    }
  }
  return { file: rel, usesGeneratedImport: GENERATED_IMPORT_RE.test(text), findings, allowlistedCount };
}

function lstatSafe(absPath, relPath, unreadableFiles) {
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink()) { unreadableFiles.push({ path: relPath, error: 'symlink_refused' }); return null; }
    return st;
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') unreadableFiles.push({ path: relPath, error: err.code || err.message });
    return null;
  }
}

function walkTsx(absDir, rootDir, outFiles, unreadableFiles) {
  let entries;
  try { entries = fs.readdirSync(absDir, { withFileTypes: true }); }
  catch (err) { unreadableFiles.push({ path: norm(path.relative(rootDir, absDir) || '.'), error: err.code || err.message }); return; }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(absDir, e.name), rel = norm(path.relative(rootDir, full));
    if (EXCLUDED_PREFIXES.some((p) => rel.startsWith(p))) continue;
    if (e.isSymbolicLink()) unreadableFiles.push({ path: rel, error: 'symlink_refused' });
    else if (e.isDirectory()) walkTsx(full, rootDir, outFiles, unreadableFiles);
    else if (e.isFile() && e.name.endsWith('.tsx')) outFiles.push(rel);
  }
}

function collectTargetFiles(rootDir) {
  const files = [], unreadableFiles = [];
  const webRoot = lstatSafe(path.join(rootDir, 'website'), 'website', unreadableFiles);
  const webApp = path.join(rootDir, 'website', 'app');
  if (webRoot && webRoot.isDirectory() && lstatSafe(webApp, 'website/app', unreadableFiles)?.isDirectory()) walkTsx(webApp, rootDir, files, unreadableFiles);
  const pkgsDir = path.join(rootDir, 'packages');
  if (lstatSafe(pkgsDir, 'packages', unreadableFiles)?.isDirectory()) {
    let entries = [];
    try { entries = fs.readdirSync(pkgsDir, { withFileTypes: true }); }
    catch (err) { unreadableFiles.push({ path: 'packages', error: err.code || err.message }); }
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) continue;
      if (e.isSymbolicLink()) { unreadableFiles.push({ path: `packages/${e.name}`, error: 'symlink_refused' }); continue; }
      if (e.isDirectory() && lstatSafe(path.join(pkgsDir, e.name, 'README.md'), `packages/${e.name}/README.md`, unreadableFiles)?.isFile()) files.push(`packages/${e.name}/README.md`);
    }
  }
  return { files: files.sort(), unreadableFiles };
}

const notChecked = (root, reason, unreadableFiles) => ({
  status: 'NOT CHECKED', exitCode: 2, root, reason, scannedFiles: 0, generatedImportFiles: 0, allowlistedCount: 0, unreadableFiles, findings: [],
});

function scanPrecisionCopy(rootDir, options = {}) {
  if (typeof rootDir !== 'string' || rootDir.trim() === '') return notChecked('', 'Target root must be a non-empty path string.', [{ path: '', error: 'EINVAL' }]);
  const root = path.resolve(rootDir);
  let rootStat;
  try { rootStat = fs.lstatSync(root); }
  catch (err) { return notChecked(root, `Target root is unreadable: ${err.code || err.message}`, [{ path: root, error: err.code || err.message }]); }
  if (rootStat.isSymbolicLink()) return notChecked(root, 'Target root is a symlink (refused).', [{ path: root, error: 'symlink_refused' }]);
  if (!rootStat.isDirectory()) return notChecked(root, 'Target root is not a directory.', [{ path: root, error: 'ENOTDIR' }]);
  const { files, unreadableFiles } = collectTargetFiles(root);
  const findings = [];
  let scannedFiles = 0, generatedImportFiles = 0, allowlistedCount = 0;
  const scanOpts = { ...options, rootDir: root };
  for (const rel of files) {
    try {
      const res = scanSource(rel, fs.readFileSync(path.join(root, rel), 'utf8'), scanOpts);
      scannedFiles += 1;
      if (res.usesGeneratedImport) generatedImportFiles += 1;
      allowlistedCount += res.allowlistedCount;
      findings.push(...res.findings);
    } catch (err) {
      const msg = err && (err.code === 'TSX_PARSE_FAILED' || err.code === 'BABEL_PARSER_UNAVAILABLE') ? err.message : (err.code || err.message);
      unreadableFiles.push({ path: rel, error: msg });
    }
  }
  const status = unreadableFiles.length > 0 || scannedFiles === 0 ? 'NOT CHECKED' : (findings.length > 0 ? 'BLOCKED' : 'PASSED');
  const exitCode = status === 'PASSED' ? 0 : (status === 'BLOCKED' ? 1 : 2);
  const reason = unreadableFiles.length > 0 ? `${unreadableFiles.length} path(s) could not be read or parsed.`
    : scannedFiles === 0 ? 'No shipped website/app/**/*.tsx or packages/*/README.md files found under root.'
      : findings.length > 0 ? `Found ${findings.length} hand-typed precision/recall figure(s) in shipped copy.`
        : 'No hand-typed precision/recall figures found in shipped copy.';
  return { status, exitCode, root, reason, scannedFiles, generatedImportFiles, allowlistedCount, unreadableFiles, findings };
}

module.exports = { RULES, PATTERNS, GENERATED_DATA_MODULES, DEFAULT_ALLOWLIST, stripTsxComments, isValidIsoDate, notChecked, scanSource, scanPrecisionCopy };
