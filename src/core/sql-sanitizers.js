'use strict';
/**
 * ONE table of "this expression is safe to put in a SQL string" (Doctrine 4).
 *
 * Two modules judge SQL sinks: security.js (a splice into a SQL literal) and
 * cross-file-taint.js (a request value reaching `.query(`). Each had its own
 * partial idea of a sanitiser, and a parameterised query or an `escapeIdentifier`
 * call was still a finding in both (Tallrig 559720d71, ccantynz/gatetest#17805):
 *
 *   `CREATE EXTENSION IF NOT EXISTS ${client.escapeIdentifier(ext)}`
 *   pool.query(`select * from "${name.replace(/"/g, '""')}"`)
 *   db.query('SELECT * FROM t WHERE id = $1', [req.params.id])
 *
 * What is recognised, and nothing else:
 *   - an identifier/literal escaper CALL from SANITISER_CALLS (pg escapeIdentifier
 *     and escapeLiteral, mysql escapeId, quoteIdent, ...);
 *   - pg-format `format('...%I...%L...', x)`, only when the format string names
 *     no raw `%s` slot;
 *   - `sql.identifier(x)` / `sql.literal(x)` (drizzle, slonik);
 *   - a quote-doubling `x.replace(/"/g, '""')` that sits directly between two
 *     double quotes in the SQL text (`"${...}"`): inside a quoted identifier the
 *     doubled quote is the whole escape rule, whatever the identifier came from
 *     (information_schema, pg_catalog or a request);
 *   - values handed to a driver as BOUND arguments (`query(text, [values])`):
 *     see `boundValuesOnly`.
 * Tagged templates (sql`...`) and query builders are handled by their own
 * callers; they never reach a splice or a text argument.
 *
 * Every function takes the RAW text: a sanitiser name is code, but the quote
 * pattern lives inside a regex literal that the shared mask blanks. Offsets are
 * what callers share with the masked text, so results are `[start, end)` spans.
 */
const { stripStringsAndComments, splitTopLevel } = require('./source-strip');

const SANITISER_CALLS = [
  'escapeIdentifier', 'escapeLiteral', 'escapeId', 'quoteIdent', 'quoteIdentifier',
  'quoteLiteral', 'pgEscapeIdentifier', 'pgEscapeLiteral',
];
const SANITISER_CALL_RE = new RegExp(`(?<![\\w$])(?:[\\w$]+\\s*\\.\\s*)*(?:${SANITISER_CALLS.join('|')})\\s*\\(`, 'g');
const FORMAT_CALL_RE = /(?<![\w$.])(?:pgFormat|pgformat|format)\s*\(/g;
const SQL_BUILDER_CALL_RE = /(?<![\w$])sql\s*\.\s*(?:identifier|literal)\s*\(/g;
// `x.replace(/"/g, '""')` / `x.replaceAll('"', '""')`
const QUOTE_DOUBLING_RE = /^[\w$.]+(?:\s*\([^()]*\))?\s*\.\s*replace(?:All)?\s*\(\s*(?:\/"\/g|'"'|"\\"")\s*,\s*(?:'""'|"\\"\\""|`""`)\s*\)$/;

/** Index just past the `)` that closes the `(` at `open`, or -1. Counts on masked text. */
function closeOf(masked, open) {
  let depth = 0;
  for (let k = open; k < masked.length; k += 1) {
    if (masked[k] === '(') depth += 1;
    else if (masked[k] === ')' && --depth === 0) return k + 1;
  }
  return -1;
}

function formatIsQuoting(rawArgs) {
  const first = splitTopLevel(rawArgs, ',')[0] || '';
  const lit = /^\s*(['"`])((?:[^\\]|\\.)*?)\1\s*$/.exec(first);
  if (!lit) return false;
  return /%[IL]/.test(lit[2]) && !/%(?:\d+\$)?s/.test(lit[2]);
}

/**
 * Spans `[start, end)` of every sanitising call in `text`, outermost first.
 * @returns {Array<{start:number,end:number,kind:string}>}
 */
function sanitisedSpans(text) {
  const raw = String(text);
  const masked = stripStringsAndComments(raw);
  const spans = [];
  const scan = (re, kind, accept) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(masked)) !== null) {
      const open = m.index + m[0].length - 1;
      const end = closeOf(masked, open);
      if (end === -1) continue;
      if (accept && !accept(raw.slice(open + 1, end - 1))) continue;
      spans.push({ start: m.index, end, kind });
    }
  };
  scan(SANITISER_CALL_RE, 'escaper');
  scan(SQL_BUILDER_CALL_RE, 'builder');
  scan(FORMAT_CALL_RE, 'format', formatIsQuoting);
  return spans.sort((a, b) => a.start - b.start || b.end - a.end);
}

/** True when `expr` is, in full, ONE sanitising call (`escapeIdentifier(a)`). */
function isSanitisedExpr(expr) {
  const e = String(expr).trim();
  if (!e) return false;
  return sanitisedSpans(e).some((s) => s.start === 0 && s.end === e.length);
}

/**
 * Is the `${expr}` hole at `[holeStart, holeEnd)` of `text` sanitised? Either
 * the whole expression is a sanitising call, or it is a quote-doubling replace
 * sitting between two double quotes (`"${name.replace(/"/g, '""')}"`).
 */
function holeIsSanitised(text, holeStart, holeEnd, expr) {
  if (isSanitisedExpr(expr)) return true;
  return text[holeStart - 1] === '"' && text[holeEnd] === '"' && QUOTE_DOUBLING_RE.test(String(expr).trim());
}

/**
 * Spans of every sanitised `${…}` hole and every sanitising call in `text`:
 * what a taint reader blanks before asking "does a tainted name reach the SQL
 * text?". A tainted name OUTSIDE these spans still reaches it.
 */
function sanitisedRegions(text) {
  const raw = String(text);
  const regions = sanitisedSpans(raw).map(({ start, end }) => ({ start, end }));
  for (const m of raw.matchAll(/\$\{([^{}]*)\}/g)) {
    const end = m.index + m[0].length;
    if (holeIsSanitised(raw, m.index, end, m[1])) regions.push({ start: m.index, end });
  }
  return regions;
}

/** `text` with every sanitised region replaced by spaces (same length). */
function blankSanitised(text, rawText = text) {
  let out = String(text);
  for (const { start, end } of sanitisedRegions(rawText)) {
    out = out.slice(0, start) + ' '.repeat(end - start) + out.slice(end);
  }
  return out;
}

/**
 * A driver call `fn(text, values…)`: the first argument is the SQL text, every
 * later one is a BOUND value the driver never splices (a prepared statement's
 * arguments are ALL bound). Given the masked argument list (`inner`, between
 * the call's parentheses; `rawInner` shares its offsets) and a predicate
 * "does this piece mention a tainted name?", does taint reach the SQL text?
 * Sanitised regions of the text (`escapeIdentifier(x)`, a quote-doubled hole)
 * do not count as reaching it; a tainted name beside them still does.
 */
function taintReachesSqlText(inner, rawInner, mentionsTaint, preparedStatement = false) {
  if (preparedStatement) return false;
  const first = splitTopLevel(inner, ',')[0];
  const text = blankSanitised(first, rawInner.slice(0, first.length));
  return mentionsTaint(text);
}

module.exports = { SANITISER_CALLS, sanitisedSpans, isSanitisedExpr, holeIsSanitised, sanitisedRegions, blankSanitised, taintReachesSqlText };
