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
 * EVERY file is read; what differs is how a line can start the command.
 *  - In the language's own files (a .py, a .rb/.rake), dispatch calls,
 *    imports and class mentions are read structurally on the masked text,
 *    and a spawn of the CLI inside the code is not proven — what such a
 *    call hands the command is the code's business (`subprocess.run([...,
 *    "shell"], input=request.body)`).
 *  - A prose file (Markdown, plain text, reStructuredText, RDoc, AsciiDoc,
 *    Textile, Org, a man page; USAGE — Thor's help text — README,
 *    CHANGELOG…) runs
 *    nothing: it reaches the command only when an operator types a command
 *    line out of it, and that is the operator's own input. Its API mentions
 *    are documentation (django docs/ref/django-admin.txt shows
 *    `call_command(name, *args, **options)`; rails guides/initialization.md
 *    quotes commands.rb). Its COMMAND LINES are still judged, as a shell
 *    script's are — a crontab kept as .txt, a README recipe that pipes a
 *    download in, must still block.
 *  - A shell-like file (sh/bash/zsh/fish, YAML — CI workflows — Procfile,
 *    Dockerfile, Makefile, crontab) is judged by its command lines.
 *  - Any other file (a template, a notebook, a language this proof does not
 *    read) fails closed on a dispatch call it cannot read as a literal, and
 *    on any command line.
 * A command line is proven only when nothing on it is data the line did not
 * write itself: no variable, command or process substitution, no template
 * hole (`${{ }}`, `{{ }}`, `<% %>`, `#{}`), no pipe into the command (except
 * from `echo`/`printf` of a literal or `cat` of a path), no xargs, and a
 * heredoc whose body has none of these (or a quoted delimiter). django's 20
 * documented `manage.py shell` lines and rails' 27 `bin/rails runner` /
 * `query` lines in guides and USAGE files are all literal.
 */

const path = require('path');

const PROSE_EXT_RE = /\.(?:md|markdown|mdown|mkd|txt|rst|rdoc|adoc|asciidoc|textile|org|man|[1-9])$/i;
const PROSE_NAME_RE = /^(?:USAGE|README|CHANGELOG|CHANGES|HISTORY|NEWS|AUTHORS|CONTRIBUTORS|LICENSE|COPYING|NOTICE)$/i;
const SHELL_EXT_RE = /\.(?:sh|bash|zsh|fish|ya?ml)$/i;
const SHELL_NAME_RE = /^(?:Procfile(?:\.\w+)?|Dockerfile(?:\.\w+)?|Containerfile|Makefile|GNUmakefile|crontab)$/i;

/** 'prose' | 'shell' | 'other' for a repo-relative path. */
function fileKind(rel) {
  const base = path.posix.basename(String(rel || ''));
  if (PROSE_EXT_RE.test(base) || PROSE_NAME_RE.test(base)) return 'prose';
  if (SHELL_EXT_RE.test(base) || SHELL_NAME_RE.test(base)) return 'shell';
  return 'other';
}

/**
 * Every source of the repo view — the command's own file included: a
 * command can start itself as well as any other file can — each as
 * `{ rel, text, kind }`, or null when the view is missing or blind (fail
 * closed).
 */
function callerSources(repo) {
  if (!repo || typeof repo.texts !== 'function') return null;
  let view;
  try { view = repo.texts(); } catch { return null; }
  if (!view || view.blind || !Array.isArray(view.sources)) return null;
  // Once per view: the token reading keeps each file's parsed view on its source.
  if (repo._operatorCliSources && repo._operatorCliSources.view === view) return repo._operatorCliSources.list;
  const list = view.sources.map((s) => ({ rel: s.rel, text: s.text, kind: fileKind(s.rel) }));
  repo._operatorCliSources = { view, list };
  return list;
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

// Data on a command line that the line did not write itself.
const EXPANSION_RE = /\$[A-Za-z_{(@*#?!0-9]|\{\{|<%|#\{|%\{|[<>]\(/;
const PROMPT_RE = /^\s*(?:[-*+]\s+)?(?:\.\.\.\\>|[$%#>]|>>>)?\s*/;
const LITERAL_FEED_RE = /^(?:(?:echo|printf)\s+(["'])[^"'$`\\]*\1|cat\s+[\w./-]+)$/;

/**
 * Is the command line holding the program match [at, end) on its line
 * [ls, le) of `text` made only of what it writes itself? See the file
 * comment. rst's ``inline literal`` and Markdown's `code` spans are
 * formatting: a span opened before the program ends the line at its close.
 * Returns the offset where the command ends (past a heredoc body), or -1.
 */
function literalCommandLine(text, ls, le, at, end) {
  const line = text.slice(ls, le).replace(/``/g, '`');
  const shift = text.slice(ls, at).length - text.slice(ls, at).replace(/``/g, '`').length;
  const p = at - ls - shift;
  const prefix = line.slice(0, p);
  let tail = line.slice(p + (end - at));
  const ticks = (prefix.match(/`/g) || []).length;
  let lead = prefix.replace(PROMPT_RE, '');
  if (ticks % 2 === 1) {
    const close = tail.indexOf('`');
    if (close >= 0) tail = tail.slice(0, close);
    lead = lead.slice(lead.lastIndexOf('`') + 1);
  } else if (tail.includes('`')) return -1;
  if (EXPANSION_RE.test(prefix) || EXPANSION_RE.test(tail) || /\bxargs\b/.test(prefix)) return -1;
  if (lead.includes('|')) {
    const k = lead.lastIndexOf('|');
    if (!LITERAL_FEED_RE.test(lead.slice(0, k).replace(PROMPT_RE, '').trim())) return -1;
  }
  const doc = /<<[-~]?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(tail);
  if (!doc) return /<</.test(tail) ? -1 : le;
  // The body runs to the delimiter line; unquoted, it may expand.
  let from = le + 1;
  for (let k = 0; k < 2000 && from <= text.length; k += 1) {
    const nl = text.indexOf('\n', from);
    const l = text.slice(from, nl === -1 ? text.length : nl).replace(PROMPT_RE, '');
    if (l.trim() === doc[2]) return nl === -1 ? text.length : nl;
    if (!doc[1] && (EXPANSION_RE.test(l) || l.includes('`'))) return -1;
    if (nl === -1) break;
    from = nl + 1;
  }
  return -1;
}

/**
 * Does some line of `text` start the CLI — name `program` (a regex source)
 * and, after it on the same line, the command word (`wordRe`) — in a way
 * not proven to be the operator's own literal input? With `lenient` false
 * (code, or a format this does not read) every such line counts. One pass
 * per line from the program's first occurrence: linear.
 */
function spawnsCommand(text, program, wordRe, lenient = false) {
  const prog = new RegExp(program, 'g');
  const word = new RegExp(wordRe);
  let m;
  while ((m = prog.exec(text)) !== null) {
    const after = m.index + m[0].length;
    const nl = text.indexOf('\n', after);
    const lineEnd = nl === -1 ? text.length : nl;
    let next = nl + 1;
    if (word.test(text.slice(after, lineEnd))) {
      if (!lenient) return true;
      const ls = text.lastIndexOf('\n', m.index) + 1;
      const done = literalCommandLine(text, ls, lineEnd, m.index, after);
      if (done < 0) return true;
      next = Math.max(next, done + 1);
    }
    if (nl === -1 || next >= text.length) return false;
    prog.lastIndex = next;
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

module.exports = { fileKind, callerSources, cached, closeOf, splitArgs, escapeRe, spawnsCommand, lineOf, literalCommandLine };
