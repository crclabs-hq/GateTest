'use strict';
/**
 * Go line rules. Matched on the masked line (strings and comments blanked by
 * src/core/source-strip.js); `detect` rules read SQL text from the raw line.
 * Every rule here has a planted bug and a quiet idiom beside it under
 * reliability-corpus/language-recall/go/, measured by
 * scripts/language-recall.js. gofmt indents blocks with one tab per level,
 * which is what lets the block-shape rules below (defer-in-loop, the panic
 * scope) climb to their enclosing header by indentation.
 */

const { SQL_SHAPE_RE, indentOf, codeMatches, stringLiteralAt, enclosingHeader } = require('./shared');
const { goSqlConcatFlow } = require('../multiline-sql-flow');
const { nilMapWrite } = require('../go-nil-map-flow');

/** Name of the top-level function a line sits in (gofmt puts `func` at column 0). */
function enclosingGoFunc(maskedLines, index) {
  for (let k = index; k >= 0; k -= 1) {
    const m = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/.exec(maskedLines[k]);
    if (m) return m[1];
  }
  return null;
}

const TLS_SKIP_VERIFY_RE = /\bInsecureSkipVerify\s*(?::|=)\s*true\b/;
const CUSTOM_TLS_VERIFIER_RE = /\b(?:VerifyConnection|VerifyPeerCertificate)\s*(?::|=(?!=))(?!\s*nil\b)/;

/**
 * Go's `crypto/tls` requires `InsecureSkipVerify: true` when implementing
 * custom certificate pinning / DANE / TOFU via `VerifyConnection` or
 * `VerifyPeerCertificate`. Exempt only when a non-nil verifier callback is
 * assigned in the same enclosing Go function (read on `ctx.maskedLines` so
 * comments and strings never trigger the exemption).
 */
function tlsInsecureSkipVerify(ctx) {
  if (!TLS_SKIP_VERIFY_RE.test(ctx.masked)) return false;
  const lines = ctx.maskedLines || [ctx.masked];
  const idx = ctx.index || 0;
  let lo = Math.max(0, idx - 25);
  for (let k = idx; k >= lo; k -= 1) {
    if (/^func\s/.test(lines[k])) { lo = k; break; }
  }
  let hi = Math.min(lines.length - 1, idx + 25);
  for (let k = idx + 1; k <= hi; k += 1) {
    if (/^func\s/.test(lines[k])) { hi = k - 1; break; }
  }
  for (let k = lo; k <= hi; k += 1) {
    if (CUSTOM_TLS_VERIFIER_RE.test(lines[k])) return false;
  }
  return true;
}

/**
 * True when the block containing `defer` unconditionally returns at the same
 * indentation level before looping (e.g., `case <-ctx.Done(): defer cancel(); return ...`
 * or a retry loop's success exit). Conditional `if err != nil { return err }`
 * sits at deeper indentation and does NOT prevent loop accumulation.
 */
function blockUnconditionallyReturns(maskedLines, index, deferIndent) {
  for (let k = index + 1; k < maskedLines.length; k += 1) {
    const raw = maskedLines[k];
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const ind = indentOf(raw);
    if (ind < deferIndent) return false;
    if (ind > deferIndent) continue;
    if (/^return\b/.test(trimmed)) return true;
    if (/^(?:continue|goto)\b/.test(trimmed) || trimmed.startsWith('}') || /^(?:case\b|default\s*:)/.test(trimmed)) return false;
  }
  return false;
}

/**
 * Is this `defer` inside a loop body of the same function? Climbs block
 * headers by indentation: a `for` header first means every iteration
 * stacks another deferred call until the function returns (staticcheck
 * SA9001); a `func` header first — the function itself, or the closure the
 * standard fix wraps the body in — means the defer runs per call.
 */
function deferInLoop(ctx) {
  if (!/^\s*defer\s/.test(ctx.masked)) return false;
  const deferIndent = indentOf(ctx.masked);
  if (blockUnconditionallyReturns(ctx.maskedLines, ctx.index, deferIndent)) return false;
  let indent = deferIndent;
  let k = enclosingHeader(ctx.maskedLines, ctx.index, indent);
  while (k >= 0) {
    const header = ctx.maskedLines[k];
    if (/\bfunc\b/.test(header)) return false;
    if (/^\s*for\b/.test(header)) return true;
    indent = indentOf(header);
    k = enclosingHeader(ctx.maskedLines, k, indent);
  }
  return false;
}

// A `%s`/`%v`/`%q` verb. %d / %f cannot carry a quote; these can.
const SQL_VERB_RE = /%[-+# 0-9.]*[sqv]/g;
// Where a verb stands as a NAME, not a value: after a clause keyword that takes
// a table or sequence (`FROM %s`, `INSERT INTO %s`, `UPDATE %s`), inside a
// quoted identifier (`` `%s` ``, `"%s"`), as a qualifier (`%s.max_index`), or as
// the sequence argument of setval/nextval/currval. Read on a view of the SQL
// with string literals and comments blanked, so a keyword inside `'copied from
// %s'` is not a clause and a `?` inside a comment is not a bound value.
const IDENT_BEFORE_RE = /\b(?:FROM|INTO|UPDATE|JOIN|TABLE|SEQUENCE|REFERENCES)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?$/i;
const SEQ_BEFORE_RE = /\b(?:setval|nextval|currval)\s*\(\s*'$/i;
// Where an interpolated name may come from. A name read from the request is
// the injection (CWE-89), whatever the position; only a constant, the code's
// own identifier or an allow-list lookup is a mere name.
const TAINT_RE = /\b(?:r|req|request|httpReq)\s*\.|\b(?:URL|FormValue|PostFormValue|PostForm|Form|Header|Cookie|Cookies|Body|PathValue|QueryParam|QueryParams|Param|Params|Query|GetQuery|DefaultQuery|URLParam|Vars|Args|Input)\b/;

/** SQL with `'…'` literal contents, `--` / `/* *\/` comments blanked (same length). Returns the view and, per index, whether it sits inside a single-quoted literal. */
function sqlView(text) {
  const view = text.split('');
  const inString = new Array(text.length).fill(false);
  const verbAt = new Array(text.length).fill(false); // a verb inside a literal stays visible, to be judged as a value
  for (const v of text.matchAll(SQL_VERB_RE)) for (let k = v.index; k < v.index + v[0].length; k += 1) verbAt[k] = true;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '-' && text[i + 1] === '-') { while (i < text.length && text[i] !== '\n') { view[i] = ' '; i += 1; } continue; }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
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

function verbIsIdentifier(view, inString, at, len) {
  const before = view.slice(0, at);
  const after = view.slice(at + len);
  if (inString[at]) return SEQ_BEFORE_RE.test(before) && after.startsWith("'");
  if (IDENT_BEFORE_RE.test(before) || /^\.[A-Za-z_]/.test(after)) return true;
  return /[`"]$/.test(before) && /^[`"]/.test(after);
}

/** Top-level comma-split of an argument list, respecting strings and nesting. */
function splitArgs(src) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '"' || ch === '`' || ch === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== ch) j += ch !== '`' && src[j] === '\\' ? 2 : 1;
      cur += src.slice(i, j + 1);
      i = j;
      continue;
    }
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) { if (depth === 0) break; depth -= 1; }
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const ASSIGN_RE = /^\s*(?:var\s+)?([A-Za-z_][\w]*(?:\s*,\s*[A-Za-z_][\w]*)*)(?:\[[^\]]*\]|\.[\w]+)*\s*(?::=|=)(?!=)\s*(.+)$/;
const DECODE_INTO_RE = /&\s*([A-Za-z_]\w*)/g;

/**
 * Names in the function around `ctx.index` that carry request data, to a
 * fixpoint: a name assigned from a request marker, from an expression using a
 * tainted name (any number of hops, through calls, concatenation, indexing and
 * map/slice stores), or filled by a decode/bind of the request (`&req`).
 */
function taintedNames(ctx) {
  let from = ctx.index;
  while (from > 0 && ctx.index - from < 400 && !/^func\b/.test(ctx.maskedLines[from])) from -= 1;
  const stmts = [];
  for (let k = from; k <= ctx.index; k += 1) {
    const line = ctx.rawLines[k];
    const m = ASSIGN_RE.exec(line);
    if (m) stmts.push({ lhs: m[1].split(',').map((x) => x.trim()), rhs: m[2] });
    if (TAINT_RE.test(line)) for (const d of line.matchAll(DECODE_INTO_RE)) stmts.push({ lhs: [d[1]], rhs: line });
  }
  const tainted = new Set();
  const uses = (text) => TAINT_RE.test(text) || (text.match(/[A-Za-z_]\w*/g) || []).some((t) => tainted.has(t));
  for (let pass = 0; pass < 12; pass += 1) {
    let grew = false;
    for (const { lhs, rhs } of stmts) {
      if (!uses(rhs)) continue;
      for (const n of lhs) if (!tainted.has(n)) { tainted.add(n); grew = true; }
    }
    if (!grew) break;
  }
  return { tainted, uses };
}

/** Is this Sprintf argument a name from the request, directly or through any chain of local assignments? */
function argIsTainted(ctx, arg) {
  if (TAINT_RE.test(arg)) return true;
  if (!ctx.taintCache || ctx.taintCache.index !== ctx.index || ctx.taintCache.lines !== ctx.rawLines) ctx.taintCache = { index: ctx.index, lines: ctx.rawLines, value: taintedNames(ctx) };
  return ctx.taintCache.value.uses(arg);
}

/**
 * The SQL text of a Sprintf call (its first literal plus the literals of the
 * lines it continues onto with `"..." +`) and its arguments after the format.
 */
function sprintfParts(ctx, end) {
  const first = stringLiteralAt(ctx.raw, end);
  if (first === null) return null;
  let text = first;
  let line = ctx.raw;
  for (let k = ctx.index + 1; k < ctx.rawLines.length && k < ctx.index + 8 && /"\s*\+\s*$/.test(line); k += 1) {
    line = ctx.rawLines[k];
    const more = stringLiteralAt(line, 0);
    if (more === null) break;
    text += more;
  }
  const tail = ctx.raw.slice(end) + '\n' + ctx.rawLines.slice(ctx.index + 1, ctx.index + 9).join('\n');
  const args = splitArgs(tail);
  return { text, args: args.slice(1) };
}

/**
 * Classify one `fmt.Sprintf("<SQL>", ...)`: 'value' when any verb stands where
 * a value goes, or its argument can come from a request, or the query binds
 * nothing; 'identifier' when every verb names a table or sequence from the
 * code's own data AND the values are bound with `?` / `$n`.
 */
function sprintfSqlKind(ctx) {
  let kind = null;
  for (const { end } of codeMatches(ctx, /\bfmt\.Sprintf\s*\(/g)) {
    const first = stringLiteralAt(ctx.raw, end);
    if (first === null || !SQL_SHAPE_RE.test(first) || !/%[-+# 0-9.]*[sqv]/.test(first)) continue;
    const parts = sprintfParts(ctx, end);
    const text = parts.text.replace(/%%/g, '__');
    const { view, inString } = sqlView(text);
    const verbs = [...view.matchAll(SQL_VERB_RE)];
    const named = verbs.length > 0 && !/%\[/.test(text) && verbs.length <= parts.args.length
      && verbs.every((v, n) => verbIsIdentifier(view, inString, v.index, v[0].length) && !argIsTainted(ctx, parts.args[n]));
    if (!named || !/\?|\$\d/.test(view)) return 'value';
    kind = 'identifier';
  }
  return kind;
}

/** `fmt.Sprintf("SELECT … %s", x)` — SQL text built with a string verb in a VALUE position, or from the request. */
const sqlSprintf = (ctx) => sprintfSqlKind(ctx) === 'value';
/** The same call where every verb is a table / sequence name of the code's own and the values are bound: not injection of a value, still a name that must be trusted. */
const sqlSprintfIdentifier = (ctx) => sprintfSqlKind(ctx) === 'identifier';

const GO_SPEC = {
  name: 'go',
  displayName: 'Go',
  extensions: ['.go'],
  mask: true,
  patterns: [
    // `_` as the LAST assigned name with a CALL on the right — the canonical
    // `f, _ := os.Open(path)`. `for i, _ := range xs` discards a value, not
    // an error. A type assertion's comma-ok (`s, _ := v.(string)`) discards
    // a bool: the zero value on failure is the point of that form, and no
    // error exists to drop (2026-10-15, language-recall go/ignored-error).
    { name: 'ignored-error', pattern: /,\s*_\s*:?=\s*(?![^\n]*\brange\b)[^\n]*\(/, severity: 'warning',
      message: 'Error return discarded with `_` — the failure is invisible',
      suggestion: 'Check the error return, even if only to log it.',
      quietIf: (ctx) => (/,\s*_\s*:?=\s*[^=\n]*\.\(\s*[\w.*[\]]+\s*\)\s*(?:;.*)?$/.test(ctx.masked)
        ? 'comma-ok of a type assertion discards a bool, not an error' : null) },
    { name: 'fmt-println-lib', pattern: /^\s*fmt\.Println\s*\(/, severity: 'info',
      message: 'fmt.Println in source — consider structured logging',
      suggestion: 'Use log package or a structured logger for anything beyond main().' },
    // Masked line, so `log.Printf("recovered from panic(%v)", r)` is no
    // longer a panic. Effective Go keeps panic for initialisation failures —
    // its own example panics inside `func init()` — and the standard
    // library's `Must*` helpers (template.Must, regexp.MustCompile) panic by
    // contract; both are the documented idiom, not a library crashing its
    // caller.
    { name: 'panic-in-lib', pattern: /\bpanic\s*\(/, severity: 'warning',
      message: 'panic() call — library code should return errors, not panic',
      suggestion: 'Return an error value. Reserve panic for truly unrecoverable conditions.',
      quietIf: (ctx) => {
        const fn = enclosingGoFunc(ctx.maskedLines, ctx.index);
        if (fn === 'init') return 'panic during package initialisation (Effective Go)';
        if (fn && /^Must(?:[A-Z_]\w*)?$/.test(fn)) return 'Must* helper panics by contract';
        return null;
      } },
    { name: 'goroutine-wait-missing', pattern: /^\s*go\s+func\s*\(/, severity: 'info',
      message: 'Goroutine launched — verify its lifetime is bounded (context, WaitGroup, or channel)',
      suggestion: 'Ensure the goroutine cannot outlive its caller uncontrollably.' },
    { name: 'sql-sprintf', detect: sqlSprintf, severity: 'error',
      message: 'SQL built with fmt.Sprintf and a string verb — SQL injection risk (CWE-89)',
      suggestion: 'Pass values as query arguments: db.Query("… WHERE name = $1", name).' },
    { name: 'sql-sprintf-identifier', detect: sqlSprintfIdentifier, severity: 'warning',
      message: 'SQL built with fmt.Sprintf: a table or sequence NAME is interpolated, values are bound — safe only while the name is a constant of yours',
      suggestion: 'Keep the name from a fixed allow-list or constant; never from a request.' },
    { name: 'sql-concat', detect: goSqlConcatFlow, severity: 'error',
      message: 'SQL built by string concatenation — SQL injection risk (CWE-89)',
      suggestion: 'Pass values as query arguments: db.Query("… WHERE id = $1", id).' },
    { name: 'tls-insecure-skip-verify', detect: tlsInsecureSkipVerify, severity: 'error',
      message: 'TLS certificate verification disabled (InsecureSkipVerify: true) — CWE-295',
      suggestion: 'Remove it, or pin the expected certificate with RootCAs / VerifyPeerCertificate.' },
    { name: 'http-no-timeout', pattern: /\bhttp\.ListenAndServe(?:TLS)?\s*\(/, severity: 'warning',
      message: 'http.ListenAndServe has no read/write timeouts — slow clients hold connections open',
      suggestion: 'Use &http.Server{ReadHeaderTimeout: …, ReadTimeout: …} and call its ListenAndServe.' },
    { name: 'defer-in-loop', detect: deferInLoop, severity: 'warning',
      message: 'defer inside a loop — every iteration holds its resource until the function returns',
      suggestion: 'Move the loop body into a function (or close the resource explicitly each iteration).' },
    { name: 'nil-map-write', detect: nilMapWrite, severity: 'error',
      message: 'Write to an unallocated/nil Go map — panics at runtime (CWE-476)',
      suggestion: 'Allocate the map with make(map[K]V) in a constructor or guard with `if m == nil { m = make(...) }` before writing.' },
  ],
};

module.exports = { GO_SPEC, enclosingGoFunc, deferInLoop };
