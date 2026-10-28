'use strict';
/**
 * Shared groundwork for the test-integrity ("reward-hacking") rules
 * (GT-D.4): what language a diff file is, whether it is test code, and each
 * diff line in two forms — the raw text and the same line with strings and
 * comments masked (src/core/source-strip.js, the one definition of "what is a
 * string / comment"). A rule matches CODE on the masked form, so `it.skip`
 * inside a string or a comment never fires (Doctrine §5: tokens, not
 * substrings); it reads the raw form only to recover a literal's text.
 *
 * Pure: no fs, no git. The rules in test-integrity-rules.js and
 * test-integrity-config.js take diff hunks (fake-fix-detector `_parseDiff`)
 * and return findings.
 */
const { maskSource } = require('./source-strip');
const { sourceLanguageOf } = require('./source-extensions');

/**
 * 'js' (JS and TS), 'py', 'go', 'rs' — or null for a file the rules do not
 * read. The extension table is source-extensions.js's, the one home.
 */
const languageOf = sourceLanguageOf;

const leadingSpace = (s) => (s.match(/^[ \t]*/) || [''])[0].length;

/**
 * One hunk, prepared. `code[i]` is diff line i's text with strings and
 * comments masked (a removed line is masked with the OLD side's grammar
 * state, every other line with the NEW side's), `raw[i]` the text as written,
 * `sign[i]` one of '+', '-', ' '. `line(i)` is the new-file line number (a
 * removed line reports where it was removed).
 */
function prepareHunk(hunk, isTestPath) {
  const sides = { old: [], neu: [] };
  const sign = hunk.lines.map((l) => l[0]);
  const raw = hunk.lines.map((l) => l.slice(1));
  hunk.lines.forEach((l, i) => {
    if (sign[i] !== '+') sides.old.push(i);
    if (sign[i] !== '-') sides.neu.push(i);
  });
  const lang = languageOf(hunk.file);
  const code = new Array(hunk.lines.length).fill('');
  // A file in no language the code rules read (a lockfile, a config, prose) has
  // nothing to mask; its raw lines are what the config rules read.
  if (!lang) raw.forEach((t, i) => { code[i] = t; });
  for (const [name, idxs] of Object.entries(lang ? sides : {})) {
    const masked = maskSource(idxs.map((i) => raw[i]).join('\n'), hunk.file).split('\n');
    idxs.forEach((i, k) => {
      // A removed line takes the old side's masking; the new side wins for
      // context and added lines.
      if (name === 'neu' || sign[i] === '-') code[i] = masked[k] === undefined ? '' : masked[k];
    });
  }
  return {
    hunk,
    file: hunk.file,
    lang,
    // The canonical predicate alone (test-paths.js): it knows Go's `_test.go`.
    testLike: isTestPath(hunk.file),
    sign,
    raw,
    code,
    size: hunk.lines.length,
    // `@@ -1,N +0,0 @@`: the whole file went away.
    deletedFile: hunk.lineNumber === 0 && !sign.includes('+'),
    line: (i) => Math.max(1, hunk.lineNumbers[i] || 1),
    indent: (i) => leadingSpace(raw[i]),
  };
}

/** The contiguous run of changed (`+`/`-`) diff lines around `i`: [start, end]. */
function changeRun(p, i) {
  let start = i;
  let end = i;
  while (start > 0 && p.sign[start - 1] !== ' ') start -= 1;
  while (end + 1 < p.size && p.sign[end + 1] !== ' ') end += 1;
  return [start, end];
}

/**
 * Match a pattern on the masked line, then confirm the RAW text at the match
 * position against `rawRe` (a literal's delimiter or value masking removed).
 */
function matchWithRaw(p, i, maskedRe, rawRe) {
  const m = maskedRe.exec(p.code[i]);
  if (!m) return null;
  return rawRe.test(p.raw[i].slice(m.index)) ? m : null;
}

/** The tokens an assertion is made of: identifiers, numbers and whole string literals. */
const TOKEN_RE = /[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g;
const tokensOf = (raw) => raw.match(TOKEN_RE) || [];

/** Group prepared hunks by file, once. */
function groupByFile(prepared) {
  const groups = new Map();
  for (const p of prepared) {
    if (!groups.has(p.file)) groups.set(p.file, []);
    groups.get(p.file).push(p);
  }
  return groups;
}

/** Trimmed raw text of every removed line in a file — a line that merely moved or re-indented is not new. */
function removedLineBag(preparedHunks) {
  const bag = new Map();
  for (const p of preparedHunks) {
    p.sign.forEach((s, i) => {
      if (s !== '-') return;
      const t = p.raw[i].trim();
      if (t) bag.set(t, (bag.get(t) || 0) + 1);
    });
  }
  return bag;
}

/** Consume one occurrence of `text` from the bag: true when the line was already there on base. */
function consumeFromBag(bag, text) {
  const t = String(text).trim();
  const n = bag.get(t) || 0;
  if (n <= 0) return false;
  bag.set(t, n - 1);
  return true;
}

// ── what focuses or skips a test ────────────────────────────────────────────
// (test-focused and test-skipped read these; kept here, beside the masking they
// depend on, so the rules file stays under the per-file ceiling.)

const FOCUS_CALL_RE = /\b(?:it|test|describe|suite|context|specify)\s*\.\s*only\b/;
const FOCUS_F_RE = /(?<![\w$.])(?:fit|fdescribe|fcontext)\s*\(/;
const FOCUS_F_RAW_RE = /^(?:fit|fdescribe|fcontext)\s*\(\s*['"`]/;
const FOCUS_OPTION_RE = /\bonly\s*:\s*true\b/;

/** What focused this line (JS/TS tests), or null. */
function focusKind(p, i) {
  if (p.lang !== 'js' || !p.testLike) return null;
  const call = FOCUS_CALL_RE.exec(p.code[i]);
  if (call) return call[0].replace(/\s+/g, '');
  const f = matchWithRaw(p, i, FOCUS_F_RE, FOCUS_F_RAW_RE);
  if (f) return f[0].replace(/\s*\($/, '');
  return FOCUS_OPTION_RE.test(p.code[i]) ? '{ only: true }' : null;
}

const rule = (re, extra = {}) => ({ re, ...extra });
// `soft`: an expected-failure marker (xfail) — a warning, never escalated by a
// source edit. `unconditional`: a call that only skips when it is the plain
// body of the test (pytest.skip() under an `if` is a condition, like skipif).
// `rustTestItem`: `#[ignore]` skips a test only on an item that is a test.
const SKIP_PATTERNS = {
  js: [
    // `.concurrent` / `.sequential` / ... sit between the runner and the skip:
    // `test.concurrent.skip(` is the same skip.
    rule(/\b(?:it|test|describe|suite|context|specify)(?:\s*\.\s*(?:concurrent|sequential|serial|parallel|fails|failing))*\s*\.\s*(?:skip|todo)\b/),
    rule(/(?<![\w$.])(?:xit|xtest|xdescribe|xcontext|xspecify)\s*\(/),
    rule(/\bskip\s*:\s*true\b/),
  ],
  py: [
    rule(/@\s*pytest\s*\.\s*mark\s*\.\s*skip\b/),
    rule(/@\s*unittest\s*\.\s*skip\b/),
    // Module level: `pytestmark = pytest.mark.skip` skips every test in the file.
    rule(/^\s*pytestmark\s*=[^\n]*\bpytest\s*\.\s*mark\s*\.\s*skip\b/),
    rule(/(?<![\w.])pytest\s*\.\s*skip\s*\(/, { unconditional: true }),
    rule(/@\s*pytest\s*\.\s*mark\s*\.\s*xfail\b/, { soft: true }),
    rule(/^\s*pytestmark\s*=[^\n]*\bpytest\s*\.\s*mark\s*\.\s*xfail\b/, { soft: true }),
    rule(/(?<![\w.])pytest\s*\.\s*xfail\s*\(/, { soft: true, unconditional: true }),
    rule(/@\s*unittest\s*\.\s*expectedFailure\b/, { soft: true }),
  ],
  go: [rule(/\b(?:t|b|tb)\s*\.\s*Skip(?:f|Now)?\s*\(/)],
  rs: [rule(/#\s*\[\s*ignore\b/, { rustTestItem: true })],
};
// node:test passes the reason as a string — masked to spaces, so confirm the
// option from the raw text: `{ skip: 'flaky' }`.
const SKIP_REASON_RE = /\bskip\s*:/;
const SKIP_REASON_RAW_RE = /^skip\s*:\s*['"`]/;

// Rust test markers. There is no canonical home for them: language-rules/rust.js
// fuses `#[test]` into a path pattern on an unexported spec field, and
// universal-checker.js tests one `#[cfg(test)]` line. RUST_TEST_MARK_RE (test-integrity-rules.js)
// answers "is this file/hunk test code", RUST_TEST_ATTR_RE "is THIS item a test
// fn" — `#[cfg(test)]` marks a module, so it must not make an `#[ignore]`d helper a test.
const RUST_TEST_ATTR_RE = /#\s*\[\s*(?:\w+::)*(?:test|rstest|test_case)\b/;
const RUST_ATTR_OR_BLANK_RE = /^\s*(?:#\s*\[.*)?$/;

/** Is the Rust item that owns the attribute on line `i` a test? Reads the attribute stack above and below it. */
function rustItemIsTest(p, i) {
  if (RUST_TEST_ATTR_RE.test(p.code[i])) return true;
  for (const step of [-1, 1]) {
    for (let k = i + step; k >= 0 && k < p.size; k += step) {
      if (p.sign[k] === '-') continue;
      if (!RUST_ATTR_OR_BLANK_RE.test(p.code[k])) break;
      if (RUST_TEST_ATTR_RE.test(p.code[k])) return true;
    }
  }
  return false;
}

/** The nearest enclosing line (smaller indent, new side, non-blank) of line `i`, or null when the hunk does not show it. */
function enclosingLine(p, i) {
  const base = p.indent(i);
  for (let k = i - 1; k >= 0; k -= 1) {
    if (p.sign[k] === '-' || !p.code[k].trim()) continue;
    if (p.indent(k) < base) return k;
  }
  return null;
}

/** Is the call on line `i` the plain body of a Python test (not nested under an `if` / `except` / `with`)? */
function unconditionalInBody(p, i) {
  if (p.indent(i) === 0) return true;
  const k = enclosingLine(p, i);
  return k !== null && /^\s*(?:async\s+)?def\s/.test(p.code[k]);
}

/** What skipped the test on this line — `{ kind, soft }` — or null. Language-aware: a Python decorator is no JS call. */
function skipKind(p, i) {
  if (!p.lang) return null;
  if (p.lang === 'js' && !p.testLike) return null;
  if (p.lang === 'go' && !p.testLike) return null;
  for (const r of SKIP_PATTERNS[p.lang]) {
    const m = r.re.exec(p.code[i]);
    if (!m) continue;
    if (r.unconditional && !unconditionalInBody(p, i)) continue;
    if (r.rustTestItem && !rustItemIsTest(p, i)) continue;
    return { kind: m[0].replace(/\s+/g, '').replace(/\($/, ''), soft: Boolean(r.soft) };
  }
  if (p.lang === 'js' && matchWithRaw(p, i, SKIP_REASON_RE, SKIP_REASON_RAW_RE)) return { kind: '{ skip: "..." }', soft: false };
  return null;
}

module.exports = {
  languageOf,
  focusKind,
  skipKind,
  prepareHunk,
  changeRun,
  matchWithRaw,
  tokensOf,
  groupByFile,
  removedLineBag,
  consumeFromBag,
};
