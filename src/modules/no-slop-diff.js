'use strict';
/**
 * No-Slop, the diff-mode hard gate: `noSlop:banned-line` (error).
 *
 * Craig 2026-11-04 (mandatory for every platform that runs CI): the lines a
 * change ADDS may not carry an unfinished-work marker, a type or lint escape
 * hatch, an empty catch or console output. The banned list is section 5 of
 * docs/NO-SLOP-RULES.md; the whole-repo, warning-grade view is
 * `noSlop:todo-marker` in no-slop-code.js; this file is the added-line gate.
 * One finding per added line, id `noSlop:banned-line:<file>:<line>`, naming
 * every pattern the line hits.
 *
 * Words (case-insensitive, whole words, in comments, strings and code): the
 * four unfinished-work markers, the two "unfinished" phrases, the Latin filler
 * pair and the stand-in word. Quiet: inside a regex literal (a rule
 * definition), the stand-in word as a prop / attribute / class / pseudo-element
 * name (followed by = : - / ( or a word character, or preceded by . : -) or as
 * a bare identifier in code (a destructured prop), a quoted value that is
 * exactly the word (`variant="..."`, `kind: '...'`), a lower-case word that is
 * one part of a kebab-case name (`todo-marker`), and any longer token
 * (`todoList`, `0xXXXX`, `XXXX-XXXX`).
 * Which of those words is a stub and which is the SUBJECT of the line (a marker
 * screen, a mask, a recogniser for the stand-in word, prose about it) is decided
 * from the line's own evidence in no-slop-banned-words.js, which has the table.
 * Also: the two TypeScript suppression directives, in a comment; the `any`
 * annotation in .ts / .tsx / .mts / .cts code; an empty catch block, even with
 * `{` and `}` on two added lines (quiet when a comment of 10+ characters says
 * why); console output in code (quiet under `modules.codeQuality.excludePaths`, read from the run's config:
 * the paths where console output is the product).
 * Suppress a deliberate case with the host module's marker comment on the line
 * or the one above (the marker is passed in, never redefined here).
 *
 * Scope: production code, as the host module's `_kind` decides (test paths,
 * harness dirs, .d.ts and scripts/ are out). Markup files (.vue, .svelte,
 * .html) get the word, directive, catch and console rules on their <script>
 * bodies; the `any` rule is not applied to them.
 *
 * Not checked, said in the summary: no diff base; git unable to read the diff;
 * a file the masker could not align or that is over 2 MB.
 */

const fs = require('fs');
const path = require('path');
const { resolveDiffBase } = require('../core/diff-base');
const { splitLines } = require('../core/text-lines');
const { isSanctionedTodo } = require('./no-slop-lex');
const { markerIsStub, placeholderStubs, placeholderAssets, makeKindAt } = require('./no-slop-banned-words');

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const TS_EXTS = ['.ts', '.tsx', '.mts', '.cts'];
const NO_BASE_NOTE = 'banned lines (no diff base: run with --diff or --since)';

// Whole words: a longer token (`todoList`, `XXXX`, `0xXXXX`) never matches.
// Regex literals, not built strings: this file must pass its own gate.
const WORDS = [
  /(?<![\w$])(?:TODO|FIXME|XXX|HACK)(?![\w$])/gi,
  /(?<![\w$])(?:not\s+implemented|implement(?:ed)?\s+later|lorem\s+ipsum)(?![\w$])/gi,
];
const WORD_QUICK_RE = /todo|fixme|xxx|hack|implement|lorem|placeholder/i;
// The stand-in word as a prop, attribute, class or pseudo-element name is not the word.
const PLACEHOLDER_RE = /(?<![\w$.:-])placeholder(?![\w$=:/(-])/gi;
const DIRECTIVE_RE = /@ts-(?:ignore|nocheck)\b/;
const ANY_RE = /:\s*any(?![\w$])/;
const CONSOLE_RE = /\bconsole\.log\b/;
const CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g;

const stripTab = (p) => p.replace(/\t.*$/, '');

/** The body of every <script> block kept, everything else blanked (offsets and newlines preserved). */
function scriptOnly(content) {
  const blank = (s) => s.replace(/[^\n\r]/g, ' ');
  let out = '';
  let from = 0;
  for (const m of content.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    const bodyStart = m.index + m[0].indexOf('>') + 1;
    out += blank(content.slice(from, bodyStart)) + m[1];
    from = bodyStart + m[1].length;
  }
  return out + blank(content.slice(from));
}

/**
 * Parse a `git diff -U0` patch into Map<file, Set<line>> of ADDED lines. Hunk
 * line counts are honoured, so an added line that reads `++ x` is never taken
 * for a file header. `unread` counts files whose name git quoted.
 */
function parseAddedLines(patch) {
  const files = new Map();
  let cur = null;
  let unread = 0;
  let next = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of splitLines(patch)) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line[0] === '-') oldLeft -= 1;
      else if (line[0] === '+') { newLeft -= 1; if (cur) cur.add(next); next += 1; }
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = stripTab(line.slice(4));
      cur = null;
      if (p.startsWith('"')) unread += 1;
      else if (p !== '/dev/null') { cur = files.get(p.replace(/^b\//, '')) || new Set(); files.set(p.replace(/^b\//, ''), cur); }
      continue;
    }
    const h = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!h) continue;
    oldLeft = h[1] === undefined ? 1 : Number(h[1]);
    newLeft = h[3] === undefined ? 1 : Number(h[3]);
    next = Number(h[2]);
  }
  return { files, unread };
}

/** `rel` is `p`, inside `p`, or `p` is a path segment run of it (segments, not substrings). */
function underPath(rel, p) {
  const q = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return rel === q || rel.startsWith(`${q}/`) || rel.includes(`/${q}/`) || rel.endsWith(`/${q}`);
}

/**
 * The paths where console output is the product: `modules.codeQuality.excludePaths`
 * from the run's own config, whose default is DEFAULT_CONFIG's (config.js, the one
 * home of the list; importing that file here would drag the whole registry into
 * the module's import graph). A config without the accessor excludes nothing.
 */
function consoleExcluded(config) {
  const list = typeof config.getModuleConfig === 'function' ? (config.getModuleConfig('codeQuality') || {}).excludePaths : null;
  return Array.isArray(list) ? list : [];
}

/** A lower- or mixed-case word joined to a neighbour by `-` is a kebab-case name (`todo-marker`), not a marker. */
function isKebabPart(raw, m) {
  if (m[0] === m[0].toUpperCase()) return false;
  const before = raw[m.index - 1];
  const after = raw[m.index + m[0].length];
  return (before === '-' && /[\w]/.test(raw[m.index - 2] || '')) || (after === '-' && /[A-Za-z]/.test(raw[m.index + m[0].length + 1] || ''));
}

/** The whole literal is the stand-in word itself (an attribute or tag value), not prose. */
function isQuotedValue(raw, m) {
  const before = raw[m.index - 1];
  return /["'`]/.test(before || '') && raw[m.index + m[0].length] === before;
}

/** An alt, title or label attribute carries copy a visitor reads, so a stand-in value there is shipped. */
function isContentAttribute(raw, m) {
  const k = /([\w-]+)\s*=\s*["'`]$/.exec(raw.slice(Math.max(0, m.index - 40), m.index));
  return Boolean(k) && ['alt', 'title', 'label', 'aria-label'].includes(k[1].toLowerCase());
}

function wordLabels(raw, kindAt, isCode) {
  const labels = new Set();
  const name = (m) => m[0].replace(/\s+/g, ' ');
  const ctx = { memo: new Map() }; // per line: the list-run answers
  WORDS.forEach((re, group) => {
    for (const m of raw.matchAll(re)) {
      if (isKebabPart(raw, m) || (isCode && kindAt(m.index) === 'regex')) continue;
      if (raw[m.index + 4] === '(' && isSanctionedTodo(raw, m.index, m[0].length) && (!isCode || kindAt(m.index) === 'comment')) continue;
      // The four markers: a word that is the subject of the line (a screen, a mask, a list) is not one.
      if (group === 0 && isCode && !markerIsStub(raw, m, kindAt(m.index), ctx)) continue;
      labels.add(name(m));
    }
  });
  if (isCode) return [...labels, ...placeholderStubs(raw, kindAt, true), ...placeholderAssets(raw, kindAt)];
  for (const m of raw.matchAll(PLACEHOLDER_RE)) {
    if (isQuotedValue(raw, m) && !isContentAttribute(raw, m)) continue; // markup: a quoted whole value is an attribute value, not prose
    labels.add(name(m));
  }
  return [...labels, ...placeholderAssets(raw, () => 'string')];
}

function lineLabels(i, view) {
  const { rawLines, maskedLines, isCode, isTs, consoleOk } = view;
  const raw = rawLines[i] || '';
  const masked = maskedLines[i] || '';
  const kindAt = makeKindAt(rawLines, maskedLines, i);
  const labels = WORD_QUICK_RE.test(raw) ? wordLabels(raw, kindAt, isCode) : [];
  const d = DIRECTIVE_RE.exec(raw);
  if (d && (!isCode || kindAt(d.index) === 'comment')) labels.push('@ts-ignore / @ts-nocheck');
  if (isTs && ANY_RE.test(masked)) labels.push(': any');
  if (!consoleOk && CONSOLE_RE.test(masked)) labels.push('console.log');
  return labels;
}

const newlines = (text) => (text.match(/\n/g) || []).length;

/** Empty catch blocks: line (1-based) of each `catch` whose span touches an added line. */
function emptyCatches(view, added) {
  const rawText = view.rawLines.join('\n');
  const maskedText = view.maskedLines.join('\n');
  const out = [];
  for (const m of maskedText.matchAll(CATCH_RE)) {
    const reason = rawText.slice(m.index + m[0].lastIndexOf('{') + 1, m.index + m[0].length - 1)
      .replace(/\/\*|\*\/|\/\/|\*/g, '').replace(/\s+/g, ' ').trim();
    if (reason.length >= 10) continue;
    const first = 1 + newlines(maskedText.slice(0, m.index));
    const last = first + newlines(m[0]);
    for (let l = first; l <= last; l += 1) if (!added || added.has(l)) { out.push(first); break; }
  }
  return out;
}

function fileView(content, rel, kind, ext, { mod, excluded }) {
  const isCode = kind !== 'markup';
  const source = isCode ? content : scriptOnly(content);
  const masked = isCode ? mod._mask(content, rel, kind) : mod._mask(source, 'script.js', 'code');
  if (masked.length !== source.length) return null;
  return {
    rawLines: splitLines(content),
    maskedLines: splitLines(masked),
    isCode,
    isTs: isCode && TS_EXTS.includes(ext),
    consoleOk: excluded.some((p) => underPath(rel, p)),
  };
}

function reportFile(view, rel, added, { marker, result }) {
  const byLine = new Map();
  // A Set per line: one finding names each pattern once (spreading an array per label was quadratic on a minified line).
  const push = (line, label) => byLine.set(line, (byLine.get(line) || new Set()).add(label));
  const last = view.rawLines.length;
  for (let l = 1; l <= last; l += 1) {
    if (added && !added.has(l)) continue;
    for (const label of lineLabels(l - 1, view)) push(l, label);
  }
  for (const l of emptyCatches(view, added)) push(l, 'empty catch');
  let n = 0;
  for (const [line, labels] of [...byLine].sort((a, b) => a[0] - b[0])) {
    if (marker.test(view.rawLines[line - 1] || '') || marker.test(view.rawLines[line - 2] || '')) continue;
    result.addCheck(`noSlop:banned-line:${rel}:${line}`, false, {
      severity: 'error',
      // Judged on the added line itself, so the scorer's comment / string
      // discount (0.2 / 0.4, which would make an added to-do comment a soft,
      // non-blocking error) is the wrong question: an explicit value wins.
      confidence: 1,
      confidenceSignals: ['added-line gate'],
      file: rel,
      line,
      message: `Banned pattern on an added line: ${[...labels].join(', ')}`,
      fix: 'Finish the work or remove it; a deliberate case carries `// no-slop-ok` with the reason.',
    });
    n += 1;
  }
  return n;
}

function readChanges(mod, root, base, exts) {
  const specs = exts.map((e) => `*${e}`);
  const diff = mod._git(root, ['-c', 'core.quotepath=off', 'diff', '--relative', '-U0', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--diff-filter=ACMR', base.mergeBase, '--', ...specs]);
  const fresh = mod._git(root, ['ls-files', '--others', '--exclude-standard', '--', ...specs]);
  if (diff.exitCode !== 0 || fresh.exitCode !== 0) return null;
  const { files, unread } = parseAddedLines(diff.stdout);
  for (const rel of splitLines(fresh.stdout).filter(Boolean)) files.set(rel, null); // null = every line is new
  return { files, unread };
}

/**
 * Entry point, called by the host module's run().
 * @returns {{issues:number, note:string}} `note` is the "not checked" clause, or ''.
 */
function checkBannedLines(mod, { root, config, result, marker, exts }) {
  const ro = config._runnerOptions || {};
  const base = resolveDiffBase({ projectRoot: root, explicit: ro.against, incrementalSince: ro.incrementalSince, hosted: mod.hosted === true });
  if (!base) return { issues: 0, note: NO_BASE_NOTE };
  const changes = readChanges(mod, root, base, exts);
  if (!changes) return { issues: 0, note: 'banned lines (not checked: git could not read the diff)' };
  const excluded = consoleExcluded(config);
  let issues = 0;
  let unread = changes.unread;
  for (const [rel, added] of changes.files) {
    const ext = path.extname(rel).toLowerCase();
    const kind = mod._kind(rel, ext);
    if (!kind) continue;
    let content = null;
    try {
      const full = path.join(root, rel);
      content = fs.statSync(full).size > MAX_FILE_BYTES ? null : fs.readFileSync(full, 'utf-8');
    } catch { content = null; } // error-ok — an unreadable file is counted below, never passed
    const view = content === null ? null : fileView(content, rel, kind, ext, { mod, excluded });
    if (!view) { unread += 1; continue; }
    issues += reportFile(view, rel, added, { marker, result });
  }
  return { issues, note: unread ? `banned lines not checked in ${unread} file(s) git or the masker could not read` : '' };
}

module.exports = { checkBannedLines, parseAddedLines, scriptOnly, underPath, NO_BASE_NOTE };
