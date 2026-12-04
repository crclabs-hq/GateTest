'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_MOTION_MS = 300;
const UI_FILE_EXTENSIONS = new Set(['.css', '.scss', '.tsx', '.jsx']);
const SKIP_DIRS = new Set(['node_modules', '.next', '.git', 'dist', 'build', 'coverage']);

const UI_TASTE_RULES = Object.freeze([
  Object.freeze({ id: 'ui-taste:no-transition-all', severity: 'high', summary: 'Disallow transition-all; animate explicit properties.' }),
  Object.freeze({ id: 'ui-taste:motion-over-300ms', severity: 'medium', summary: 'Keep motion <= 300ms on transform/opacity, never layout props.' }),
  Object.freeze({ id: 'ui-taste:focus-outline-removed', severity: 'high', summary: 'Never remove outline without a visible focus-visible ring.' }),
  Object.freeze({ id: 'ui-taste:missing-reduced-motion', severity: 'medium', summary: 'Guard animations/keyframes with prefers-reduced-motion or motion-reduce.' }),
  Object.freeze({ id: 'ui-taste:unscoped-hover', severity: 'medium', summary: 'Wrap raw CSS :hover rules inside @media (hover: hover).' }),
]);

const addFinding = (findings, ruleId, line, match, message) => findings.push({ ruleId, line, match, message });

function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

function detectKind(filePath, source, explicitKind) {
  if (explicitKind === 'css' || explicitKind === 'markup') return explicitKind;
  if (explicitKind === 'tsx' || explicitKind === 'jsx') return 'markup';
  if (/\.(?:css|scss|sass|less)$/i.test(filePath)) return 'css';
  if (/\.(?:tsx|jsx|ts|js|mjs|cjs|html)$/i.test(filePath)) return 'markup';
  if (/\bclassName\s*=|<[A-Za-z][^>]*>/.test(source)) return 'markup';
  return /\{[\s\S]*:[\s\S]*\}/.test(source) ? 'css' : 'markup';
}

function stripCommentsPreserveLines(source, kind) {
  const noBlock = source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  return kind === 'markup' ? noBlock.replace(/(^|[ \t])\/\/[^\n]*/g, '$1') : noBlock;
}

function extractCssRules(clean) {
  const rules = [];
  const mediaStack = [];
  const openRules = [];
  let depth = 0, keyframesDepth = -1, tokenStart = 0, quote = '';
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '{') {
      const slice = clean.slice(tokenStart, i);
      const prelude = slice.trim();
      const line = lineAt(clean, tokenStart + slice.search(/\S|$/));
      const nextDepth = depth + 1;
      if (/^@media\b/i.test(prelude)) {
        mediaStack.push({ depth: nextDepth, isHoverMedia: /\(\s*hover\s*:\s*hover\s*\)/i.test(prelude) });
      } else if (/^@keyframes\b/i.test(prelude)) {
        keyframesDepth = nextDepth;
      } else if (keyframesDepth > 0) {
        openRules.push({ type: 'keyframe', selector: prelude, start: i + 1, line, openDepth: nextDepth, inHoverMedia: false });
      } else if (!/^@/.test(prelude)) {
        openRules.push({ type: 'style', selector: prelude, start: i + 1, line, openDepth: nextDepth, inHoverMedia: mediaStack.some((m) => m.isHoverMedia) });
      }
      depth = nextDepth;
      tokenStart = i + 1;
    } else if (ch === '}') {
      if (openRules.length > 0 && openRules[openRules.length - 1].openDepth === depth) {
        const rule = openRules.pop();
        rules.push({ ...rule, body: clean.slice(rule.start, i) });
      }
      if (keyframesDepth === depth) keyframesDepth = -1;
      while (mediaStack.length > 0 && mediaStack[mediaStack.length - 1].depth === depth) mediaStack.pop();
      depth = Math.max(0, depth - 1);
      tokenStart = i + 1;
    } else if (ch === ';' && openRules.length === 0) tokenStart = i + 1;
  }
  return rules;
}

function checkNoTransitionAll(clean, findings) {
  for (const re of [/(?<![\w-])transition-all(?![\w-])/g, /\btransition(?:-property)?\s*:\s*all\b/gi]) {
    let m;
    while ((m = re.exec(clean)) !== null) {
      addFinding(findings, 'ui-taste:no-transition-all', lineAt(clean, m.index), m[0].trim(), 'Avoid transition-all; animate explicit properties (transform, opacity, colors).');
    }
  }
}

function checkCssMotion(clean, cssRules, findings) {
  const declRe = /\b(transition|animation)(-duration|-property)?\s*:([^;{}]+)/gi;
  let m;
  while ((m = declRe.exec(clean)) !== null) {
    const prop = (m[1] + (m[2] || '')).toLowerCase();
    const val = m[3];
    const line = lineAt(clean, m.index);
    if (!prop.endsWith('-property')) {
      const timeRe = /(?:^|[\s,])(\d+(?:\.\d+)?|\.\d+)(ms|s)(?=[\s,;)]|$)/gi;
      let tm;
      while ((tm = timeRe.exec(val)) !== null) {
        const ms = tm[2].toLowerCase() === 's' ? Number(tm[1]) * 1000 : Number(tm[1]);
        if (ms > MAX_MOTION_MS) addFinding(findings, 'ui-taste:motion-over-300ms', line, `${tm[1]}${tm[2]}`, `Duration ${tm[1]}${tm[2]} (${Math.round(ms)}ms) exceeds ${MAX_MOTION_MS}ms.`);
      }
    }
    if (prop === 'transition' || prop === 'transition-property') {
      const lm = /(?<![\w-])(width|height|top|left)(?![\w-])/i.exec(val.replace(/var\([^)]*\)/gi, ''));
      if (lm) addFinding(findings, 'ui-taste:motion-over-300ms', line, lm[1], `Animating layout property "${lm[1]}"; use transform or opacity.`);
    }
  }
  for (const rule of cssRules) {
    if (rule.type !== 'keyframe') continue;
    const km = /(?<![\w-])(width|height|top|left)\s*:/i.exec(rule.body);
    if (km) addFinding(findings, 'ui-taste:motion-over-300ms', lineAt(clean, rule.start + km.index), km[1], `Keyframe animates layout property "${km[1]}".`);
  }
}

function checkMotionOver300ms(clean, kind, cssRules, findings) {
  const twDurRe = /(?<![\w-])duration-(?:\[(\d+(?:\.\d+)?)(ms|s)\]|(\d+))(?![\w-])/g;
  let m;
  while ((m = twDurRe.exec(clean)) !== null) {
    const val = m[1] !== undefined ? Number(m[1]) : Number(m[3]);
    const ms = m[2] === 's' ? val * 1000 : val;
    if (ms > MAX_MOTION_MS) addFinding(findings, 'ui-taste:motion-over-300ms', lineAt(clean, m.index), m[0], `Class "${m[0]}" (${Math.round(ms)}ms) exceeds ${MAX_MOTION_MS}ms.`);
  }
  const twLayoutRe = /(?<![\w-])transition-\[([^\]]+)\]/g;
  while ((m = twLayoutRe.exec(clean)) !== null) {
    const lm = /(?<![\w-])(width|height|top|left)(?![\w-])/i.exec(m[1]);
    if (lm) addFinding(findings, 'ui-taste:motion-over-300ms', lineAt(clean, m.index), m[0], `Transition "${m[0]}" animates layout property "${lm[1]}".`);
  }
  checkCssMotion(clean, kind === 'css' ? cssRules : [], findings);
}

function checkFocusOutlineRemoved(clean, kind, cssRules, findings) {
  if (kind === 'css') {
    const hasVisible = cssRules.some(
      (r) => r.type === 'style' && /:focus-visible\b/i.test(r.selector)
        && (/\boutline\s*:\s*(?!none\b|0(?:px)?\b)/i.test(r.body) || /\bbox-shadow\s*:\s*(?!none\b)/i.test(r.body)),
    );
    for (const rule of cssRules) {
      if (rule.type !== 'style') continue;
      const om = /\boutline\s*:\s*(?:none|0(?:px)?)\b/i.exec(rule.body);
      if (!om) continue;
      const localRing = /\bbox-shadow\s*:\s*(?!none\b)/i.test(rule.body);
      if (!localRing && (/:focus-visible\b/i.test(rule.selector) || !hasVisible)) {
        addFinding(findings, 'ui-taste:focus-outline-removed', lineAt(clean, rule.start + om.index), om[0], 'Focus outline removed without visible :focus-visible replacement.');
      }
    }
    return;
  }
  const lines = clean.split('\n');
  const removedRe = /(?<![\w-])(?:focus:)?outline-(?:none|0)(?![\w-])|\boutline\s*:\s*['"]?(?:none|0(?:px)?)['"]?/i;
  const replaceRe = /(?:focus-visible:(?:ring|outline|underline|border)|focus:ring-(?!0\b)\d|focus:outline-(?!none\b|0\b)\d|:focus-visible)/;
  for (let i = 0; i < lines.length; i += 1) {
    const rm = removedRe.exec(lines[i]);
    if (!rm) continue;
    const win = lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 3)).join('\n');
    if (!replaceRe.test(win)) addFinding(findings, 'ui-taste:focus-outline-removed', i + 1, rm[0], 'Outline removed without visible focus-visible ring or outline replacement.');
  }
}

function checkMissingReducedMotion(clean, kind, findings) {
  if (/prefers-reduced-motion|motion-(?:reduce|safe):/i.test(clean)) return;
  const motionRe = kind === 'css'
    ? /@keyframes\b|\b(?:animation(?:-name)?|transition)\s*:\s*(?!none\b)/i
    : /(?<![\w-])animate-(?!none\b)[a-z0-9[\]-]+|@keyframes\b/;
  const m = motionRe.exec(clean);
  if (m) addFinding(findings, 'ui-taste:missing-reduced-motion', lineAt(clean, m.index), m[0].trim(), 'Animated UI lacks prefers-reduced-motion or motion-reduce guard.');
}

function checkUnscopedHover(kind, cssRules, findings) {
  if (kind !== 'css') return;
  for (const rule of cssRules) {
    if (rule.type === 'style' && /:hover\b/i.test(rule.selector) && !rule.inHoverMedia) {
      addFinding(findings, 'ui-taste:unscoped-hover', rule.line, rule.selector.slice(0, 80), 'Raw CSS :hover rule is not wrapped in @media (hover: hover).');
    }
  }
}

function checkUiSource(source, options = {}) {
  const filePath = typeof options.filePath === 'string' ? options.filePath : '';
  if (typeof source !== 'string') return { status: 'not_checked', checked: false, reason: 'source_not_string', filePath, findings: [] };
  if (source.trim().length === 0) return { status: 'not_checked', checked: false, reason: 'empty_source', filePath, findings: [] };
  const kind = detectKind(filePath, source, options.kind);
  const clean = stripCommentsPreserveLines(source, kind);
  const cssRules = kind === 'css' ? extractCssRules(clean) : [];
  const findings = [];
  checkNoTransitionAll(clean, findings);
  checkMotionOver300ms(clean, kind, cssRules, findings);
  checkFocusOutlineRemoved(clean, kind, cssRules, findings);
  checkMissingReducedMotion(clean, kind, findings);
  checkUnscopedHover(kind, cssRules, findings);
  return { status: findings.length > 0 ? 'blocked' : 'passed', checked: true, filePath, kind, findings };
}

function checkUiFile(filePath) {
  let content;
  try {
    if (!fs.statSync(filePath).isFile()) return { status: 'not_checked', checked: false, reason: 'not_a_file', filePath, findings: [] };
    const buf = fs.readFileSync(filePath);
    if (buf.includes(0)) return { status: 'not_checked', checked: false, reason: 'binary_file', filePath, findings: [] };
    content = buf.toString('utf8');
  } catch (err) {
    return { status: 'not_checked', checked: false, reason: err && err.code ? err.code : 'unreadable_file', filePath, findings: [] };
  }
  return checkUiSource(content, { filePath });
}

function walkUiFiles(dirPath, out = []) {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) walkUiFiles(full, out);
    else if (entry.isFile() && UI_FILE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) out.push(full);
  }
  return out;
}

function checkUiDirectory(dirPath) {
  const byRule = Object.fromEntries(UI_TASTE_RULES.map((r) => [r.id, 0]));
  const empty = { filesScanned: 0, passed: 0, blocked: 0, notChecked: 0, totalFindings: 0, byRule };
  let files;
  try {
    if (!fs.statSync(dirPath).isDirectory()) return { status: 'not_checked', checked: false, reason: 'not_a_directory', rootDir: dirPath, summary: empty, results: [] };
    files = walkUiFiles(dirPath).sort();
  } catch (err) {
    return { status: 'not_checked', checked: false, reason: err && err.code ? err.code : 'unreadable_directory', rootDir: dirPath, summary: empty, results: [] };
  }
  if (files.length === 0) return { status: 'not_checked', checked: false, reason: 'no_ui_files_found', rootDir: dirPath, summary: empty, results: [] };
  const results = files.map((file) => checkUiFile(file));
  const summary = { ...empty, filesScanned: results.length, byRule: { ...byRule } };
  for (const r of results) {
    if (r.status === 'passed') summary.passed += 1;
    else if (r.status === 'blocked') summary.blocked += 1;
    else summary.notChecked += 1;
    for (const f of r.findings) {
      summary.totalFindings += 1;
      summary.byRule[f.ruleId] = (summary.byRule[f.ruleId] || 0) + 1;
    }
  }
  const status = summary.blocked > 0 ? 'blocked' : (summary.notChecked > 0 ? 'not_checked' : 'passed');
  return { status, checked: summary.notChecked < results.length, rootDir: dirPath, summary, results };
}

module.exports = { UI_TASTE_RULES, UI_FILE_EXTENSIONS, checkUiSource, checkUiFile, checkUiDirectory };
