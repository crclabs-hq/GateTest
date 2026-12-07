'use strict';

const fs = require('fs');
const path = require('path');

const RULES = Object.freeze({
  HAND_TYPED_PRECISION_PCT: 'precision-copy:hand-typed-precision-pct',
  HAND_TYPED_FP_RATE: 'precision-copy:hand-typed-fp-rate',
  HAND_TYPED_RECALL_RATIO: 'precision-copy:hand-typed-recall-ratio',
});

const GENERATED_DATA_MODULES = Object.freeze([
  'public-precision-page-data',
  'rule-standing.json',
  'site-stats.json',
  'precision.json',
]);

// Shrink-only allowlist for verified non-claim historical records in shipped copy.
const DEFAULT_ALLOWLIST = Object.freeze([]);
const SKIP_DIRS = new Set(['node_modules', '.next', '.git', 'dist', 'build', 'coverage']);
const EXCLUDED_PREFIXES = ['website/app/legal/'];
const MSG_PCT = 'Hand-typed precision/recall percentage in shipped copy; import from generated JSON instead.';
const MSG_FP = 'Hand-typed false-positive/noise percentage in shipped copy; import from generated JSON instead.';
const MSG_RATIO = 'Hand-typed recall/precision ratio in shipped copy; import from generated JSON instead.';

// Strictly linear-time regexes (bounded quantifiers, no nested repetition).
const PATTERNS = Object.freeze([
  { ruleId: RULES.HAND_TYPED_PRECISION_PCT, regex: /(?:^|[^\w.])\d{1,3}(?:\.\d{1,3})?\s*%\s+(?:[a-z-]{1,20}\s+)?(?:precision|recall|accuracy)\b/i, reason: MSG_PCT },
  { ruleId: RULES.HAND_TYPED_PRECISION_PCT, regex: /\b(?:precision|recall|accuracy)\s*(?:of|is|at|:|>=?|<=?|~)\s*(?:>=?|<=?|<|>|~)?\s*\d{1,3}(?:\.\d{1,3})?\s*%/i, reason: MSG_PCT },
  { ruleId: RULES.HAND_TYPED_FP_RATE, regex: /(?:<=?|>=?|<|>|≤|≥|~)?\s*\d{1,3}(?:\.\d{1,3})?\s*%\s+(?:false[- ]positives?|fp\b|noise\b)/i, reason: MSG_FP },
  { ruleId: RULES.HAND_TYPED_FP_RATE, regex: /\b(?:false[- ]positive(?:\s+rate)?|fp\s+rate|noise\s+rate)\s*(?:of|is|at|:|<=?|>=?|<|>|≤|≥|~)\s*(?:<=?|>=?|<|>|≤|≥|~)?\s*\d{1,3}(?:\.\d{1,3})?\s*%/i, reason: MSG_FP },
  { ruleId: RULES.HAND_TYPED_RECALL_RATIO, regex: /\b(?:\d{1,3},\d{3}|\d{1,5})\s*(?:of|\/)\s*(?:\d{1,3},\d{3}|\d{1,5})\s+(?:[a-z-]{1,20}\s+)?(?:recall|precision|false[- ]positives?|fp\b|planted|vulns?|vulnerabilities|bugs?|java\b)/i, reason: MSG_RATIO },
  { ruleId: RULES.HAND_TYPED_RECALL_RATIO, regex: /\b(?:recall|precision)\s*(?:of|is|at|:)?\s*(?:\d{1,3},\d{3}|\d{1,5})\s*(?:of|\/)\s*(?:\d{1,3},\d{3}|\d{1,5})\b/i, reason: MSG_RATIO },
  { ruleId: RULES.HAND_TYPED_RECALL_RATIO, regex: /\b0\s+of\s+(?:[1-9]\d{0,2},\d{3}|[1-9]\d{1,5})\b/i, reason: MSG_RATIO },
]);

const DATED_ANNOTATION_RE = /precision-copy-dated:\s*20\d{2}-\d{2}-\d{2}\b/i;
const DATED_RECORD_RE = /\b20\d{2}-\d{2}-\d{2}\b/;
const HISTORICAL_CUES_RE = /\b(?:measured\s+on|recorded\s+on|snapshot|as\s+of|historical\s+measurement)\b/i;
const GENERATED_IMPORT_RE = /(?:from|require\()\s*['"][^'"]*(?:public-precision-page-data|rule-standing\.json|site-stats\.json|precision\.json)['"]/;

const norm = (p) => String(p).split(path.sep).join('/');

/** Linear-time TSX comment stripper preserving line numbers and string literals. */
function stripTsxComments(src) {
  const out = [];
  let i = 0;
  let quote = '';
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1] || '';
    if (quote) {
      out.push(ch);
      if (ch === '\\' && i + 1 < src.length) { out.push(next); i += 2; continue; }
      if (ch === quote || ((quote === '\'' || quote === '"') && ch === '\n')) quote = '';
      i += 1;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; out.push(ch); i += 1; continue; }
    if (ch === '/' && next === '/') { i += 2; while (i < src.length && src[i] !== '\n') i += 1; continue; }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        out.push(src[i] === '\n' ? '\n' : ' ');
        i += 1;
      }
      if (i < src.length) i += 2;
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

function isDatedRecord(rawLine, prevRawLine) {
  if (DATED_ANNOTATION_RE.test(rawLine) || DATED_ANNOTATION_RE.test(prevRawLine || '')) return true;
  return DATED_RECORD_RE.test(rawLine) && HISTORICAL_CUES_RE.test(rawLine);
}

function isAllowlisted(rel, lineNum, matchText, allowlist) {
  return allowlist.some((e) => (
    e.file === rel
    && (typeof e.line !== 'number' || e.line === lineNum)
    && (!(e.pattern instanceof RegExp) || e.pattern.test(matchText))
    && (typeof e.pattern !== 'string' || matchText.includes(e.pattern))
  ));
}

function scanSource(relPath, content, options = {}) {
  const rel = norm(relPath);
  const text = String(content);
  const allowlist = Array.isArray(options.allowlist) ? options.allowlist : DEFAULT_ALLOWLIST;
  const rawLines = text.split(/\r?\n/);
  const lines = (rel.endsWith('.tsx') ? stripTsxComments(text) : text).split(/\r?\n/);
  const findings = [];
  let allowlistedCount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!/\d/.test(line)) continue;
    const rawLine = rawLines[i] || '';
    if (isDatedRecord(rawLine, i > 0 ? rawLines[i - 1] : '')) continue;
    for (const pat of PATTERNS) {
      const m = pat.regex.exec(line);
      if (!m) continue;
      const match = m[0].trim();
      if (isAllowlisted(rel, i + 1, match, allowlist)) { allowlistedCount += 1; break; }
      findings.push({
        file: rel, line: i + 1, ruleId: pat.ruleId, match,
        excerpt: rawLine.trim().slice(0, 140), reason: pat.reason,
      });
      break;
    }
  }
  return { file: rel, usesGeneratedImport: GENERATED_IMPORT_RE.test(text), findings, allowlistedCount };
}

function walkTsx(absDir, rootDir, outFiles, unreadableFiles) {
  let entries;
  try { entries = fs.readdirSync(absDir, { withFileTypes: true }); }
  catch (err) { unreadableFiles.push({ path: norm(path.relative(rootDir, absDir) || '.'), error: err.code || err.message }); return; }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(absDir, e.name);
    const rel = norm(path.relative(rootDir, full));
    if (EXCLUDED_PREFIXES.some((p) => rel.startsWith(p))) continue;
    if (e.isDirectory()) walkTsx(full, rootDir, outFiles, unreadableFiles);
    else if (e.isFile() && e.name.endsWith('.tsx')) outFiles.push(rel);
  }
}

function collectTargetFiles(rootDir) {
  const files = [];
  const unreadableFiles = [];
  const webApp = path.join(rootDir, 'website', 'app');
  if (fs.existsSync(webApp)) walkTsx(webApp, rootDir, files, unreadableFiles);

  const pkgsDir = path.join(rootDir, 'packages');
  if (fs.existsSync(pkgsDir)) {
    let entries = [];
    try { entries = fs.readdirSync(pkgsDir, { withFileTypes: true }); }
    catch (err) { unreadableFiles.push({ path: 'packages', error: err.code || err.message }); }
    for (const e of entries) {
      if (!e.isDirectory() || SKIP_DIRS.has(e.name)) continue;
      const readmeAbs = path.join(pkgsDir, e.name, 'README.md');
      if (fs.existsSync(readmeAbs)) files.push(norm(path.relative(rootDir, readmeAbs)));
    }
  }
  return { files: files.sort(), unreadableFiles };
}

function notChecked(root, reason, unreadableFiles) {
  return {
    status: 'NOT CHECKED', exitCode: 2, root, reason,
    scannedFiles: 0, generatedImportFiles: 0, allowlistedCount: 0, unreadableFiles, findings: [],
  };
}

function scanPrecisionCopy(rootDir, options = {}) {
  const root = path.resolve(String(rootDir || ''));
  try {
    if (!fs.statSync(root).isDirectory()) return notChecked(root, 'Target root is not a directory.', [{ path: root, error: 'ENOTDIR' }]);
  } catch (err) {
    return notChecked(root, `Target root is unreadable: ${err.code || err.message}`, [{ path: root, error: err.code || err.message }]);
  }

  const { files, unreadableFiles } = collectTargetFiles(root);
  const findings = [];
  let scannedFiles = 0;
  let generatedImportFiles = 0;
  let allowlistedCount = 0;

  for (const rel of files) {
    let content;
    try { content = fs.readFileSync(path.join(root, rel), 'utf8'); }
    catch (err) { unreadableFiles.push({ path: rel, error: err.code || err.message }); continue; }
    scannedFiles += 1;
    const res = scanSource(rel, content, options);
    if (res.usesGeneratedImport) generatedImportFiles += 1;
    allowlistedCount += res.allowlistedCount;
    findings.push(...res.findings);
  }

  const incomplete = unreadableFiles.length > 0 || scannedFiles === 0;
  const status = incomplete ? 'NOT CHECKED' : (findings.length > 0 ? 'BLOCKED' : 'PASSED');
  const exitCode = status === 'PASSED' ? 0 : (status === 'BLOCKED' ? 1 : 2);
  const reason = unreadableFiles.length > 0
    ? `${unreadableFiles.length} path(s) could not be read.`
    : scannedFiles === 0
      ? 'No shipped website/app/**/*.tsx or packages/*/README.md files found under root.'
      : findings.length > 0
        ? `Found ${findings.length} hand-typed precision/recall figure(s) in shipped copy.`
        : 'No hand-typed precision/recall figures found in shipped copy.';

  return { status, exitCode, root, reason, scannedFiles, generatedImportFiles, allowlistedCount, unreadableFiles, findings };
}

module.exports = { RULES, GENERATED_DATA_MODULES, DEFAULT_ALLOWLIST, stripTsxComments, scanSource, scanPrecisionCopy };
