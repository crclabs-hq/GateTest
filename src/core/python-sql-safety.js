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
const { splitTopLevel } = require('./source-strip');

// Named, not "anything with quote in it" (Doctrine §5: tokens). The names the
// DB-API backends actually use for identifier quoting.
const ESCAPER_CALL_RE = /^(?:[A-Za-z_]\w*\s*\.\s*)*(?:quote_name|quote_ident|quote_identifier)\s*\(/;
// The quote must follow the `(` directly: `execute(f"…")` has a prefix, so it
// never matches here and is never cleared.
const SQL_CALL_RE =/(?:execute|query|cursor\.execute)\s*\(\s*(["'])/;
const IDENT_RE = /^[A-Za-z_]\w*$/;
const LOOKBACK = 60;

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

/** The nearest assignment to `ident` above line `at`, inside the same function. */
function assignedFromEscaper(lines, at, ident) {
  const assign = new RegExp(`^\\s*${ident}\\s*=(?!=)\\s*(.+?)\\s*$`);
  const here = indentOf(lines[at]);
  for (let l = at - 1; l >= Math.max(0, at - LOOKBACK); l -= 1) {
    const text = lines[l];
    if (/^\s*(?:async\s+)?(?:def|class)\s/.test(text) && indentOf(text) < here) return false;
    const m = assign.exec(text);
    if (m) return isEscaperCall(m[1]);
  }
  return false;
}

function operandIsSafe(lines, at, operand) {
  const o = operand.trim();
  if (!o) return false;
  if (isEscaperCall(o)) return true;
  if (/^\d+$/.test(o) || /^(["'])(?:(?!\1).)*\1$/.test(o)) return true;
  return IDENT_RE.test(o) && assignedFromEscaper(lines, at, o);
}

/**
 * @param {string[]} lines  the file's lines
 * @param {number} at       index of the line the sql-concat pattern matched
 * @returns {boolean} true only when the line provably builds no SQL from input
 */
function pythonSqlIsBoundOrQuoted(lines, at) {
  const line = lines[at];
  const call = SQL_CALL_RE.exec(line);
  if (!call) return false;
  const quote = call[1];
  const start = call.index + call[0].length - 1;
  if (line.startsWith(quote.repeat(3), start)) return false; // triple-quoted: not judged
  let end = -1;
  for (let k = start + 1; k < line.length; k += 1) {
    if (line[k] === '\\') { k += 1; continue; }
    if (line[k] === quote) { end = k; break; }
  }
  if (end === -1) return false; // literal runs past the line
  const rest = line.slice(end + 1);
  if (/^\s*,/.test(rest)) return true; // `%s` is a placeholder; the driver binds the values
  const op = /^\s*%\s*(.*)$/.exec(rest);
  if (!op) return false;
  const callOpen = line.indexOf('(', call.index);
  const callClose = closingParen(line, callOpen);
  if (callClose === -1) return false; // the call continues on another line
  let operand = line.slice(end + 1 + rest.indexOf('%') + 1, callClose).trim();
  if (operand.startsWith('(') && closingParen(operand, 0) === operand.length - 1) operand = operand.slice(1, -1);
  const parts = splitTopLevel(operand, ',').map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((p) => operandIsSafe(lines, at, p));
}

module.exports = { pythonSqlIsBoundOrQuoted };
