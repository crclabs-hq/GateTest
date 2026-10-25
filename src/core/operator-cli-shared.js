'use strict';
/**
 * Shared reading for the operator-run CLI eval proofs
 * (src/core/operator-cli-python.js, src/core/operator-cli-ruby.js).
 *
 * Both proofs end with the same question about the rest of the repo: does
 * any code the repo ships start THIS command itself — by name through the
 * framework's dispatcher, by importing it, or by spawning the CLI — where
 * the analysis would have to know what that caller hands it? The repo view
 * (`repo.texts()`, src/core/caller-index.js readProjectTexts: every non-test
 * text file, read once per run) is the evidence; a blind or missing view
 * answers "not proven".
 *
 * Documentation is the one kind of text that is never a caller: a prose
 * file is read by people, not run. Prose is Markdown / plain text /
 * reStructuredText / RDoc / AsciiDoc / Textile / Org, or a file whose whole
 * name is a conventional prose name (USAGE — Thor's help text — README,
 * CHANGELOG, …). django ships 20 lines of `python manage.py shell` in
 * docs/*.txt and rails 27 of `bin/rails runner` / `query` in guides/*.md and
 * two USAGE files; none of them runs anything. MDX, notebooks, templates,
 * YAML workflows, shell scripts, Procfiles and every other file are read.
 */

const path = require('path');

const PROSE_EXT_RE = /\.(?:md|markdown|mdown|mkd|txt|rst|rdoc|adoc|asciidoc|textile|org)$/i;
const PROSE_NAME_RE = /^(?:USAGE|README|CHANGELOG|CHANGES|HISTORY|NEWS|AUTHORS|CONTRIBUTORS|LICENSE|COPYING|NOTICE)$/i;

/** Is the repo-relative file documentation that nothing executes? */
function isProse(rel) {
  const base = path.posix.basename(String(rel || ''));
  return PROSE_EXT_RE.test(base) || PROSE_NAME_RE.test(base);
}

/**
 * The repo's non-prose sources — the command's own file included: a
 * command can start itself as well as any other file can — or null when the
 * view is missing or blind (fail closed). Each entry is `{ rel, text }`.
 */
function callerSources(repo) {
  if (!repo || typeof repo.texts !== 'function') return null;
  let view;
  try { view = repo.texts(); } catch { return null; }
  if (!view || view.blind || !Array.isArray(view.sources)) return null;
  return view.sources.filter((s) => !isProse(s.rel));
}

/** One answer per (proof, key) per run, kept on the repo object. */
function cached(repo, bucket, key, compute) {
  if (!repo) return compute();
  if (!repo[bucket]) repo[bucket] = new Map();
  if (!repo[bucket].has(key)) repo[bucket].set(key, compute());
  return repo[bucket].get(key);
}

// An argument list longer than this is not read (not proven): it bounds the
// scan from every opening bracket, so a file of unclosed calls stays linear.
const MAX_ARGS_CHARS = 20000;

/** Index of the bracket closing the one at `open` in masked `text` (any bracket kind nests), or -1. */
function closeOf(text, open) {
  let depth = 0;
  const end = Math.min(text.length, open + MAX_ARGS_CHARS);
  for (let k = open; k < end; k += 1) {
    const ch = text[k];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if ((ch === ')' || ch === ']' || ch === '}') && --depth === 0) return k;
  }
  return -1;
}

/**
 * Split masked `text` at top-level commas: [{ text, at, len }] — the trimmed
 * piece and its span in `text`. Blank pieces are dropped unless `keepEmpty`:
 * Ruby's mask blanks a string literal to spaces, and its span (the whole
 * blank piece) must survive so the raw literal can be read there.
 */
function splitArgs(text, keepEmpty = false) {
  const out = [];
  let depth = 0;
  let from = 0;
  for (let k = 0; k <= text.length; k += 1) {
    const ch = text[k];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (k === text.length || (ch === ',' && depth === 0)) {
      const piece = text.slice(from, k);
      const lead = piece.length - piece.trimStart().length;
      if (piece.trim()) out.push({ text: piece.trim(), at: from + lead, len: piece.trim().length });
      else if (keepEmpty && piece.length) out.push({ text: '', at: from, len: piece.length });
      from = k + 1;
    }
  }
  return out;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Does some line of `text` name the CLI program (`program`, a regex source)
 * and, after it on the same line, the command word `word` (`wordRe`, a regex
 * source matching the word as a token)? One pass per line from the program's
 * first occurrence, so a long line repeating the program stays linear.
 */
function spawnsCommand(text, program, wordRe) {
  const prog = new RegExp(program, 'g');
  const word = new RegExp(wordRe);
  let m;
  while ((m = prog.exec(text)) !== null) {
    const after = m.index + m[0].length;
    const nl = text.indexOf('\n', after);
    const lineEnd = nl === -1 ? text.length : nl;
    if (word.test(text.slice(after, lineEnd))) return true;
    if (nl === -1) return false;
    prog.lastIndex = nl + 1;
  }
  return false;
}

/** The line holding absolute offset `at`, given ascending line `starts` (binary search). */
function lineOf(starts, at) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= at) lo = mid; else hi = mid - 1;
  }
  return lo;
}

module.exports = { isProse, callerSources, cached, closeOf, splitArgs, escapeRe, spawnsCommand, lineOf };
