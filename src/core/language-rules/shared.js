'use strict';
/**
 * Shared helpers for the line-rule language specs (Go, Python, Java, Rust).
 *
 * The universal checker runs regex rules line by line. Until 2026-10-15 it
 * matched the RAW line, so a rule could not tell code from a string or a
 * trailing comment: `log.Printf("recovered from panic(%v)", r)` was a Go
 * panic, `raise ValueError("never eval() input")` was a Python eval. The four
 * measured languages now match the MASKED line (src/core/source-strip.js,
 * the one definition of where literals begin and end) and read string
 * content from the raw line only where a rule needs it (SQL text, a cipher
 * transformation). These helpers are what those rules share.
 *
 * Every rule receives one context object (built once per line by the
 * checker):
 *
 *   { raw, masked, rawLines, maskedLines, index, relPath }
 *
 * raw / masked are the current line; rawLines / maskedLines the whole file,
 * offset-for-offset (a masked character is a space, newlines stay).
 */

/**
 * SQL statement shape, read from a string literal's CONTENT. Upper-case
 * keywords in statement order only — `"select an option: %s"` and
 * `"Update failed: %v"` are prose, not SQL. One definition: the Go
 * `sql-sprintf` and Rust `sql-format` rules both import it.
 */
const SQL_SHAPE_RE = /^\s*(?:SELECT\s[\s\S]*?\bFROM\s|INSERT\s+INTO\s|UPDATE\s+\S+\s+SET\s|DELETE\s+FROM\s)/;

/** Leading whitespace width (tabs count as one column, as gofmt writes them). */
function indentOf(line) {
  const m = /^[\t ]*/.exec(line);
  return m ? m[0].length : 0;
}

/** True when column `col` of the line is code (not inside a masked literal). */
function isCodeAt(ctx, col) {
  return col >= 0 && col < ctx.raw.length && ctx.masked[col] === ctx.raw[col];
}

/**
 * Every match of a GLOBAL regex on the masked line, as start offsets. The
 * masked line carries no string or comment text, so every offset is code.
 */
function codeMatches(ctx, globalRe) {
  const out = [];
  globalRe.lastIndex = 0;
  let m;
  while ((m = globalRe.exec(ctx.masked)) !== null) {
    out.push({ index: m.index, end: m.index + m[0].length });
    if (m[0].length === 0) globalRe.lastIndex += 1;
  }
  return out;
}

/**
 * The content of the string literal that opens at or after `from` on the
 * raw line (skipping whitespace), or null when the next token is not a
 * literal. Handles `"…"` with backslash escapes and Go's backtick raw
 * strings; a literal that does not close on this line yields what the line
 * holds. Used to read SQL text the masked line hides.
 */
function stringLiteralAt(raw, from) {
  let i = from;
  while (i < raw.length && /\s/.test(raw[i])) i += 1;
  const q = raw[i];
  if (q !== '"' && q !== '`') return null;
  let j = i + 1;
  let out = '';
  while (j < raw.length && raw[j] !== q) {
    if (q === '"' && raw[j] === '\\' && j + 1 < raw.length) { out += raw[j + 1]; j += 2; continue; }
    out += raw[j];
    j += 1;
  }
  return out;
}

/**
 * Rust lifetimes and loop labels (`'a`, `'static`, `'outer:`) are not
 * character literals, but the C-like stripper reads their apostrophe as an
 * opening quote and blanks real code to the end of the line —
 * `fn f<'a>(x: &'a str) -> &'a str { x.unwrap() }` lost its `unwrap`.
 * Replacing that one apostrophe with a space (offsets unchanged) before
 * masking keeps the rest of the line as code. A char literal (`'a'`,
 * `'\n'`) has its closing quote right after and is left alone.
 */
function neutraliseRustLifetimes(src) {
  return src.replace(/'(?=[A-Za-z_][A-Za-z0-9_]*(?!['A-Za-z0-9_]))/g, ' ');
}

/**
 * Index of the nearest line above `index` whose indentation is smaller than
 * `indent` and whose masked text is not blank — the header of the block that
 * line sits in, for indentation-structured code (gofmt'd Go, Python).
 * Returns -1 at the top of the file.
 */
function enclosingHeader(maskedLines, index, indent) {
  for (let k = index - 1; k >= 0; k -= 1) {
    const m = maskedLines[k];
    if (!m.trim()) continue;
    if (indentOf(m) < indent) return k;
  }
  return -1;
}

const SQL_IDENT_BEFORE_RE = /\b(?:FROM|INTO|UPDATE|JOIN|USING|TABLE|SEQUENCE|REFERENCES)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:[A-Za-z_]\w*\.)?(?:[A-Za-z_]\w*_)?$/i;
const SQL_SEQ_BEFORE_RE = /\b(?:setval|nextval|currval)\s*\(\s*'$/i;

/** True when a format verb/hole at `[at, at+len)` stands as a SQL identifier (table/column/sequence), not a value. */
function verbIsSqlIdentifier(view, inString, at, len, arg = '') {
  const before = view.slice(0, at);
  const after = view.slice(at + len);
  if (inString[at]) return SQL_SEQ_BEFORE_RE.test(before) && after.startsWith("'");
  if (SQL_IDENT_BEFORE_RE.test(before) || /^\.[A-Za-z_]/.test(after)) return true;
  if (/\bUSING\s+(?:%\S+|\{[^}]*\}|[A-Za-z_]\w*)(?:\s+[A-Za-z_]\w*)?\s*,\s*$/i.test(before)) return true;
  if (/\b(?:WHERE|AND|OR|SET)\s+$/.test(before) && /^\s*=\s*(?:\?|\$\d)/.test(after)) return true;
  if (/\bSELECT\s+$/.test(before) && /^(?:\s*,\s*[^;]*?)?\s+FROM\b/i.test(after) && /^[A-Z][A-Z0-9_]+$/.test(arg)) return true;
  return /[`"]$/.test(before) && /^[`"]/.test(after);
}

/**
 * SQL with `'…'` literal contents, `--` / `/* *\/` comments blanked (same
 * length). Matches of `verbRe` inside single-quoted literals stay visible so
 * they are judged as values. Shared by Go `sql-sprintf` and Rust `sql-format`.
 */
function sqlView(text, verbRe) {
  const view = text.split('');
  const inString = new Array(text.length).fill(false);
  const verbAt = new Array(text.length).fill(false);
  for (const v of text.matchAll(verbRe)) for (let k = v.index; k < v.index + v[0].length; k += 1) verbAt[k] = true;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '-' && text[i + 1] === '-') { while (i < text.length && text[i] !== '\n') { view[i] = ' '; i += 1; } continue; }
    if (ch === '/' && text[i + 1] === '*') {
      const stop = text.indexOf('*/', i + 2) < 0 ? text.length : text.indexOf('*/', i + 2) + 2;
      for (; i < stop; i += 1) view[i] = ' ';
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      while (j < text.length && !(text[j] === "'" && text[j + 1] !== "'")) j += text[j] === "'" ? 2 : 1;
      for (let k = i + 1; k < Math.min(j, text.length); k += 1) { inString[k] = true; if (!verbAt[k]) view[k] = ' '; }
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return { view: view.join(''), inString };
}

/** Top-level comma-split of a call's argument list, respecting strings and bracket nesting. */
function splitCallArgs(src, quotes = '"`\'') {
  const out = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quotes.includes(ch)) {
      let j = i + 1;
      while (j < src.length && src[j] !== ch) j += ch !== '`' && src[j] === '\\' ? 2 : 1;
      cur += src.slice(i, j + 1); i = j; continue;
    }
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) { if (depth === 0) break; depth -= 1; }
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

module.exports = { SQL_SHAPE_RE, indentOf, isCodeAt, codeMatches, stringLiteralAt, neutraliseRustLifetimes, enclosingHeader, sqlView, splitCallArgs, verbIsSqlIdentifier };
