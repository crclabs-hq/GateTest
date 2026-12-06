'use strict';

const fs = require('fs');
const path = require('path');
const { REGEX_PRECEDERS, isJsxSlash } = require('./source-strip');
const { isExcludedDir } = require('./walk-excludes');

const MAX_MOTION_MS = 300;
const UI_FILE_EXTENSIONS = new Set(['.css', '.scss', '.tsx', '.jsx']);
const maskSpan = (s) => (s.indexOf('\n') < 0 && s.indexOf('\r') < 0 ? ' '.repeat(s.length) : s.replace(/[^\n\r]/g, ' '));
const UI_TASTE_RULES = Object.freeze([
  Object.freeze({ id: 'ui-taste:no-transition-all', severity: 'high', summary: 'Disallow transition-all; animate explicit properties.' }),
  Object.freeze({ id: 'ui-taste:motion-over-300ms', severity: 'medium', summary: 'Keep motion <= 300ms on transform/opacity, never layout props.' }),
  Object.freeze({ id: 'ui-taste:focus-outline-removed', severity: 'high', summary: 'Never remove outline without a visible focus-visible ring.' }),
  Object.freeze({ id: 'ui-taste:missing-reduced-motion', severity: 'medium', summary: 'Guard animations/keyframes with prefers-reduced-motion or motion-reduce.' }),
  Object.freeze({ id: 'ui-taste:unscoped-hover', severity: 'medium', summary: 'Wrap raw CSS :hover rules inside @media (hover: hover).' }),
]);
const addFinding = (findings, ruleId, line, match, message) => findings.push({ ruleId, line, match, message });
const notChecked = (reason, filePath, extra = {}) => ({ status: 'not_checked', checked: false, reason, filePath, ...extra, findings: [] });
const lineAt = (text, index) => { let l = 1; for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) l += 1; return l; };

function detectKind(filePath, source, explicitKind) {
  if (explicitKind === 'css' || explicitKind === 'markup') return explicitKind;
  if (explicitKind === 'tsx' || explicitKind === 'jsx') return 'markup';
  if (/\.(?:css|scss|sass|less)$/i.test(filePath)) return 'css';
  if (/\.(?:tsx|jsx|ts|js|mjs|cjs|html)$/i.test(filePath) || /\bclassName\s*=|<[A-Za-z][^>]*>/.test(source)) return 'markup';
  return /\{[\s\S]*:[\s\S]*\}/.test(source) ? 'css' : 'markup';
}

function stripMarkupComments(src) {
  const n = src.length, parts = [], holeDepths = [];
  let copyFrom = 0, lastSig = '\n', i = 0;
  const emitMasked = (from, to) => { if (from > copyFrom) parts.push(src.slice(copyFrom, from)); parts.push(maskSpan(src.slice(from, to))); copyFrom = to; };
  const scanTpl = (start) => {
    for (let j = start; j < n; j += 1) {
      const d = src.charCodeAt(j);
      if (d === 92) { j += 1; continue; }
      if (d === 96) { i = j + 1; lastSig = '`'; return; }
      if (d === 36 && src.charCodeAt(j + 1) === 123) { i = j + 2; holeDepths.push(1); lastSig = '{'; return; }
    }
    i = n; lastSig = '`';
  };
  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 47) {
      const next = src.charCodeAt(i + 1);
      if (next === 42) { const end = src.indexOf('*/', i + 2); const to = end === -1 ? n : end + 2; emitMasked(i, to); i = to; continue; }
      if (next === 47 && (i === 0 || src.charCodeAt(i - 1) !== 58)) { let j = i + 2; while (j < n && src.charCodeAt(j) !== 10 && src.charCodeAt(j) !== 13) j += 1; emitMasked(i, j); i = j; lastSig = '\n'; continue; }
      if (REGEX_PRECEDERS.test(lastSig) && !isJsxSlash(src, i, lastSig)) {
        let j = i + 1, inClass = false, closed = false;
        for (; j < n; j += 1) { const d = src.charCodeAt(j); if (d === 92) { j += 1; continue; } if (d === 10 || d === 13) break; if (inClass) { if (d === 93) inClass = false; } else if (d === 91) inClass = true; else if (d === 47) { closed = true; break; } }
        if (closed) { i = j + 1; lastSig = '/'; continue; }
      }
      lastSig = '/'; i += 1; continue;
    }
    if ((c === 39 || c === 34) && !(i > 0 && /[A-Za-z0-9_$]/.test(src[i - 1]))) {
      let j = i + 1; for (; j < n; j += 1) { const d = src.charCodeAt(j); if (d === 92) { j += 1; continue; } if (d === c || d === 10 || d === 13) break; }
      if (j < n && src.charCodeAt(j) === c) { i = j + 1; lastSig = src[j]; } else { i = j; lastSig = '\n'; }
      continue;
    }
    if (c === 96) { scanTpl(i + 1); continue; }
    if (holeDepths.length > 0) {
      if (c === 123) holeDepths[holeDepths.length - 1] += 1;
      else if (c === 125 && --holeDepths[holeDepths.length - 1] === 0) { holeDepths.pop(); scanTpl(i + 1); continue; }
    }
    if (c > 32) lastSig = src[i];
    i += 1;
  }
  if (copyFrom < n) parts.push(src.slice(copyFrom));
  return parts.join('');
}

function scanCss(source, filePath) {
  const n = source.length, isPre = /\.(?:scss|less)$/i.test(filePath), cleanParts = [], maskedParts = [];
  let copyFrom = 0, i = 0;
  const err = (parseError) => ({ parseError, clean: '', masked: '' });
  const flush = (to) => { if (to > copyFrom) { const s = source.slice(copyFrom, to); cleanParts.push(s); maskedParts.push(s); copyFrom = to; } };
  const emitBlank = (from, to) => { flush(from); const b = maskSpan(source.slice(from, to)); cleanParts.push(b); maskedParts.push(b); copyFrom = to; i = to; };
  while (i < n) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '*') { const end = source.indexOf('*/', i + 2); if (end === -1) return err('unterminated_comment'); emitBlank(i, end + 2); continue; }
    if (isPre && ch === '/' && source[i + 1] === '/') { let j = i + 2; while (j < n && source[j] !== '\n' && source[j] !== '\r') j += 1; emitBlank(i, j); continue; }
    if (ch === '\'' || ch === '"') {
      let j = i + 1, closed = false;
      while (j < n) {
        const d = source[j];
        if (d === '\\') { if (j + 1 >= n) return err('unterminated_string'); j += (source[j + 1] === '\r' && source[j + 2] === '\n') ? 3 : 2; continue; }
        if (d === '\n' || d === '\r') return err('unterminated_string');
        if (d === ch) { closed = true; break; }
        j += 1;
      }
      if (!closed) return err('unterminated_string');
      flush(i); cleanParts.push(source.slice(i, j + 1)); maskedParts.push(ch + maskSpan(source.slice(i + 1, j)) + ch); copyFrom = j + 1; i = j + 1; continue;
    }
    if ((ch === 'u' || ch === 'U') && source.slice(i, i + 4).toLowerCase() === 'url(' && (i === 0 || !/[A-Za-z0-9_-]/.test(source[i - 1]))) {
      let k = i + 4; while (k < n && /[ \t\n\r\f]/.test(source[k])) k += 1;
      if (k < n && (source[k] === '"' || source[k] === '\'')) { i = k; continue; }
      let j = k, closed = false;
      while (j < n) { if (source[j] === '\\') { if (j + 1 >= n) return err('unterminated_url'); j += 2; continue; } if (source[j] === ')') { closed = true; break; } j += 1; }
      if (!closed) return err('unterminated_url');
      flush(i); cleanParts.push(source.slice(i, j + 1)); maskedParts.push(source.slice(i, i + 4) + maskSpan(source.slice(i + 4, j)) + ')'); copyFrom = j + 1; i = j + 1; continue;
    }
    i += 1;
  }
  flush(n);
  return { parseError: null, clean: cleanParts.join(''), masked: maskedParts.join('') };
}

function maskRanges(text, start, end, ranges) {
  if (ranges.length === 0) return text.slice(start, end);
  const parts = []; let cur = start;
  for (const [rs, re] of ranges) { const a = Math.max(cur, rs), b = Math.min(end, re); if (a > cur) parts.push(text.slice(cur, a)); if (b > a) parts.push(maskSpan(text.slice(a, b))); cur = Math.max(cur, b); }
  if (cur < end) parts.push(text.slice(cur, end));
  return parts.join('');
}

function extractCssRules(source, filePath) {
  const scanned = scanCss(source, filePath);
  if (scanned.parseError) return { parseError: scanned.parseError, clean: '', masked: '', rules: [] };
  const { clean, masked } = scanned, rules = [], mediaStack = [], openRules = [];
  let depth = 0, keyframesDepth = -1, tokenStart = 0;
  for (let i = 0; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === '{') {
      const slice = clean.slice(tokenStart, i), prelude = slice.trim(), maskedPrelude = masked.slice(tokenStart, i).trim(), line = lineAt(clean, tokenStart + slice.search(/\S|$/)), nextDepth = depth + 1;
      if (openRules.length > 0 && openRules[openRules.length - 1].openDepth === depth) openRules[openRules.length - 1].nestedStarts.push(tokenStart);
      if (/^@media\b/i.test(maskedPrelude)) mediaStack.push({ depth: nextDepth, isHoverMedia: /\(\s*hover\s*:\s*hover\s*\)/i.test(maskedPrelude) });
      else if (/^@keyframes\b/i.test(maskedPrelude)) keyframesDepth = nextDepth;
      else if (keyframesDepth > 0 || !/^@/.test(maskedPrelude)) openRules.push({ type: keyframesDepth > 0 ? 'keyframe' : 'style', selector: prelude, maskedSelector: maskedPrelude, start: i + 1, line, openDepth: nextDepth, inHoverMedia: keyframesDepth <= 0 && mediaStack.some((m) => m.isHoverMedia), nestedRanges: [], nestedStarts: [] });
      depth = nextDepth; tokenStart = i + 1;
    } else if (ch === '}') {
      if (depth === 0) return { parseError: 'stray_closing_brace', clean, masked, rules: [] };
      if (openRules.length > 0 && openRules[openRules.length - 1].openDepth === depth) { const r = openRules.pop(); rules.push({ ...r, body: maskRanges(masked, r.start, i, r.nestedRanges) }); }
      if (keyframesDepth === depth) keyframesDepth = -1;
      while (mediaStack.length > 0 && mediaStack[mediaStack.length - 1].depth === depth) mediaStack.pop();
      depth -= 1;
      if (openRules.length > 0 && openRules[openRules.length - 1].openDepth === depth && openRules[openRules.length - 1].nestedStarts.length > 0) openRules[openRules.length - 1].nestedRanges.push([openRules[openRules.length - 1].nestedStarts.pop(), i + 1]);
      tokenStart = i + 1;
    } else if (ch === ';') tokenStart = i + 1;
  }
  return depth !== 0 ? { parseError: 'unclosed_brace', clean, masked, rules: [] } : { parseError: null, clean, masked, rules };
}

function checkNoTransitionAll(text, findings) {
  for (const re of [/(?<![\w-])transition-all(?![\w-])/g, /\btransition(?:-property|Property)?['"]?\s*:\s*['"`]?all(?![\w-])/gi]) {
    let m; while ((m = re.exec(text)) !== null) addFinding(findings, 'ui-taste:no-transition-all', lineAt(text, m.index), m[0].trim(), 'Avoid transition-all; animate explicit properties (transform, opacity, colors).');
  }
}

function checkMotionOver300ms(text, kind, cssRules, findings) {
  let m;
  const twDurRe = /(?<![\w-])duration-(?:\[(\d+(?:\.\d+)?)(ms|s)\]|(\d+))(?![\w-])/g;
  while ((m = twDurRe.exec(text)) !== null) { const ms = (m[2] === 's' ? 1000 : 1) * Number(m[1] !== undefined ? m[1] : m[3]); if (ms > MAX_MOTION_MS) addFinding(findings, 'ui-taste:motion-over-300ms', lineAt(text, m.index), m[0], `Class "${m[0]}" (${Math.round(ms)}ms) exceeds ${MAX_MOTION_MS}ms.`); }
  const twLayoutRe = /(?<![\w-])transition-\[([^\]]+)\]/g;
  while ((m = twLayoutRe.exec(text)) !== null) { const lm = /(?<![\w-])(width|height|top|left)(?![\w-])/i.exec(m[1]); if (lm) addFinding(findings, 'ui-taste:motion-over-300ms', lineAt(text, m.index), m[0], `Transition "${m[0]}" animates layout property "${lm[1]}".`); }
  const declRe = kind === 'css'
    ? /\b(transition|animation)(-duration|-property)?\s*:([^;{}]+)/gi
    : /\b(transition|animation)(?:(-duration|-property)|(Duration|Property))?['"]?\s*:\s*(?:'([^'\\\n]*(?:\\.[^'\\\n]*)*)'|"([^"\\\n]*(?:\\.[^"\\\n]*)*)"|`([^`\\]*(?:\\.[^`\\]*)*)`|([^;{},'"`\n]+))/gi;
  const timeRe = /(?:^|[\s,'"`])(\d+(?:\.\d+)?|\.\d+)(ms|s)(?=[\s,;)'"`]|$)/gi;
  while ((m = declRe.exec(text)) !== null) {
    const prop = (kind === 'css' ? m[1] + (m[2] || '') : m[1] + (m[2] || (m[3] ? `-${m[3]}` : ''))).toLowerCase();
    const val = kind === 'css' ? m[3] : (m[4] ?? m[5] ?? m[6] ?? m[7] ?? ''), line = lineAt(text, m.index);
    if (!prop.endsWith('-property')) {
      timeRe.lastIndex = 0; let tm;
      while ((tm = timeRe.exec(val)) !== null) { const ms = (tm[2].toLowerCase() === 's' ? 1000 : 1) * Number(tm[1]); if (ms > MAX_MOTION_MS) addFinding(findings, 'ui-taste:motion-over-300ms', line, `${tm[1]}${tm[2]}`, `Duration ${tm[1]}${tm[2]} (${Math.round(ms)}ms) exceeds ${MAX_MOTION_MS}ms.`); }
    }
    if (prop === 'transition' || prop === 'transition-property') { const lm = /(?<![\w-])(width|height|top|left)(?![\w-])/i.exec(val.replace(/var\([^)]*\)/gi, '')); if (lm) addFinding(findings, 'ui-taste:motion-over-300ms', line, lm[1], `Animating layout property "${lm[1]}"; use transform or opacity.`); }
  }
  for (const rule of (kind === 'css' ? cssRules : [])) {
    if (rule.type !== 'keyframe') continue;
    const km = /(?<![\w-])(width|height|top|left)\s*:/i.exec(rule.body);
    if (km) addFinding(findings, 'ui-taste:motion-over-300ms', lineAt(text, rule.start + km.index), km[1], `Keyframe animates layout property "${km[1]}".`);
  }
}

function checkFocusOutlineRemoved(text, kind, cssRules, findings) {
  if (kind === 'css') {
    const hasVisible = cssRules.some((r) => r.type === 'style' && /:focus-visible\b/i.test(r.maskedSelector) && (/\boutline\s*:\s*(?!none\b|0(?:px)?\b)/i.test(r.body) || /\bbox-shadow\s*:\s*(?!none\b)/i.test(r.body)));
    for (const rule of cssRules) {
      if (rule.type !== 'style') continue;
      const om = /\boutline\s*:\s*(?:none|0(?:px)?)\b/i.exec(rule.body);
      if (om && !/\bbox-shadow\s*:\s*(?!none\b)/i.test(rule.body) && (/:focus-visible\b/i.test(rule.maskedSelector) || !hasVisible)) addFinding(findings, 'ui-taste:focus-outline-removed', lineAt(text, rule.start + om.index), om[0], 'Focus outline removed without visible :focus-visible replacement.');
    }
    return;
  }
  const lines = text.split('\n');
  const removedRe = /(?<![\w-])(?:focus(?:-visible)?:)?outline-(?:none|0)(?![\w-])|\boutline\s*:\s*['"]?(?:none|0(?:px)?)['"]?/i;
  const replaceRe = /(?<![\w-])(?:focus-visible:(?:ring(?:-(?!0(?![\w-])|none(?![\w-])|\[0(?:px)?\]|offset-)[\w[\]-]+)?|outline(?:-(?!none(?![\w-])|0(?![\w-])|\[0(?:px)?\]|offset-)[\w[\]-]+)?|underline|border(?:-(?!none(?![\w-])|0(?![\w-])|\[0(?:px)?\])[\w[\]-]+)?)|focus:ring-(?!0(?![\w-]))\d|focus:outline-(?!none(?![\w-])|0(?![\w-]))\d)(?![\w-])|:focus-visible\b[^{}]*\{[^}]*(?:outline\s*:\s*(?!none\b|0(?:px)?\b)|box-shadow\s*:\s*(?!none\b))/;
  for (let i = 0; i < lines.length; i += 1) {
    const rm = removedRe.exec(lines[i]);
    if (rm && !replaceRe.test(lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 3)).join('\n'))) addFinding(findings, 'ui-taste:focus-outline-removed', i + 1, rm[0], 'Outline removed without visible focus-visible ring or outline replacement.');
  }
}

function checkMissingReducedMotion(text, kind, findings) {
  if (/prefers-reduced-motion|motion-(?:reduce|safe):/i.test(text)) return;
  const m = (kind === 'css' ? /@keyframes\b|\b(?:animation(?:-name)?|transition)\s*:\s*(?!none\b)/i : /(?<![\w-])animate-(?!none\b)[a-z0-9[\]-]+|@keyframes\b/).exec(text);
  if (m) addFinding(findings, 'ui-taste:missing-reduced-motion', lineAt(text, m.index), m[0].trim(), 'Animated UI lacks prefers-reduced-motion or motion-reduce guard.');
}

function checkUnscopedHover(kind, cssRules, findings) {
  if (kind !== 'css') return;
  for (const rule of cssRules) if (rule.type === 'style' && /:hover\b/i.test(rule.maskedSelector) && !rule.inHoverMedia) addFinding(findings, 'ui-taste:unscoped-hover', rule.line, rule.selector.slice(0, 80), 'Raw CSS :hover rule is not wrapped in @media (hover: hover).');
}

function checkUiSource(source, options) {
  const opts = options && typeof options === 'object' ? options : {}, filePath = typeof opts.filePath === 'string' ? opts.filePath : '';
  if (typeof source !== 'string') return notChecked('source_not_string', filePath);
  if (source.trim().length === 0) return notChecked('empty_source', filePath);
  const kind = detectKind(filePath, source, opts.kind);
  let text, cssRules = [];
  if (kind === 'css') {
    const extracted = extractCssRules(source, filePath);
    if (extracted.parseError) return notChecked('css_parse_error', filePath, { kind });
    text = extracted.masked; cssRules = extracted.rules;
  } else text = stripMarkupComments(source);
  const findings = [];
  checkNoTransitionAll(text, findings);
  checkMotionOver300ms(text, kind, cssRules, findings);
  checkFocusOutlineRemoved(text, kind, cssRules, findings);
  checkMissingReducedMotion(text, kind, findings);
  checkUnscopedHover(kind, cssRules, findings);
  return { status: findings.length > 0 ? 'blocked' : 'passed', checked: true, filePath, kind, findings };
}

function checkUiFile(filePath) {
  try {
    if (!fs.statSync(filePath).isFile()) return notChecked('not_a_file', filePath);
    const buf = fs.readFileSync(filePath);
    return buf.includes(0) ? notChecked('binary_file', filePath) : checkUiSource(buf.toString('utf8'), { filePath });
  } catch (err) { return notChecked(err && err.code ? err.code : 'unreadable_file', filePath); }
}

function walkUiFiles(dirPath, out = []) {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (isExcludedDir(entry.name)) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) walkUiFiles(full, out);
    else if (entry.isFile() && UI_FILE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) out.push(full);
  }
  return out;
}

function checkUiDirectory(dirPath) {
  const byRule = Object.fromEntries(UI_TASTE_RULES.map((r) => [r.id, 0])), empty = { filesScanned: 0, passed: 0, blocked: 0, notChecked: 0, totalFindings: 0, byRule };
  const dirNotChecked = (reason) => ({ status: 'not_checked', checked: false, reason, rootDir: dirPath, summary: empty, results: [] });
  let files;
  try { if (!fs.statSync(dirPath).isDirectory()) return dirNotChecked('not_a_directory'); files = walkUiFiles(dirPath).sort(); } catch (err) { return dirNotChecked(err && err.code ? err.code : 'unreadable_directory'); }
  if (files.length === 0) return dirNotChecked('no_ui_files_found');
  const results = files.map((file) => checkUiFile(file)), summary = { ...empty, filesScanned: results.length, byRule: { ...byRule } };
  for (const r of results) {
    if (r.status === 'passed') summary.passed += 1; else if (r.status === 'blocked') summary.blocked += 1; else summary.notChecked += 1;
    for (const f of r.findings) { summary.totalFindings += 1; summary.byRule[f.ruleId] = (summary.byRule[f.ruleId] || 0) + 1; }
  }
  return { status: summary.blocked > 0 ? 'blocked' : (summary.notChecked > 0 ? 'not_checked' : 'passed'), checked: summary.notChecked < results.length, rootDir: dirPath, summary, results };
}

module.exports = { UI_TASTE_RULES, UI_FILE_EXTENSIONS, checkUiSource, checkUiFile, checkUiDirectory };
