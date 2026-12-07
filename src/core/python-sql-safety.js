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
 * Two more, which need the whole repo (src/core/python-cross-def.js;
 * verdicts on main a4056b18, 2026-10-24):
 *   3. The operand is a parameter of a `_private` function and EVERY call
 *      to that function anywhere in the repo passes a string literal for it
 *      (django gis postgis/operations.py:341 `"SELECT %s()" % func`, every
 *      caller `self._get_postgis_func("postgis_lib_version")`).
 *   4. A `%(key)s` format over a dict bound once, in the same function, to a
 *      literal whose value for every key the format uses is a quote_name()
 *      call (or a call to a method every definition of which only returns
 *      one), where every other use of the dict is another `%` operand or a
 *      positional argument to a method no definition of which can change it
 *      (django db/backends/{base,mysql,postgresql}/creation.py `"DROP DATABASE %(dbname)s" %
 *      test_db_params`, after `self._execute_create_test_db(cursor,
 *      test_db_params, keepdb)`).
 *
 * Everything else — `+`, `.format`, an f-string, a bare name nobody assigned
 * from the quoter, a literal that runs past the line, a repo the proofs
 * cannot fully read — is not judged here and the rule fires as before. The
 * default answer is "not safe".
 */
const { splitTopLevel, stripPythonStringsAndComments } = require('./source-strip');
const { nameSites, paramIsAlwaysLiteral, methodNeverMutatesArg, computedNameCouldBe, enclosingClass, dictParamAlwaysQuoted, closingBracket } = require('./python-cross-def');
const { isDdlSuffixHelperCall } = require('./python-sql-idioms');

// Named, not "anything with quote in it" (Doctrine §5: tokens). The names the
// DB-API backends actually use for identifier quoting.
const ESCAPER_CALL_RE = /^(?:(?:[A-Za-z_]\w*\s*\.\s*)*(?:quote_name|quote_ident|quote_identifier)|(?:[A-Za-z_]\w*\s*\.\s*)*sql\s*\.\s*Identifier)\s*\(/;
const DDL_DATABASE_RE = /^\s*(?:CREATE|ALTER|DROP)\s+DATABASE\s+/i;
const DISALLOWED_DDL_SQL_RE = /;|\b(?:SELECT|INSERT|UPDATE|DELETE|UNION|WHERE|EXEC|EXECUTE|CALL|MERGE|REPLACE)\b/i;
const isDdlDatabaseSql = (inner) => DDL_DATABASE_RE.test(inner) && !DISALLOWED_DDL_SQL_RE.test(inner);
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

function operandIsSafe(lines, at, operand, repo) {
  const o = operand.trim();
  if (!o) return false;
  if (isEscaperCall(o)) return true;
  if (/^\d+$/.test(o) || /^(["'])(?:(?!\1).)*\1$/.test(o)) return true;
  if (!IDENT_RE.test(o)) return false;
  return assignedFromEscaper(lines, at, o) || literalOnlyParameter(lines, at, o, repo);
}

/**
 * Shape 3: `o` is a parameter of the enclosing `_private` def, never rebound
 * in it, and every call in the repo passes a string literal for it.
 */
function literalOnlyParameter(lines, at, o, repo) {
  if (!repo) return false;
  const masked = maskedLinesOf(lines);
  const scope = scopeOf(masked, at);
  if (scope.defLine < 0) return false;
  const def = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(masked[scope.defLine]);
  if (!def) return false;
  const sites = bindingSites(masked, scope, o);
  if (sites.length !== 1 || sites[0] !== scope.defLine) return false;
  return paramIsAlwaysLiteral(repo, def[1], o);
}

/** The name of the class enclosing the def on masked line `defLine`, or null. */
function classOf(masked, defLine) {
  if (defLine < 0) return null;
  const at = masked.slice(0, defLine).reduce((n, l) => n + l.length + 1, 0);
  return enclosingClass(masked.join('\n'), at);
}

/**
 * Does the class enclosing the def on masked line `defLine` define method
 * `name` itself? `self.<name>(…)` then resolves to that definition or to an
 * override in a subclass — every one of which the repo-wide proof reads —
 * and never to a base class outside the repo that the proof cannot see.
 */
function classDefines(masked, defLine, name) {
  if (defLine < 0) return false;
  const methodIndent = indentOf(masked[defLine]);
  let cls = -1;
  for (let i = defLine - 1; i >= 0; i -= 1) {
    if (!masked[i].trim() || indentOf(masked[i]) >= methodIndent) continue;
    if (/^\s*class\s+\w+/.test(masked[i])) cls = i;
    break;
  }
  if (cls < 0) return false;
  const def = new RegExp(`^\\s*(?:async\\s+)?def\\s+${escapeRe(name)}\\s*\\(`);
  for (let i = cls + 1; i < masked.length; i += 1) {
    if (masked[i].trim() && indentOf(masked[i]) <= indentOf(masked[cls])) break;
    if (indentOf(masked[i]) === methodIndent && def.test(masked[i])) return true;
  }
  return false;
}

/** `self.<m>(<one arg>)` where every definition of `<m>` in the repo is `return <quote_name(...)>`. */
function isQuoteWrapperCall(expr, repo, masked, defLine) {
  const m = /^self\s*\.\s*([A-Za-z_]\w*)\s*\(/.exec(expr.trim());
  if (!m || !repo || closingParen(expr.trim(), m[0].length - 1) !== expr.trim().length - 1) return false;
  if (!classDefines(masked, defLine, m[1])) return false;
  const sites = nameSites(repo, m[1]);
  if (!sites || sites.defs.length === 0 || computedNameCouldBe(repo, m[1], classOf(masked, defLine))) return false;
  return sites.defs.every((d) => {
    const after = d.masked.slice(d.at).split('\n');
    const head = /^\s*/.exec(after[0])[0].length;
    let k = 0;
    while (k < after.length && !/:\s*$/.test(after[k])) k += 1;
    const body = [];
    for (let j = k + 1; j < after.length; j += 1) {
      if (after[j].trim() && /^\s*/.exec(after[j])[0].length <= head) break;
      if (after[j].trim()) body.push(after[j].trim());
    }
    if (body.length !== 1) return false;
    const ret = /^return\s+(.+)$/.exec(body[0]);
    return Boolean(ret) && isEscaperCall(ret[1]);
  });
}

function parseDictValues(text, raw, open, close) {
  const values = new Map();
  let offset = open + 1;
  for (const piece of splitTopLevel(text.slice(open + 1, close), ',')) {
    const start = text.indexOf(piece, offset);
    offset = start + piece.length;
    if (!piece.trim()) continue;
    const kv = /^\s*(["'])\s*\1\s*:\s*/.exec(piece);
    const keyRaw = raw.slice(start, start + piece.length);
    const key = kv && /^\s*(["'])([^"'\\]*)\1\s*:/.exec(keyRaw);
    if (!key) return null; // a `**spread` or computed key: not proven
    const value = keyRaw.slice(kv[0].length).trim();
    if (!values.has(key[2])) values.set(key[2], []);
    values.get(key[2]).push(value);
  }
  return values;
}

function dictValuesAreSafe(values, keys, repo, masked, defLine, opts = {}) {
  let hasQuoted = false;
  for (const k of keys) {
    const vs = values.get(k);
    if (!vs) return false;
    if (vs.every((v) => isEscaperCall(v) || isQuoteWrapperCall(v, repo, masked, defLine))) { hasQuoted = true; continue; }
    if (!opts.allowDdlSuffix || !vs.every((v) => isDdlSuffixHelperCall(v, repo, masked, defLine, idiomHelpers))) return false;
  }
  return hasQuoted;
}

function inlineDictIsSafe(dictText, keys, repo, masked, defLine, opts) {
  const raw = dictText.trim();
  const text = raw.startsWith('{') ? stripPythonStringsAndComments(raw) : '';
  const values = text && closingBracket(text, 0) === raw.length - 1 ? parseDictValues(text, raw, 0, raw.length - 1) : null;
  return Boolean(values) && dictValuesAreSafe(values, keys, repo, masked, defLine, opts);
}

/**
 * Shape 4: `"…%(k)s…" % ident` where `ident` is bound once in this function
 * to a dict literal whose value for every used key is quoted (or, for DDL
 * `CREATE|ALTER|DROP DATABASE`, a verified suffix helper beside a quoted key).
 */
function quotedDictOperand(lines, at, ident, keys, repo, opts = {}, preMasked = null) {
  if (!repo || keys.length === 0) return false;
  const masked = preMasked || maskedLinesOf(lines);
  const scope = scopeOf(masked, at);
  const sites = bindingSites(masked, scope, ident);
  if (sites.length !== 1 || sites[0] >= at) return false;
  const site = sites[0];
  const bind = new RegExp(`^(\\s*${escapeRe(ident)}\\s*=\\s*)\\{`).exec(masked[site]);
  if (!bind) return false;
  const text = masked.slice(site, scope.end + 1).join('\n');
  const raw = lines.slice(site, scope.end + 1).map((l) => l.replace(/\r$/, '')).join('\n');
  const open = bind[1].length;
  const close = closingBracket(text, open);
  if (close === -1) return false;
  if (text.slice(close + 1, text.indexOf('\n', close) === -1 ? undefined : text.indexOf('\n', close)).trim()) return false;
  const values = parseDictValues(text, raw, open, close);
  if (!values || !dictValuesAreSafe(values, keys, repo, masked, scope.defLine, opts)) return false;
  // Every other use of the dict in the function only reads it.
  const word = new RegExp(`(?<![.\\w])${escapeRe(ident)}(?!\\w)`, 'g');
  for (let i = site + 1; i <= scope.end; i += 1) {
    const line = masked[i];
    let m;
    word.lastIndex = 0;
    while ((m = word.exec(line)) !== null) {
      const before = line.slice(0, m.index);
      const after = line.slice(m.index + ident.length);
      if (/["']\s*%\s*$/.test(before) && /^\s*(?:\)|,|$)/.test(after)) continue;
      if (!/^\s*(?:,|\))/.test(after)) return false;
      const call = /self\s*\.\s*([A-Za-z_]\w*)\s*\(([^()]*)$/.exec(before);
      if (!call) return false;
      const argIndex = splitTopLevel(call[2], ',').length - 1;
      if (/=/.test(call[2].split(',').pop())) return false;
      if (!classDefines(masked, scope.defLine, call[1]) || !methodNeverMutatesArg(repo, call[1], argIndex, classOf(masked, scope.defLine))) return false;
    }
  }
  return true;
}

// Dynamic DB-API bind-marker list: `",".join("?" * len(ids))`, `",".join(["%s"] * n)`,
// `",".join("?" for _ in ids)` — only emits comma-separated `?` or `%s` markers, never data.
const PLACEHOLDER_JOIN_OPEN_RE = /^(["'])\s*,\s*\1\s*\.\s*join\s*\(/;
const PLACEHOLDER_MULT_PREFIX_RE = /^(?:(["'])\s*(?:\?|%s)\s*\1|\[\s*(["'])\s*(?:\?|%s)\s*\2\s*\])\s*\*/;
const PLACEHOLDER_MULT_RHS_RE = /^[A-Za-z0-9_.\s()]+$/;
const PYTHON_KW_OP_RE = /\b(?:if|else|or|and|not|in|is|for|lambda)\b/;
const PLACEHOLDER_GEN_PREFIX_RE = /^(["'])\s*(?:\?|%s)\s*\1\s+for\s+[A-Za-z_]\w*\s+in\s+/;

function isPlaceholderJoinExpr(expr) {
  const e = expr.trim();
  const m = PLACEHOLDER_JOIN_OPEN_RE.exec(e);
  if (!m) return false;
  const maskedE = stripPythonStringsAndComments(e);
  if (closingParen(maskedE, m[0].length - 1) !== e.length - 1) return false;
  const inner = e.slice(m[0].length, -1).trim();
  const mult = PLACEHOLDER_MULT_PREFIX_RE.exec(inner);
  if (mult) {
    const rhs = inner.slice(mult[0].length).trim();
    return rhs.length > 0 && PLACEHOLDER_MULT_RHS_RE.test(rhs) && !PYTHON_KW_OP_RE.test(rhs);
  }
  const maskedInner = stripPythonStringsAndComments(inner);
  let genBody = inner;
  let maskedBody = maskedInner;
  if (inner.startsWith('[')) {
    if (closingBracket(maskedInner, 0) !== inner.length - 1) return false;
    genBody = inner.slice(1, -1).trim();
    maskedBody = maskedInner.slice(1, -1).trim();
  }
  const gen = PLACEHOLDER_GEN_PREFIX_RE.exec(genBody);
  if (!gen) return false;
  const iter = maskedBody.slice(gen[0].length).trim();
  return iter.length > 0 && !/[,+]/.test(flattenBrackets(iter));
}

/** Extract `{expr}` holes from an f-string interior; null on nested/unclosed/stray braces. */
function extractFStringHoles(raw) {
  const holes = [];
  let holeStart = -1;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (holeStart === -1) {
      if (ch === '{') {
        if (raw[i + 1] === '{') { i += 1; continue; }
        holeStart = i + 1;
      } else if (ch === '}') {
        if (raw[i + 1] === '}') { i += 1; continue; }
        return null;
      }
    } else if (ch === '{') {
      return null;
    } else if (ch === '}') {
      holes.push(raw.slice(holeStart, i).trim());
      holeStart = -1;
    }
  }
  return holeStart === -1 ? holes : null;
}

function assignedFromPlaceholderJoin(lines, at, ident) {
  const masked = maskedLinesOf(lines);
  const sites = bindingSites(masked, scopeOf(masked, at), ident);
  if (sites.length !== 1 || sites[0] >= at) return false;
  const site = sites[0];
  const code = lines[site].replace(/\r$/, '').slice(0, masked[site].trimEnd().length);
  const m = new RegExp(`^\\s*${escapeRe(ident)}\\s*=(?!=)\\s*(.+?)\\s*$`).exec(code);
  return Boolean(m) && isPlaceholderJoinExpr(m[1]);
}

function isPlaceholderArg(lines, at, expr) {
  const e = expr.trim();
  if (!e) return false;
  if (isPlaceholderJoinExpr(e)) return true;
  return IDENT_RE.test(e) && assignedFromPlaceholderJoin(lines, at, e);
}

const dictHelpers = { maskedLinesOf, scopeOf, bindingSites, classOf, quotedDictOperand, inlineDictIsSafe };
const idiomHelpers = { bindingSites, scopeOf, closingParen, isEscaperCall, assignedFromEscaper, classDefines, isQuoteWrapperCall, classOf };

function ddlArgsAreSafe(lines, at, args, repo, masked) {
  const defLine = scopeOf(masked, at).defLine;
  let hasQuoted = false;
  for (const arg of args) {
    const a = arg.trim();
    if (!a) return false;
    if (isEscaperCall(a) || (IDENT_RE.test(a) && assignedFromEscaper(lines, at, a)) || isQuoteWrapperCall(a, repo, masked, defLine)) { hasQuoted = true; continue; }
    if (!isDdlSuffixHelperCall(a, repo, masked, defLine, idiomHelpers)) return false;
  }
  return hasQuoted;
}
function callIsSafe(lines, at, line, code, open, repo, extraCallSafe) {
  const close = closingParen(code, open), masked = maskedLinesOf(lines);
  const fq = /^\s*[fF][rR]?(["'])/.exec(code.slice(open + 1));
  if (fq && close !== -1) {
    const start = open + 1 + fq[0].length - 1;
    if (!code.startsWith(fq[1].repeat(3), start)) {
      const end = code.indexOf(fq[1], start + 1);
      if (end !== -1 && /^\s*(?:,|\))/.test(code.slice(end + 1))) {
        const inner = line.slice(start + 1, end);
        const holes = extractFStringHoles(inner);
        if (holes && holes.length > 0 && holes.every((h) => isPlaceholderArg(lines, at, h))) return true;
        if (extraCallSafe && extraCallSafe({ style: 'fstring', inner, args: holes, lines, masked, at, repo, helpers: idiomHelpers })) return true;
        if (holes && holes.length > 0 && isDdlDatabaseSql(inner) && ddlArgsAreSafe(lines, at, holes, repo, masked)) return true;
      }
    }
    return false;
  }
  const q = /^\s*(["'])/.exec(code.slice(open + 1));
  if (!q) return false; // a name or concatenation: not judged here
  const start = open + 1 + q[0].length - 1;
  if (code.startsWith(q[1].repeat(3), start)) return false; // triple-quoted: not judged
  const end = code.indexOf(q[1], start + 1); // interiors are blanked, so the next quote closes it
  if (end === -1) return false; // literal runs past the line
  const inner = line.slice(start + 1, end);
  const rest = code.slice(end + 1);
  if (/^\s*,/.test(rest)) return true; // `%s` is a placeholder; the driver binds the values
  // Shape 5b (+ DDL / BEGIN / sequence idioms) for `.format(...)`.
  const fmt = /^\s*\.\s*format\s*\(/.exec(rest);
  if (fmt && close !== -1) {
    const fmtOpen = end + 1 + fmt[0].length - 1;
    const fmtClose = closingParen(code, fmtOpen);
    if (fmtClose === -1 || fmtClose >= close || !/^\s*(?:,|\))/.test(code.slice(fmtClose + 1))) return false;
    const fmtArgs = splitTopLevel(line.slice(fmtOpen + 1, fmtClose), ',').map((p) => p.trim()).filter(Boolean);
    if (fmtArgs.length === 0) return false;
    if (fmtArgs.every((p) => isPlaceholderArg(lines, at, p))) return true;
    if (extraCallSafe && extraCallSafe({ style: 'format', inner, args: fmtArgs, lines, masked, at, repo, helpers: idiomHelpers })) return true;
    return isDdlDatabaseSql(inner) && ddlArgsAreSafe(lines, at, fmtArgs, repo, masked);
  }
  if (!/^\s*%/.test(rest) || close === -1) return false;
  let operand = line.slice(end + 1 + rest.indexOf('%') + 1, close).trim();
  const allowDdlSuffix = isDdlDatabaseSql(inner);
  const keys = [...line.slice(start, end + 1).matchAll(/%\((\w+)\)/g)].map((k) => k[1]);
  if (keys.length > 0) {
    const opts = { allowDdlSuffix };
    if (operand.startsWith('{')) return inlineDictIsSafe(operand, keys, repo, masked, scopeOf(masked, at).defLine, opts);
    if (!IDENT_RE.test(operand)) return false;
    return quotedDictOperand(lines, at, operand, keys, repo, opts)
      || (allowDdlSuffix && dictParamAlwaysQuoted(lines, at, operand, keys, repo, opts, dictHelpers));
  }
  if (operand.startsWith('(') && closingParen(operand, 0) === operand.length - 1) operand = operand.slice(1, -1);
  const parts = splitTopLevel(operand, ',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  if (extraCallSafe && extraCallSafe({ style: 'percent', inner, args: parts, lines, masked, at, repo, helpers: idiomHelpers })) return true;
  return parts.every((p) => operandIsSafe(lines, at, p, repo)) || (allowDdlSuffix && ddlArgsAreSafe(lines, at, parts, repo, masked));
}

function pythonSqlIsBoundOrQuoted(lines, at, repo = null, extraCallSafe = null) {
  const line = lines[at].replace(/\r$/, '');
  const code = maskedLinesOf(lines)[at].replace(/\r$/, '');
  const opens = [...code.matchAll(CALL_OPEN_RE)].map((m) => m.index + m[0].length - 1);
  return opens.length > 0 && opens.every((open) => callIsSafe(lines, at, line, code, open, repo, extraCallSafe));
}

module.exports = { pythonSqlIsBoundOrQuoted, bindingSites, scopeOf, closingParen, isEscaperCall, assignedFromEscaper };
