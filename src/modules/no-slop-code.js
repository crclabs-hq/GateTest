'use strict';
/**
 * Pure scanners behind the noSlop module, CODE half (rules 1, 2, 3 and 10).
 * The UI half is src/modules/no-slop-ui.js; the walk, scope and finding
 * plumbing is src/modules/no-slop.js.
 *
 * Each scanner takes one file's raw text and its MASKED text
 * (src/core/source-strip.js: strings, regexes and comments blanked, offsets
 * preserved) and returns `[{ rule, line | offset, severity, message, fix }]`.
 * Every deciding regex runs on the masked text, so a fixture string or a
 * sentence in a comment can never fire a code rule. The raw text is read only
 * where the evidence lives inside a comment (rule 1).
 */

const path = require('path');
const { literalKindAt } = require('../core/source-strip');
const { matchClose } = require('./forensic-stub-scan');
const { stringMap, isSanctionedTodo } = require('./no-slop-lex');
const { isDocumentedNoop, ignoresEveryParam } = require('./no-slop-noop');

// ── rule 1: todo-marker ──────────────────────────────────────────────
// The marker word is case-sensitive (`todoList` is an identifier, not a marker)
// and stands alone: an upper-case constant built on it, a slash-joined list of the
// words and a "triple-X" phone mask are not it.
const WORD_RE = /(?<![\w\-/.'"`])(?:TODO|FIXME|XXX|HACK)(?![\w\-/'"`])/g;
const LATER_RE = /\b[Ii]mplement(?:ed)?\s+later\b/;
// A marker is a note to the next reader: it opens the comment or carries a colon /
// owner (a bracketed name, then a colon). The word inside a sentence describes
// markers; it is not one.
//
// "Opens the comment" is a decision about the text BEFORE the marker, and it is
// made once per candidate on a line that can be one megabyte long (a minified or
// generated file), so it must cost the size of the run it looks at, never the
// length of the prefix. `endsWithOpener` answers it from the characters at the
// end of the prefix. Its reference definition, kept verbatim in
// tests/no-slop-todo-marker-linear.test.js and compared on every position of a
// hand list and 20,000 random lines, is
//   /(?<![`'"\w])(?:\/\/+|\/\*+|#+)\s*$|^\s*\*+\s*$/.test(prefix)
const WS_RE = /\s/;
const NOT_BEFORE_RE = /[`'"\w]/;
const TAGGED_Y = /(?::|\((?!["'`)]))/y;
const WORD_LIST_Y = /\s*[/|,]\s*(?:TODO|FIXME|XXX|HACK)\b/y;
// `<marker>: implement` is claudeCompliance's finding (src/modules/claude-compliance.js
// stub patterns); it is not re-reported here.
const OWNED_ELSEWHERE_Y = /(?:TODO|FIXME):?\s*implement\b/iy;

const stickyAt = (re, text, at) => { re.lastIndex = at; return re.test(text); };
// The opener's first character may not follow a quote, backtick or word character.
const freeBefore = (line, i) => i <= 0 || !NOT_BEFORE_RE.test(line[i - 1]);

/** Start of the run of `ch` that ends just before `end`. */
function runStart(line, end, ch) {
  let r = end;
  while (r > 0 && line[r - 1] === ch) r -= 1;
  return r;
}

/** Does `line.slice(0, idx)` end in a comment opener (`//`, `/*`, `#`, a lone `*` line) and spaces? */
function endsWithOpener(line, idx) {
  let e = idx;
  while (e > 0 && WS_RE.test(line[e - 1])) e -= 1;
  const last = e > 0 ? line[e - 1] : '';
  if (last === '#') {
    const r = runStart(line, e, '#');
    return e - r >= 2 || freeBefore(line, r);
  }
  if (last === '/') {
    const r = runStart(line, e, '/');
    const k = e - r;
    return k >= 3 || (k === 2 && freeBefore(line, r));
  }
  if (last !== '*') return false;
  const r = runStart(line, e, '*');
  if (r > 0 && line[r - 1] === '/' && freeBefore(line, r - 1)) return true;
  let b = r;
  while (b > 0 && WS_RE.test(line[b - 1])) b -= 1;
  return b === 0; // only spaces, then stars: a block comment's continuation line
}

// An owner in brackets or a colon tags a note; a quoted message or empty brackets
// is Kotlin's built-in call; a slash-joined run of the words is a list of markers.

function markerIn(line) {
  WORD_RE.lastIndex = 0;
  let ticks = 0; // backticks before `scanned`: a marker inside a backtick span of a comment quotes the word
  let scanned = 0;
  for (let m = WORD_RE.exec(line); m; m = WORD_RE.exec(line)) {
    for (; scanned < m.index; scanned += 1) if (line.charCodeAt(scanned) === 96) ticks += 1;
    if (ticks % 2 === 1 || isSanctionedTodo(line, m.index, m[0].length)) continue;
    const after = m.index + m[0].length;
    if (stickyAt(OWNED_ELSEWHERE_Y, line, m.index) || stickyAt(WORD_LIST_Y, line, after)) continue;
    if (endsWithOpener(line, m.index) || stickyAt(TAGGED_Y, line, after)) return { word: m[0], index: m.index };
  }
  const later = LATER_RE.exec(line);
  return later ? { word: later[0], index: later.index } : null;
}

// A comment is blank in the masked text, while a regex or string keeps its delimiters.
// So the opener (`//`, `/*`, `#`) is blank there and not inside a string. The
// line-local guess in literalKindAt cannot see a template that closed on an
// earlier line; the whole-file string map can.
function inComment(raw, masked, inString, start, line, index, fallback) {
  const before = line.slice(0, index);
  const at = Math.max(before.lastIndexOf('//'), before.lastIndexOf('/*'), before.lastIndexOf('#'));
  if (at < 0) return fallback() === 'comment';
  const pos = start + at;
  return masked[pos] === ' ' && !inString[pos];
}

function scanTodoMarkers(raw, masked) {
  const rawLines = raw.split(/\r?\n/);
  const maskedLines = masked.split(/\r?\n/);
  const hits = [];
  let inString = null; // built on the first marker candidate: most files have none
  let lineStart = 0;
  for (let i = 0; i < rawLines.length; i += 1) {
    const start = lineStart;
    lineStart += rawLines[i].length + (raw[start + rawLines[i].length] === '\r' ? 2 : 1);
    const m = markerIn(rawLines[i]);
    if (!m) continue;
    inString = inString || stringMap(masked);
    if (inString[start + m.index] || !inComment(raw, masked, inString, start, rawLines[i], m.index, () => literalKindAt(rawLines, maskedLines, i, m.index))) continue;
    hits.push({
      rule: 'todo-marker',
      line: i + 1,
      severity: 'warning',
      message: `Unfinished-work marker "${m.word}" left in a comment in production code`,
      fix: 'Finish the work, delete the marker, or open a tracked issue and reference it. A deliberate one: add // no-slop-ok on the line above.',
    });
  }
  return hits;
}

// ── shared: find a function body after a parameter list ──────────────
/** Index of the `{` that opens a body after `)` at `closeParen`, or -1. */
function bodyOpenAfter(masked, closeParen, arrow) {
  const re = arrow ? /^\s*(?::[^{;=]*)?\s*=>\s*\{/ : /^\s*(?::[^{;=]*)?\s*\{/;
  const m = re.exec(masked.slice(closeParen + 1, closeParen + 400));
  return m ? closeParen + m[0].length : -1;
}

/** End of the expression starting at `from`: a depth-0 `;`, `,`, newline, or an unmatched closer. */
function expressionEnd(m, from) {
  let depth = 0;
  for (let i = from; i < m.length; i += 1) {
    const c = m[i];
    if ('([{'.includes(c)) depth += 1;
    else if (')]}'.includes(c)) { if (depth === 0) return i; depth -= 1; }
    else if (depth === 0 && (c === ';' || c === ',' || c === '\n')) return i;
  }
  return m.length;
}

/** An expression-bodied arrow after `)`: `{ open, close, expr: true }` or null. */
function arrowExpressionAfter(masked, closeParen) {
  const m = /^\s*(?::[^{;=]*)?\s*=>\s*(?=[^\s{])/.exec(masked.slice(closeParen + 1, closeParen + 400));
  if (!m) return null;
  const open = closeParen + 1 + m[0].length;
  return { open, close: expressionEnd(masked, open), expr: true };
}

/** `{ open, close }` of the body whose `(` is at `openParen`, or null; `expr` bodies only when asked. */
function bodyOf(masked, openParen, arrow, allowExpr = false) {
  const closeParen = matchClose(masked, openParen);
  if (closeParen < 0) return null;
  const open = bodyOpenAfter(masked, closeParen, arrow);
  if (open < 0) return allowExpr && arrow ? arrowExpressionAfter(masked, closeParen) : null;
  const close = matchClose(masked, open);
  return close < 0 ? null : { open, close, expr: false };
}

// ── rule 2: empty-body ───────────────────────────────────────────────
const NOOP_NAME_RE = /^(?:no_?op|identity|void\w*)$/i;
// The VS Code API requires `export function deactivate()`, empty when nothing needs disposing.
const VSCODE_IMPORT_RE = /\b(?:from\s*|require\s*\(\s*|import\s*\(?\s*)["']vscode["']/;

/** The name declares the no-op: `noop` as a camel or snake segment (noopHeartbeat, createNoopLogger, heartbeat_noop, NoOp). */
function namesANoop(name) {
  if (NOOP_NAME_RE.test(name)) return true;
  const words = nameWordList(name);
  return words.some((w, i) => w === 'noop' || (w === 'no' && words[i + 1] === 'op'));
}
const EXPORTED_FORMS = [
  // export [default] [async] function name(  — a declaration
  { re: /\bexport\s+(?:default\s+)?(?:async\s+)?function\b\s*\*?\s*([A-Za-z_$][\w$]*)?\s*(?:<[^>(]*>)?\s*\(/g, arrow: () => false },
  // export const name = [async] [function] (  — arrow or function expression
  { re: /\bexport\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+?)?=\s*(?:async\s+)?(function\b[^(]*)?\(/g, arrow: (m) => !m[2] },
  // exports.name = / module.exports.name =
  { re: /\b(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(function\b[^(]*)?\(/g, arrow: (m) => !m[2] },
];

function scanEmptyBodies(masked, raw = '') {
  const hits = [];
  if (!/\bexports?\b/.test(masked)) return hits;
  const isVscodeFile = VSCODE_IMPORT_RE.test(raw);
  for (const { re, arrow } of EXPORTED_FORMS) {
    re.lastIndex = 0;
    for (let m = re.exec(masked); m; m = re.exec(masked)) {
      const name = m[1] || 'default';
      if (namesANoop(name) || (name === 'deactivate' && isVscodeFile)) continue;
      const openParen = m.index + m[0].length - 1;
      const body = bodyOf(masked, openParen, arrow(m));
      if (!body || masked.slice(body.open + 1, body.close).trim() !== '') continue;
      if (isDocumentedNoop(raw, m.index, body.open, body.close)) continue;
      if (!actsOnSomething(name) && ignoresEveryParam(masked.slice(openParen + 1, matchClose(masked, openParen)))) continue;
      hits.push({
        rule: 'empty-body',
        offset: m.index,
        severity: 'error',
        message: `Exported function "${name}" has an empty body (or only a comment): callers get success and nothing happens`,
        fix: 'Implement it, throw a clear "unsupported" error, or stop exporting it. A deliberate no-op is named noop/identity, or says so in a comment with a reason ("intentionally empty: nothing to clean up").',
      });
    }
  }
  return hits;
}

// ── rule 3: fake-success ─────────────────────────────────────────────
const ACTION_VERBS = [
  'validate', 'verify', 'check', 'save', 'send', 'delete', 'remove', 'update', 'sync', 'process',
  'upload', 'publish', 'authenticate', 'authorize', 'charge', 'refund', 'migrate', 'deploy', 'run',
  'execute', 'submit', 'persist', 'write', 'notify', 'connect',
];
// The verb must END at a word boundary of the identifier: `runner` and
// `checkout` are not `run` / `check`; `runAll` and `check_all` are.
const VERB_RE = new RegExp(`^(?:${ACTION_VERBS.join('|')})(?:$|[A-Z_0-9$])`);
const FAKE_BODY_RE = /^return (?:true|\{ ?(?:success|ok|done) ?: ?true ?,? ?\}|Promise\.resolve\((?:true|\{ ?success ?: ?true ?,? ?\})\));?$/;
// NAME(  — a declaration or a method;  NAME = / NAME: [async] [function] (  — an assignment.
const CALL_LIKE_RE = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:<[^>(){}]*>)?\s*\(/g;
const ASSIGNED_RE = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?::\s*[A-Za-z_$][\w$<>[\]., |&]*)?\s*[:=]\s*(?:async\s+)?(function\b[^(]*)?\(/g;

function nameWordList(name) {
  return name.split(/(?=[A-Z])|[_\d$]+/).filter(Boolean).map((w) => w.toLowerCase());
}

/** A health probe answers a constant on purpose. */
function isHealthProbe(name) {
  return nameWordList(name).some((w) => w === 'ping' || w.startsWith('health'));
}

function isActionName(name) {
  const lowered = name.charAt(0).toLowerCase() + name.slice(1);
  return VERB_RE.test(lowered) && !isHealthProbe(name);
}

// An empty body under this name is a stub: an action, an action word, or an event handler.
const actsOnSomething = (name) => isActionName(name) || /^(?:handle|on)[A-Z]/.test(name) || nameWordList(name).some((w) => ACTION_VERBS.includes(w));
function fakeSuccessHit(name, offset) {
  return {
    rule: 'fake-success',
    offset,
    severity: 'error',
    message: `"${name}" is named for an action but its whole body returns success without doing it`,
    fix: 'Do the work and return its real result, or throw. If it is a deliberate stub keep it out of production code.',
  };
}

function collectFunctions(masked, re, arrowOf) {
  const found = [];
  re.lastIndex = 0;
  for (let m = re.exec(masked); m; m = re.exec(masked)) {
    if (!isActionName(m[1])) continue;
    const body = bodyOf(masked, m.index + m[0].length - 1, arrowOf(m), true);
    if (body) found.push({ name: m[1], offset: m.index, body });
  }
  return found;
}

// `return ({ success: true })` and `return (true)` are the same answer as without the parens.
const unwrapParens = (t) => t.replace(/^return \(\s*(.*?)\s*\)(;?)$/, 'return $1$2');

function scanFakeSuccess(masked) {
  if (!/\breturn\b|=>/.test(masked)) return [];
  const seen = new Set();
  const hits = [];
  const all = [
    ...collectFunctions(masked, CALL_LIKE_RE, () => false),
    ...collectFunctions(masked, ASSIGNED_RE, (m) => !m[2]),
  ];
  for (const f of all) {
    if (seen.has(f.body.open)) continue;
    seen.add(f.body.open);
    const inner = f.body.expr ? `return ${masked.slice(f.body.open, f.body.close)}` : masked.slice(f.body.open + 1, f.body.close);
    const text = unwrapParens(inner.replace(/\s+/g, ' ').trim());
    if (FAKE_BODY_RE.test(text)) hits.push(fakeSuccessHit(f.name, f.offset));
  }
  return hits;
}

// ── rule 10: dep-unexplained (pure part; the git calls are in no-slop.js) ──
const DEP_SECTIONS = ['dependencies', 'devDependencies'];
const ALL_SECTIONS = [...DEP_SECTIONS, 'optionalDependencies', 'peerDependencies'];

function parseJson(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/** Names in dependencies/devDependencies of `now` that no section of `base` has. */
function addedDependencies(base, now) {
  const had = new Set();
  for (const s of ALL_SECTIONS) for (const k of Object.keys((base && base[s]) || {})) had.add(k);
  const added = [];
  for (const s of DEP_SECTIONS) {
    for (const k of Object.keys((now && now[s]) || {})) if (!had.has(k) && !added.includes(k)) added.push(k);
  }
  return added;
}

/** Is `name` a word in the commit messages `log`? (`@scope/pkg` is matched whole.) */
function mentionedIn(name, log) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w@/-])${escaped}(?![\\w-])`, 'i').test(log);
}

/** Does this repo use Tailwind? package.json, tailwind.config.*, or a stylesheet. `readText(file)` is the caller's reader. */
function usesTailwind(files, readText) {
  for (const f of files) {
    const base = path.basename(f);
    if (/^tailwind\.config\.[cm]?[jt]s$/.test(base)) return true;
    if (base === 'package.json') {
      const pkg = parseJson(readText(f) || '');
      const all = pkg ? { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies } : {};
      if (Object.prototype.hasOwnProperty.call(all, 'tailwindcss')) return true;
    }
  }
  return files.some((f) => f.endsWith('.css') && /@tailwind\b|@import\s+["']tailwindcss/.test(readText(f) || ''));
}

module.exports = {
  usesTailwind,
  scanTodoMarkers,
  markerIn,
  endsWithOpener,
  scanEmptyBodies,
  scanFakeSuccess,
  addedDependencies,
  mentionedIn,
  parseJson,
  isActionName,
};
