'use strict';
/**
 * When is a Python `cursor.execute("… %s …" % x)` line NOT SQL built from
 * input? Two provable shapes, and only two (django @b3f4d83, 2026-10-21):
 *
 *   1. The `%` is a DB-API placeholder, not an operator — the string literal
 *      is followed by `,` and a parameter list:
 *          cursor.execute("SELECT 1 FROM pg_extension WHERE extname = %s", ["postgis"])
 *      (django/contrib/gis/db/backends/postgis/base.py:116). The driver binds
 *      the value; nothing was concatenated.
 *   2. The `%` IS an operator, but every operand went through the backend's
 *      identifier quoter — `quote_name(...)` — directly or via the variable it
 *      was assigned to in the same function:
 *          table = connection.ops.quote_name(self._table)
 *          cursor.execute("DELETE FROM %s" % table)
 *      (django/core/cache/backends/db.py:136, :302). Identifiers cannot be
 *      bound as parameters; quoting them IS the sanctioned way.
 *
 * Everything else — `+`, `.format`, an f-string, a bare name nobody assigned
 * from the quoter, a literal that runs past the line — is not judged here and
 * the rule fires as before. The default answer is "not safe".
 */
const { splitTopLevel, stripPythonStringsAndComments } = require('./source-strip');

// Named, not "anything with quote in it" (Doctrine §5: tokens). The names the
// DB-API backends actually use for identifier quoting.
const ESCAPER_CALL_RE = /^(?:[A-Za-z_]\w*\s*\.\s*)*(?:quote_name|quote_ident|quote_identifier)\s*\(/;
// Every call to a query method ON THE LINE is judged, not the first (review
// of #6803: `execute("..%s" % table); execute("..%s" % request.args["t"])`
// was cleared by its first call). Located on the masked line, so a call named
// in a comment or a string is not a call.
const CALL_OPEN_RE = /(?:execute|query)\s*\(/g;
const IDENT_RE = /^[A-Za-z_]\w*$/;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Index of the paren closing the one opened at `open`, or -1. */
function closingParen(text, open) {
  let depth = 0;
  for (let k = open; k < text.length; k += 1) {
    if (text[k] === '(') depth += 1;
    else if (text[k] === ')' && --depth === 0) return k;
  }
  return -1;
}

/** True when `expr` is exactly one call to an identifier quoter. */
function isEscaperCall(expr) {
  const e = expr.trim();
  const m = ESCAPER_CALL_RE.exec(e);
  return Boolean(m) && closingParen(e, m[0].length - 1) === e.length - 1;
}

const indentOf = (line) => /^\s*/.exec(line)[0].length;

let maskedCache = { lines: null, masked: null };
/** The file's lines with strings and comments blanked (offset-preserving). */
function maskedLinesOf(lines) {
  if (maskedCache.lines !== lines) {
    maskedCache = { lines, masked: stripPythonStringsAndComments(lines.join('\n')).split('\n') };
  }
  return maskedCache.masked;
}

/** The enclosing def/class body of line `at` (whole file when there is none). */
function scopeOf(masked, at) {
  const here = indentOf(masked[at]);
  for (let i = at; i >= 0; i -= 1) {
    const d = /^(\s*)(?:async\s+)?(?:def|class)\s+\w+/.exec(masked[i]);
    if (!d || d[1].length >= here) continue;
    let end = masked.length - 1;
    for (let j = i + 1; j < masked.length; j += 1) {
      if (masked[j].trim() && indentOf(masked[j]) <= d[1].length) { end = j - 1; break; }
    }
    return { start: i, end, defLine: i };
  }
  return { start: 0, end: masked.length - 1, defLine: -1 };
}

/** Parameter names of the def that opens `scope`, and the line its header ends on. */
function paramsOf(masked, scope) {
  if (scope.defLine < 0 || !/\bdef\s/.test(masked[scope.defLine])) return { names: new Set(), headerEnd: scope.defLine };
  let headerEnd = scope.defLine;
  while (headerEnd < scope.end && !/:\s*$/.test(masked[headerEnd])) headerEnd += 1;
  const header = masked.slice(scope.defLine, headerEnd + 1).join(' ');
  const open = header.indexOf('(');
  const close = header.lastIndexOf(')');
  const names = new Set();
  if (open >= 0 && close > open) {
    for (const piece of header.slice(open + 1, close).split(',')) {
      const n = /^[A-Za-z_]\w*/.exec(piece.trim().replace(/^\*+/, ''));
      if (n) names.add(n[0]);
    }
  }
  return { names, headerEnd };
}

/** `line` with everything inside brackets blanked, to find top-level `=`. */
function flattenBrackets(line) {
  let depth = 0;
  let out = '';
  for (const ch of line) {
    if ('([{'.includes(ch)) { depth += 1; out += ' '; } else if (')]}'.includes(ch)) { depth = Math.max(0, depth - 1); out += ' '; } else out += depth > 0 ? ' ' : ch;
  }
  return out;
}

const ASSIGN_OP_RE = /(?<![=!<>:])(?:\/\/|\*\*|>>|<<|[-+*/%&|^@])?=(?!=)/g;

/**
 * Every line in the scope that BINDS `name`, by any form: assignment (plain,
 * augmented, annotated, tuple, chained), walrus, `for` target (statement or
 * comprehension), `with` / `except` / `import ... as`, `import`, `def` /
 * `class`, `global` / `nonlocal` / `del`, and a parameter of the enclosing def
 * (reported as the def line). A proof that the name only ever holds a quoted
 * identifier needs every form a second value could arrive through; an
 * over-report only withholds the exemption. (Same coverage as
 * `pyBindingSites` in fix/fp-language-rules' language-idioms.js — unify the
 * two once both are on main.)
 */
function bindingSites(masked, scope, name) {
  const id = escapeRe(name);
  const word = new RegExp(`(?<![.\\w])${id}(?!\\w)`);
  const sites = [];
  const { names, headerEnd } = paramsOf(masked, scope);
  if (names.has(name)) sites.push(scope.defLine);
  const first = scope.defLine >= 0 ? headerEnd + 1 : scope.start;
  for (let i = first; i <= scope.end; i += 1) {
    const text = masked[i];
    if (!word.test(text)) continue;
    let binds = new RegExp(`^\\s*(?:global|nonlocal|del)\\s+.*(?<![.\\w])${id}(?!\\w)`).test(text)
      || new RegExp(`(?<![.\\w])${id}\\s*:=`).test(text)
      || new RegExp(`\\bfor\\b[^:\\n]*?(?<![.\\w])${id}(?!\\w)[^:\\n]*?\\bin\\b`).test(text)
      || new RegExp(`\\bas\\s+[\\w\\s,()\\[\\]]*?(?<![.\\w])${id}(?!\\w)`).test(text)
      || new RegExp(`^\\s*(?:from\\s+\\S+\\s+)?import\\s+.*(?<![.\\w])${id}(?!\\w)`).test(text)
      || new RegExp(`^\\s*(?:async\\s+)?(?:def|class)\\s+${id}\\b`).test(text);
    if (!binds) {
      const flat = flattenBrackets(text);
      let from = 0;
      for (const op of flat.matchAll(ASSIGN_OP_RE)) {
        if (word.test(text.slice(from, op.index))) { binds = true; break; }
        from = op.index + op[0].length;
      }
    }
    if (binds) sites.push(i);
  }
  return sites;
}

/**
 * `ident` holds a quoted identifier at line `at` only when its ONE binding in
 * the enclosing function is `ident = <quote_name(...)>` on an earlier line.
 * `table += input`, `for table in request.args`, a second assignment, a
 * parameter, `with … as table` — any other binding and the name is not proven
 * (Doctrine §1: the default answer is "not safe").
 */
function assignedFromEscaper(lines, at, ident) {
  const masked = maskedLinesOf(lines);
  const sites = bindingSites(masked, scopeOf(masked, at), ident);
  if (sites.length !== 1 || sites[0] >= at) return false;
  const site = sites[0];
  const code = lines[site].replace(/\r$/, '').slice(0, masked[site].trimEnd().length);
  const m = new RegExp(`^\\s*${escapeRe(ident)}\\s*=(?!=)\\s*(.+?)\\s*$`).exec(code);
  return Boolean(m) && isEscaperCall(m[1]);
}

function operandIsSafe(lines, at, operand) {
  const o = operand.trim();
  if (!o) return false;
  if (isEscaperCall(o)) return true;
  if (/^\d+$/.test(o) || /^(["'])(?:(?!\1).)*\1$/.test(o)) return true;
  return IDENT_RE.test(o) && assignedFromEscaper(lines, at, o);
}

/** Is the one query call whose `(` is at `open` provably bound or quoted? */
function callIsSafe(lines, at, line, code, open) {
  const q = /^\s*(["'])/.exec(code.slice(open + 1));
  if (!q) return false; // an f-string, a name, a concatenation: not judged here
  const start = open + 1 + q[0].length - 1;
  if (code.startsWith(q[1].repeat(3), start)) return false; // triple-quoted: not judged
  const end = code.indexOf(q[1], start + 1); // interiors are blanked, so the next quote closes it
  if (end === -1) return false; // literal runs past the line
  const rest = code.slice(end + 1);
  if (/^\s*,/.test(rest)) return true; // `%s` is a placeholder; the driver binds the values
  if (!/^\s*%/.test(rest)) return false;
  const close = closingParen(code, open);
  if (close === -1) return false; // the call continues on another line
  let operand = line.slice(end + 1 + rest.indexOf('%') + 1, close).trim();
  if (operand.startsWith('(') && closingParen(operand, 0) === operand.length - 1) operand = operand.slice(1, -1);
  const parts = splitTopLevel(operand, ',').map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((p) => operandIsSafe(lines, at, p));
}

/**
 * @param {string[]} lines  the file's lines
 * @param {number} at       index of the line the sql-concat pattern matched
 * @returns {boolean} true only when EVERY query call on the line provably
 *   builds no SQL from input (and there is at least one)
 */
function pythonSqlIsBoundOrQuoted(lines, at) {
  const line = lines[at].replace(/\r$/, '');
  const code = maskedLinesOf(lines)[at].replace(/\r$/, '');
  const opens = [...code.matchAll(CALL_OPEN_RE)].map((m) => m.index + m[0].length - 1);
  return opens.length > 0 && opens.every((open) => callIsSafe(lines, at, line, code, open));
}

module.exports = { pythonSqlIsBoundOrQuoted };
