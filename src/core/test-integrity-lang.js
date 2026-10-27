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
const path = require('path');
const { maskSource } = require('./source-strip');

const LANG_BY_EXT = {
  js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'js', mts: 'js', cts: 'js', tsx: 'js',
  py: 'py', go: 'go', rs: 'rs',
};

/** 'js' (JS and TS), 'py', 'go', 'rs' — or null for a file the rules do not read. */
function languageOf(file) {
  const ext = path.extname(String(file || '')).slice(1).toLowerCase();
  return LANG_BY_EXT[ext] || null;
}

/**
 * Is this file test code? The canonical predicate (`isTestPath`, passed in by
 * the module as `this._isTestPath`) plus the one convention it does not know:
 * a Go test is `<name>_test.go` beside the code it tests. Compared on the
 * BASENAME's end, never as a substring of the path.
 */
function isTestLikeFile(file, isTestPath) {
  if (isTestPath(file)) return true;
  return languageOf(file) === 'go' && path.basename(String(file)).endsWith('_test.go');
}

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
    testLike: isTestLikeFile(hunk.file, isTestPath),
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

module.exports = {
  languageOf,
  isTestLikeFile,
  prepareHunk,
  changeRun,
  matchWithRaw,
  tokensOf,
  groupByFile,
  removedLineBag,
  consumeFromBag,
};
