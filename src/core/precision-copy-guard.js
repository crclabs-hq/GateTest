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
const STANDALONE_DATED_RE = /^\s*(?:\{\/\*|<!--|\/\/|\/\*)\s*precision-copy-dated:\s*(20\d{2}-\d{2}-\d{2})\s*(?:\*\/\}|-->|\*\/)?\s*$/i;
const ISO_DATE_RE = /\b(20\d{2}-\d{2}-\d{2})\b/g;
const HISTORICAL_CUES_RE = /\b(?:measured\s{1,3}on|recorded\s{1,3}on|snapshot|as\s{1,3}of|historical\s{1,3}measurement)\b/i;
const GENERATED_IMPORT_RE = /(?:from|require\()\s{0,4}['"][^'"]{1,200}(?:public-precision-page-data|rule-standing\.json|site-stats\.json|precision\.json)['"]/;
const REGEX_PRECEDERS = /[=([,:;!?&|{\n]/;
const REGEX_KEYWORDS = new Set(['return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'else', 'do', 'yield', 'await']);
const QUOTE_KEYWORDS = new Set([...REGEX_KEYWORDS, 'from', 'import', 'export', 'new']);
const ID_CHAR_RE = /[A-Za-z0-9_$]/;
const norm = (p) => String(p).split(path.sep).join('/');
const maskKeepNl = (s) => s.replace(/[^\n\r]/g, ' ');

function isValidIsoDate(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = mo >= 1 && mo <= 12 && d >= 1 && d <= 31 ? new Date(Date.UTC(y, mo - 1, d)) : null;
  return Boolean(dt && dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d);
}

/** O(N) TSX comment stripper preserving URLs (://), regex literals, JSX apostrophes, and line numbers. */
function stripTsxComments(src) {
  const n = src.length, parts = [], holeStack = [];
  let copyFrom = 0, lastSig = '\n', lastWord = '', inTemplate = false;
  let lineCacheEnd = -1, lineLastSingle = -1, lineLastDouble = -1, noRegexUntil = -1;
  const emitMasked = (from, to) => { if (from > copyFrom) parts.push(src.slice(copyFrom, from)); parts.push(maskKeepNl(src.slice(from, to))); copyFrom = to; };
  const refreshLineQuotes = (pos) => {
    if (pos <= lineCacheEnd) return;
    const end = src.indexOf('\n', pos);
    lineCacheEnd = end === -1 ? n : end;
    lineLastSingle = -1; lineLastDouble = -1;
    for (let k = pos; k < lineCacheEnd; k += 1) {
      if (src[k] === '\\') k += 1;
      else if (src[k] === '\'') lineLastSingle = k;
      else if (src[k] === '"') lineLastDouble = k;
    }
  };
  for (let i = 0; i < n;) {
    const ch = src[i];
    if (inTemplate) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === '`') { inTemplate = false; lastSig = '`'; lastWord = ''; i += 1; continue; }
      if (ch === '$' && src[i + 1] === '{') { inTemplate = false; holeStack.push(1); lastSig = '{'; lastWord = ''; i += 2; continue; }
      i += 1; continue;
    }
    if (holeStack.length > 0 && (ch === '{' || ch === '}')) {
      if (ch === '{') holeStack[holeStack.length - 1] += 1;
      else if ((holeStack[holeStack.length - 1] -= 1) === 0) { holeStack.pop(); inTemplate = true; }
      lastSig = ch; lastWord = ''; i += 1; continue;
    }
    if (ch === '`') { inTemplate = true; i += 1; continue; }
    if (ch === '\'' || ch === '"') {
      const isApos = ch === '\'' && i > 0 && ID_CHAR_RE.test(src[i - 1]) && !QUOTE_KEYWORDS.has(lastWord);
      if (!isApos) {
        refreshLineQuotes(i);
        if (i < (ch === '\'' ? lineLastSingle : lineLastDouble)) {
          let j = i + 1;
          while (j < n && src[j] !== '\n') { if (src[j] === '\\') j += 2; else if (src[j] === ch) { j += 1; break; } else j += 1; }
          i = j; lastSig = ch; lastWord = ''; continue;
        }
      }
      lastSig = ch; lastWord = ''; i += 1; continue;
    }
    if (ch === '/') {
      const next = src[i + 1] || '';
      if (next === '/') {
        if (i >= 2 && src[i - 1] === ':' && /[A-Za-z0-9+.-]/.test(src[i - 2])) { lastSig = '/'; lastWord = ''; i += 2; continue; }
        const end = src.indexOf('\n', i + 2), stop = end === -1 ? n : end;
        emitMasked(i, stop); i = stop; lastSig = '\n'; lastWord = ''; continue;
      }
      if (next === '*') {
        const end = src.indexOf('*/', i + 2), stop = end === -1 ? n : end + 2;
        emitMasked(i, stop); i = stop; continue;
      }
      const isJsxSlash = (i > 0 && src[i - 1] === '<') || (next === '>' && (lastSig === '}' || lastSig === '>' || lastSig === '\n'));
      if (i >= noRegexUntil && !isJsxSlash && (REGEX_PRECEDERS.test(lastSig) || (ID_CHAR_RE.test(lastSig) && REGEX_KEYWORDS.has(lastWord)))) {
        let j = i + 1, inClass = false;
        while (j < n && src[j] !== '\n') {
          if (src[j] === '\\') j += 2;
          else if (inClass) { if (src[j] === ']') inClass = false; j += 1; }
          else if (src[j] === '[') { inClass = true; j += 1; }
          else if (src[j] === '/') break;
          else j += 1;
        }
        if (j < n && src[j] === '/') {
          let k = j + 1;
          while (k < n && /[gimsuydv]/i.test(src[k])) k += 1;
          i = k; lastSig = '/'; lastWord = ''; continue;
        }
        noRegexUntil = j;
      }
      lastSig = '/'; lastWord = ''; i += 1; continue;
    }
    if (ID_CHAR_RE.test(ch)) {
      let j = i + 1;
      while (j < n && ID_CHAR_RE.test(src[j])) j += 1;
      lastWord = src.slice(i, j); lastSig = src[j - 1]; i = j; continue;
    }
    if (ch === '\n') { lastSig = '\n'; lastWord = ''; }
    else if (ch !== ' ' && ch !== '\t' && ch !== '\r') { lastSig = ch; lastWord = ''; }
    i += 1;
  }
  if (copyFrom < n) parts.push(src.slice(copyFrom));
  return parts.join('');
}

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

function isDatedRecord(strippedLine, prevRawLine) {
  const ann = STANDALONE_DATED_RE.exec(prevRawLine || '');
  if (ann && isValidIsoDate(ann[1])) return true;
  if (!HISTORICAL_CUES_RE.test(strippedLine)) return false;
  ISO_DATE_RE.lastIndex = 0;
  let m;
  while ((m = ISO_DATE_RE.exec(strippedLine)) !== null) if (isValidIsoDate(m[1])) return true;
  return false;
}

const isAllowlisted = (rel, lineNum, matchText, allowlist) => allowlist.some((e) => e.file === rel && (typeof e.line !== 'number' || e.line === lineNum) && (!(e.pattern instanceof RegExp) || e.pattern.test(matchText)) && (typeof e.pattern !== 'string' || matchText.includes(e.pattern)));

function findMatchesOnText(text) {
  const raw = [];
  for (const pat of PATTERNS) {
    pat.regex.lastIndex = 0;
    let m;
    while ((m = pat.regex.exec(text)) !== null) {
      if (m[0].length === 0) { pat.regex.lastIndex += 1; continue; }
      let s = m.index, e = s + m[0].length;
      while (s < e && /\s/.test(text[s])) s += 1;
      while (e > s && /\s/.test(text[e - 1])) e -= 1;
      if (e > s) raw.push({ start: s, end: e, ruleId: pat.ruleId, match: text.slice(s, e), reason: pat.reason });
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
  const strippedLines = (rel.endsWith('.tsx') ? stripTsxComments(text) : (rel.endsWith('.md') ? stripMdComments(text) : text)).split(/\r?\n/);
  const normLines = strippedLines.map(normalizeCopyLine);
  const datedFlags = strippedLines.map((ln, idx) => isDatedRecord(ln, idx > 0 ? rawLines[idx - 1] : ''));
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
  for (const rel of files) {
    try {
      const res = scanSource(rel, fs.readFileSync(path.join(root, rel), 'utf8'), options);
      scannedFiles += 1;
      if (res.usesGeneratedImport) generatedImportFiles += 1;
      allowlistedCount += res.allowlistedCount;
      findings.push(...res.findings);
    } catch (err) { unreadableFiles.push({ path: rel, error: err.code || err.message }); }
  }
  const status = unreadableFiles.length > 0 || scannedFiles === 0 ? 'NOT CHECKED' : (findings.length > 0 ? 'BLOCKED' : 'PASSED');
  const exitCode = status === 'PASSED' ? 0 : (status === 'BLOCKED' ? 1 : 2);
  const reason = unreadableFiles.length > 0 ? `${unreadableFiles.length} path(s) could not be read.`
    : scannedFiles === 0 ? 'No shipped website/app/**/*.tsx or packages/*/README.md files found under root.'
      : findings.length > 0 ? `Found ${findings.length} hand-typed precision/recall figure(s) in shipped copy.`
        : 'No hand-typed precision/recall figures found in shipped copy.';
  return { status, exitCode, root, reason, scannedFiles, generatedImportFiles, allowlistedCount, unreadableFiles, findings };
}

module.exports = { RULES, PATTERNS, GENERATED_DATA_MODULES, DEFAULT_ALLOWLIST, stripTsxComments, isValidIsoDate, notChecked, scanSource, scanPrecisionCopy };
