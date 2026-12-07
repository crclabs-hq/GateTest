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
// The callee NAME followed by `(`. The receiver chain (`a.b.`) in front of it is found by
// `chainStart` scanning BACKWARDS from the name: a leading `(?:[\w$]+\s*\.\s*)*` in the regex
// retried the whole chain from every segment start, quadratic on `a.b.c.d.` with no call at the end.
const SANITISER_NAME_RE = new RegExp(`(?<![\\w$])(?:${SANITISER_CALLS.join('|')})\\s*\\(`, 'g');
const FORMAT_CALL_RE = /(?<![\w$.])(?:pgFormat|pgformat|format)\s*\(/g;
const SQL_BUILDER_CALL_RE = /(?<![\w$])sql\s*\.\s*(?:identifier|literal)\s*\(/g;
// `x.replace(/"/g, '""')` / `x.replaceAll('"', '""')`
const QUOTE_DOUBLING_RE = /^[\w$.]+(?:\s*\([^()]*\))?\s*\.\s*replace(?:All)?\s*\(\s*(?:\/"\/g|'"'|"\\"")\s*,\s*(?:'""'|"\\"\\""|`""`)\s*\)$/;

/**
 * For every `(` of `masked`, the index just past its matching `)`, or 0 when unmatched (Int32Array,
 * one stack pass; a valid end is always >= 1 so zero-initialisation avoids an O(n) fill(-1) pass).
 * The same answer `closeOf` used to count out per call, in O(n) for all calls together.
 */
function closeTable(masked) {
  const len = masked.length;
  const table = new Int32Array(len);
  const stack = [];
  for (let k = 0; k < len; k += 1) {
    const c = masked.charCodeAt(k);
    if (c === 40) stack.push(k);
    else if (c === 41 && stack.length) table[stack.pop()] = k + 1;
  }
  return table;
}

function isSpaceCode(c) {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11
    || (c > 127 && /\s/.test(String.fromCharCode(c)));
}

function isIdentCode(c) {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36;
}

/** Start of the receiver chain (`a.b.` of `a.b.escapeId(`) that ends right before `nameAt`; `nameAt` when none. */
function chainStart(masked, nameAt) {
  let start = nameAt;
  for (;;) {
    let k = start - 1;
    while (k >= 0 && isSpaceCode(masked.charCodeAt(k))) k -= 1;
    if (k < 0 || masked.charCodeAt(k) !== 46) return start;
    k -= 1;
    while (k >= 0 && isSpaceCode(masked.charCodeAt(k))) k -= 1;
    const identEnd = k;
    while (k >= 0 && isIdentCode(masked.charCodeAt(k))) k -= 1;
    if (k === identEnd) return start;
    start = k + 1;
  }
}

const LITERAL_NAME_RE = /(?:escapeLiteral|quoteLiteral|pgEscapeLiteral|literal)$/;

/** 'ident' | 'literal' | 'mixed' for a format() call's arguments, or null when it is not a quoting format. */
function formatKind(rawArgs) {
  const first = splitTopLevel(rawArgs, ',')[0] || '';
  const lit = /^\s*(['"`])((?:[^\\]|\\.)*?)\1\s*$/.exec(first);
  if (!lit || /%(?:\d+\$)?s/.test(lit[2])) return null;
  const i = /%I/.test(lit[2]);
  const l = /%L/.test(lit[2]);
  if (i && l) return 'mixed';
  return i ? 'ident' : (l ? 'literal' : null);
}

// SQL-quote state codes for `SqlStateScanner`: 0 none, 1 single, 2 double, 3 line comment, 4 block comment.
const STATE_NAMES = ['none', 'single', 'double', 'comment', 'comment'];

/** Index of the `}` closing the hole whose `{` is at `open` (line.length when it never closes). */
function holeEnd(line, open) {
  let depth = 0;
  let e = open;
  const len = line.length;
  for (; e < len; e += 1) {
    const c = line.charCodeAt(e);
    if (c === 123) depth += 1;
    else if (c === 125 && --depth === 0) break;
  }
  return e;
}

/**
 * Reads the string/template pieces of one JS line from `from`, template holes elided, and answers
 * "where does SQL text stand at `idx`" for ascending `idx`: each char of the line is fed to the
 * quote/comment state machine once. An `idx` before what was already read starts over.
 * Comments are recognised by looking back one charCode (`p`), so a pair split across two appended
 * pieces is still seen; states live directly on the scanner so reset/re-init allocates nothing.
 */
class SqlStateScanner {
  constructor() { this.line = null; this.from = 0; this.st = 0; this.p = 0; this.i = 0; this.delim = 0; this.k = 0; }

  init(line, from) { this.line = line; this.from = from; this.reset(); }

  reset() { this.st = 0; this.p = 0; this.i = this.from; this.delim = 0; this.k = 0; }

  feed(c) {
    const { st } = this;
    if (st === 3) { if (c === 10) { this.st = 0; this.p = 0; } return; }
    if (st === 4) {
      if (this.p === 42 && c === 47) { this.st = 0; this.p = 0; } else this.p = c;
      return;
    }
    if (st === 0) {
      if (c === 45 && this.p === 45) { this.st = 3; this.p = 0; return; }
      if (c === 42 && this.p === 47) { this.st = 4; this.p = 0; return; }
    }
    if (c === 39 && st !== 2) this.st = st === 1 ? 0 : 1;
    else if (c === 34 && st !== 1) this.st = st === 2 ? 0 : 2;
    this.p = c;
  }

  stateAt(idx) {
    if (idx < (this.delim ? this.k : this.i)) this.reset();
    const { line } = this;
    const end = idx < line.length ? idx : line.length;
    for (;;) {
      if (!this.delim) {
        let { i } = this;
        while (i < end) {
          const c = line.charCodeAt(i);
          if (c === 39 || c === 34 || c === 96) break;
          i += 1;
        }
        this.i = i;
        if (i >= end) return STATE_NAMES[this.st];
        this.delim = line.charCodeAt(i);
        this.k = i + 1;
      }
      if (!this.readSegment(idx, end)) return STATE_NAMES[this.st];
      this.i = this.k + 1;
      this.delim = 0;
    }
  }

  /** Feed the open segment up to `idx`. false: `idx` reached (or inside a hole); true: the segment ended (closed or line end). */
  readSegment(idx, end) {
    const { line, delim } = this;
    let { k } = this;
    for (; k < end; k += 1) {
      const c = line.charCodeAt(k);
      if (c === 92) { k += 1; this.feed(88); continue; }
      if (c === delim) { this.k = k; return true; }
      if (delim === 96 && c === 36 && line.charCodeAt(k + 1) === 123) {
        const e = holeEnd(line, k + 1);
        if (idx <= e) { this.k = k; return false; }
        this.feed(88);
        k = e;
        continue;
      }
      this.feed(c);
    }
    this.k = k;
    return k < idx;
  }
}

// One-entry memo: callers walk the holes of ONE text in ascending order (`holeIsSanitised` per `${}`),
// and each call used to rescan the line from `from`: quadratic. Same line and `from` resume the scan.
const lastScanner = new SqlStateScanner();

/**
 * Where SQL text stands at `idx` of a JS line: 'single' (inside '...'), 'double'
 * (inside "...") or 'none'. Reads the string/template pieces of the line from
 * `from` up to `idx`, template holes elided, and tracks SQL quotes in their
 * text: a quote inside the other kind does not toggle (`'"'` is single).
 */
function sqlStateBefore(line, idx, from = 0) {
  if (lastScanner.line !== line || lastScanner.from !== from) lastScanner.init(line, from);
  return lastScanner.stateAt(idx);
}

/**
 * May a value escaped as `kind` sit where SQL text stands in `state`?
 * An identifier escaper is clear unquoted or inside double quotes; a literal
 * escaper adds its own quotes, so it is clear only unquoted; 'doubling' (a
 * quote-doubled name) only inside double quotes.
 */
function slotAllows(kind, state) {
  if (kind === 'ident') return state === 'none' || state === 'double';
  if (kind === 'literal' || kind === 'mixed') return state === 'none';
  if (kind === 'doubling') return state === 'double';
  return false;
}

// A span needs one of three callee names, and a name is code: its characters
// survive the mask unchanged, so they are in the raw text too. Every name in
// SANITISER_CALLS contains "scape" or "quote"; the format family contains
// "ormat"; `sql.identifier/literal` contains "sql". A line with none of them
// has no span, and most lines have none (the mask and the paren table below
// cost a whole pass over each one).
const SPAN_CANDIDATE_RE = /scape|quote|ormat|sql/;

/**
 * Spans `[start, end)` of every sanitising call in `text`, outermost first,
 * each with its `quoting` kind ('ident' | 'literal' | 'mixed').
 */
function sanitisedSpans(text) {
  const raw = String(text);
  if (!SPAN_CANDIDATE_RE.test(raw)) return [];
  const masked = stripStringsAndComments(raw);
  const spans = [];
  let closes = null;
  const scan = (re, kindOf, withChain = false) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(masked)) !== null) {
      if (!closes) closes = closeTable(masked);
      const open = m.index + m[0].length - 1;
      const end = closes[open];
      if (!end) continue;
      const start = withChain ? chainStart(masked, m.index) : m.index;
      const quoting = kindOf(m[0], raw.slice(open + 1, end - 1));
      if (quoting) spans.push({ start, end, kind: 'call', quoting });
    }
  };
  const byName = (head) => (LITERAL_NAME_RE.test(head.replace(/\s*\($/, '').trim()) ? 'literal' : 'ident');
  scan(SANITISER_NAME_RE, byName, true);
  scan(SQL_BUILDER_CALL_RE, byName);
  scan(FORMAT_CALL_RE, (_h, args) => formatKind(args));
  return spans.sort((a, b) => a.start - b.start || b.end - a.end);
}

/** The quoting kind of `expr` when it is, in full, ONE sanitising call; else null. */
function sanitisedKind(expr) {
  const e = String(expr).trim();
  if (!e) return null;
  const sp = sanitisedSpans(e).find((x) => x.start === 0 && x.end === e.length);
  return sp ? sp.quoting : null;
}

/** True when `expr` is, in full, ONE sanitising call (`escapeIdentifier(a)`). */
function isSanitisedExpr(expr) {
  return sanitisedKind(expr) !== null;
}

/**
 * Is the `${expr}` hole at `[holeStart, holeEnd)` of `text` sanitised FOR THE
 * SLOT IT SITS IN? `from` is where the SQL literal starts in `text`. Either the
 * whole expression is a sanitising call whose kind the slot allows, or it is a
 * quote-doubling replace directly between two double quotes that are the
 * slot's own (`"${name.replace(/"/g, '""')}"`, never `'"${...}"'`).
 */
function holeIsSanitised(text, holeStart, holeEnd, expr, from = 0) {
  const state = sqlStateBefore(text, holeStart, from);
  const kind = sanitisedKind(expr);
  if (kind) return slotAllows(kind, state);
  if (text[holeStart - 1] !== '"' || text[holeEnd] !== '"') return false;
  return QUOTE_DOUBLING_RE.test(String(expr).trim()) && slotAllows('doubling', state);
}

/**
 * Spans of every sanitised `${...}` hole and every sanitising call in `text`
 * whose slot allows it: what a taint reader blanks before asking "does a
 * tainted name reach the SQL text?". A tainted name OUTSIDE these still does.
 */
function sanitisedRegions(text) {
  const raw = String(text);
  const regions = [];
  for (const sp of sanitisedSpans(raw)) {
    if (slotAllows(sp.quoting, sqlStateBefore(raw, sp.start))) regions.push({ start: sp.start, end: sp.end });
  }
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
 * `text` with every sanitising call blanked, whatever slot it sits in: for a
 * reader that judged the slots already and must not let a generic
 * `escape...(` pattern vouch for the call's neighbours.
 */
function blankSanitiserCalls(text) {
  let out = String(text);
  for (const { start, end } of sanitisedSpans(out)) out = out.slice(0, start) + ' '.repeat(end - start) + out.slice(end);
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

module.exports = { SANITISER_CALLS, sanitisedSpans, sanitisedKind, isSanitisedExpr, holeIsSanitised, sanitisedRegions, blankSanitised, blankSanitiserCalls, taintReachesSqlText, sqlStateBefore, slotAllows };
