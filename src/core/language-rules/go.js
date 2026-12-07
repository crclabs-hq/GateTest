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

const { SQL_SHAPE_RE, indentOf, codeMatches, stringLiteralAt, enclosingHeader, sqlView, splitCallArgs, verbIsSqlIdentifier } = require('./shared');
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
 * True when the block containing `defer` unconditionally exits the loop or
 * function at the same indentation level (`return`, `os.Exit`, `log.Fatal`,
 * `panic`, or — when no inner `switch`/`select` or outer `for` sits around
 * the defer — `break`), with NO intervening `continue` or `goto` at any
 * nested indentation level. Closing `}` lines at `deferIndent` belong to
 * nested `if`/`switch` blocks opened inside this block and are skipped; only
 * `ind < deferIndent` closes the enclosing block.
 */
function blockUnconditionallyExits(maskedLines, index, deferIndent, allowBreak) {
  for (let k = index + 1; k < maskedLines.length; k += 1) {
    const raw = maskedLines[k];
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const ind = indentOf(raw);
    if (ind < deferIndent) return false;
    if (/\b(?:continue|goto)\b/.test(trimmed)) return false;
    if (ind > deferIndent) continue;
    if (/^(?:return\b|os\.Exit\s*\(|log\.Fatal\w*\s*\(|panic\s*\()/.test(trimmed)) return true;
    if (allowBreak && /^break\b/.test(trimmed)) return true;
    if (/^(?:case\b|default\s*:)/.test(trimmed)) return false;
  }
  return false;
}

/**
 * Find the closing line index of the block opened at `headerIdx` (at `headerIndent`).
 */
function blockEndLine(maskedLines, headerIdx, headerIndent) {
  for (let k = headerIdx + 1; k < maskedLines.length; k += 1) {
    const trimmed = maskedLines[k].trim();
    if (!trimmed) continue;
    const ind = indentOf(maskedLines[k]);
    if (ind < headerIndent) return k - 1;
    if (ind === headerIndent && trimmed.startsWith('}')) return k;
  }
  return maskedLines.length - 1;
}

function varDeclaredInRange(maskedLines, varName, fromIdx, toIdx, topLevelOnly = false) {
  const varRe = new RegExp(`^${topLevelOnly ? '' : '\\s*'}var\\s+(?:[A-Za-z_]\\w*\\s*,\\s*)*${varName}\\b`);
  const shortRe = topLevelOnly ? null : new RegExp(`(?:^|[;{])\\s*(?:[A-Za-z_]\\w*\\s*,\\s*)*${varName}(?:\\s*,\\s*[A-Za-z_]\\w*)*\\s*:=`);
  const forDeclRe = topLevelOnly ? null : new RegExp(`^\\s*for\\b[^\\n]*\\b${varName}\\b[^\\n]*:=`);
  const blockItemRe = new RegExp(`^${topLevelOnly ? '\\s+' : '\\s*'}(?:[A-Za-z_]\\w*\\s*,\\s*)*${varName}\\b`);
  const openRe = topLevelOnly ? /^var\s*\(/ : /^\s*var\s*\(/;
  const closeRe = topLevelOnly ? /^\)/ : /^\s*\)/;
  let inVarBlock = false;
  for (let k = fromIdx; k < toIdx; k += 1) {
    const line = maskedLines[k];
    if (openRe.test(line)) { inVarBlock = true; continue; }
    if (inVarBlock) {
      if (closeRe.test(line)) { inVarBlock = false; continue; }
      if (blockItemRe.test(line)) return true;
      continue;
    }
    if (varRe.test(line) || (shortRe && (shortRe.test(line) || forDeclRe.test(line)))) return true;
  }
  return false;
}

/** True when `varName` is a non-`err` variable declared outside the outermost enclosing `for` loop. */
function varDeclaredOutsideLoop(maskedLines, varName, funcIdx, outermostForIdx, ifIdx) {
  if (varName === 'err' || varName === '_') return false;
  if (varDeclaredInRange(maskedLines, varName, outermostForIdx, ifIdx)) return false;
  if (funcIdx >= 0) {
    const fnLine = maskedLines[funcIdx];
    const parenAt = fnLine.indexOf('(');
    if (parenAt >= 0 && new RegExp(`\\b${varName}\\b`).test(fnLine.slice(parenAt))) return true;
    if (varDeclaredInRange(maskedLines, varName, funcIdx + 1, outermostForIdx)) return true;
  }
  return varDeclaredInRange(maskedLines, varName, 0, funcIdx >= 0 ? funcIdx : outermostForIdx, true);
}

/**
 * True when a `defer` sits inside a one-time lazy-init `if` guard (`if x == nil`
 * with non-shadowing `x = ...` inside, or `if !flag` with `flag = true` inside)
 * on a non-`err` variable declared outside the loop.
 */
function isOneTimeLazyInitGuard(maskedLines, ifIdx, deferIdx, funcIdx, outermostForIdx) {
  const header = maskedLines[ifIdx].trim();
  const nilMatch = /^if\s+([A-Za-z_]\w*)\s*==\s*nil\s*\{/.exec(header);
  const flagMatch = !nilMatch && /^if\s+!\s*([A-Za-z_]\w*)\s*\{/.exec(header);
  const v = (nilMatch && nilMatch[1]) || (flagMatch && flagMatch[1]);
  if (!v || !varDeclaredOutsideLoop(maskedLines, v, funcIdx, outermostForIdx, ifIdx)) return false;
  const deferIndent = indentOf(maskedLines[deferIdx]);
  const assignRe = nilMatch
    ? new RegExp(`^\\s*(?:[A-Za-z_]\\w*\\s*,\\s*)*${v}(?:\\s*,\\s*[A-Za-z_]\\w*)*\\s*=(?!=)\\s*(?!nil\\b)`)
    : new RegExp(`^\\s*${v}\\s*=\\s*true\\b`);
  let minIndent = deferIndent;
  for (let k = deferIdx - 1; k > ifIdx; k -= 1) {
    const line = maskedLines[k];
    if (!line.trim()) continue;
    const ind = indentOf(line);
    if (ind <= minIndent && assignRe.test(line)) return true;
    minIndent = Math.min(minIndent, ind);
  }
  return false;
}

/**
 * True when the bare deferred handle variable `v` itself is stored into a slice
 * or map container inside the loop (`files = append(files, f)` / `readers[i] = f`),
 * never method calls or arbitrary expressions like `f.Name()` or `read(f)`.
 */
function deferredResourceCollected(maskedLines, deferLine, loopStart, loopEnd) {
  const m = /^\s*defer\s+(?:([A-Za-z_]\w*)\.(?:Close|Shutdown)\s*\(|os\.Remove(?:All)?\s*\(\s*([A-Za-z_]\w*)\s*\))/.exec(deferLine);
  const v = m && (m[1] || m[2]);
  if (!v) return false;
  const appendRe = new RegExp(`\\bappend\\s*\\([^()\\n]*,\\s*${v}\\s*(?:,|\\))`);
  const indexStoreRe = new RegExp(`\\]\\s*=\\s*${v}\\s*(?:$|;|\\})`);
  for (let k = loopStart + 1; k < loopEnd; k += 1) {
    const l = maskedLines[k];
    if (appendRe.test(l) || indexStoreRe.test(l)) return true;
  }
  return false;
}

/**
 * True when a loop only registers `Unlock()` / `RUnlock()` / `Shutdown()` calls
 * (no substantive work after the `defer` inside the loop body).
 */
function isBatchCleanupRegistration(maskedLines, deferIdx, forIndent, loopEnd) {
  if (!/^\s*defer\s+[\w.]+\.(?:R?Unlock|Shutdown)\s*\(\s*\)/.test(maskedLines[deferIdx])) return false;
  for (let k = deferIdx + 1; k < loopEnd; k += 1) {
    const trimmed = maskedLines[k].trim();
    if (!trimmed || trimmed === '}') continue;
    if (indentOf(maskedLines[k]) > forIndent) return false;
  }
  return true;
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
  let k = enclosingHeader(ctx.maskedLines, ctx.index, deferIndent);
  let sawSwitchOrSelect = false;
  let forIdx = -1;
  let outermostForIdx = -1;
  let hasOuterLoop = false;
  let funcIdx = -1;
  const ifHeaders = [];
  while (k >= 0) {
    const header = ctx.maskedLines[k];
    if (/\bfunc\b/.test(header)) { if (forIdx < 0) return false; funcIdx = k; break; }
    if (/^\s*for\b/.test(header)) {
      if (forIdx < 0) forIdx = k; else hasOuterLoop = true;
      outermostForIdx = k;
    } else if (forIdx < 0) {
      if (/^\s*(?:switch|select|case)\b|^\s*default\s*:/.test(header)) sawSwitchOrSelect = true;
      if (/^\s*if\b/.test(header)) ifHeaders.push(k);
    }
    k = enclosingHeader(ctx.maskedLines, k, indentOf(header));
  }
  if (forIdx < 0) return false;
  if (ifHeaders.some((ifIdx) => isOneTimeLazyInitGuard(ctx.maskedLines, ifIdx, ctx.index, funcIdx, outermostForIdx))) return false;
  if (blockUnconditionallyExits(ctx.maskedLines, ctx.index, deferIndent, !sawSwitchOrSelect && !hasOuterLoop)) return false;
  const forIndent = indentOf(ctx.maskedLines[forIdx]);
  const loopEnd = blockEndLine(ctx.maskedLines, forIdx, forIndent);
  if (deferredResourceCollected(ctx.maskedLines, ctx.masked, forIdx, loopEnd)) return false;
  if (isBatchCleanupRegistration(ctx.maskedLines, ctx.index, forIndent, loopEnd)) return false;
  return true;
}

// A `%s`/`%v`/`%q` verb. %d / %f cannot carry a quote; these can.
const SQL_VERB_RE = /%[-+# 0-9.]*[sqv]/g;
// Where an interpolated name may come from. A name read from the request is
// the injection (CWE-89), whatever the position; only a constant, the code's
// own identifier or an allow-list lookup is a mere name.
const TAINT_RE = /\b(?:r|req|request|httpReq)\s*\.|\b(?:URL|FormValue|PostFormValue|PostForm|Form|Header|Cookie|Cookies|Body|PathValue|QueryParam|QueryParams|Param|Params|Query|GetQuery|DefaultQuery|URLParam|Vars|Args|Input)\b/;

/** True when `arg` is a package-local string `const` in this Go file. */
function isGoStrConst(ctx, arg) {
  if (!/^[A-Za-z_]\w*$/.test(arg)) return false;
  const re = new RegExp(`^\\s*(?:const\\s+)?${arg}\\s*(?:string\\s*)?=\\s*["'\`][^"'\`]*["'\`]`);
  let inBlock = false;
  for (const l of ctx.rawLines) {
    if (/^\s*const\s*\(/.test(l)) { inBlock = true; continue; }
    if (inBlock && /^\s*\)/.test(l)) { inBlock = false; continue; }
    if ((inBlock || /^\s*const\b/.test(l)) && re.test(l)) return true;
  }
  return false;
}

/** True when `arg` is proven in the enclosing Go function to hold only `?` / `$n` SQL placeholders. */
function isProvenGoPlaceholders(ctx, arg) {
  const repRe = /\bstrings\.Repeat\s*\(\s*["'`]\s*,?\s*\?\s*,?\s*["'`]/;
  const joinRe = /\bstrings\.Join\s*\(\s*([A-Za-z_]\w*)\s*,\s*["'`]\s*,\s*["'`]\s*\)/;
  if (repRe.test(arg)) return true;
  let from = ctx.index;
  while (from > 0 && ctx.index - from < 200 && !/^func\b/.test(ctx.maskedLines[from])) from -= 1;
  const litArr = new Set(); const rhsList = [];
  const idRe = /^[A-Za-z_]\w*$/.test(arg) ? new RegExp(`^\\s*${arg}\\s*(?::=|=)(?!=)\\s*(.+)$`) : null;
  for (let k = from; k < ctx.index; k += 1) {
    const raw = ctx.rawLines[k];
    const am = /\b([A-Za-z_]\w*)(?:\[[^\]]+\]\s*=|\s*=\s*append\s*\(\s*\1\s*,)\s*(?:["'`]\?["'`]|fmt\.Sprintf\s*\(\s*["'`]\$%d["'`])/.exec(raw);
    if (am) litArr.add(am[1]);
    if (idRe) { const m = idRe.exec(raw); if (m) rhsList.push(m[1]); }
  }
  const inlineJoin = joinRe.exec(arg);
  if (inlineJoin) return litArr.has(inlineJoin[1]);
  return rhsList.length > 0 && rhsList.every((rhs) => repRe.test(rhs) || Boolean(joinRe.exec(rhs) && litArr.has(joinRe.exec(rhs)[1])));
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
  let start = end;
  while (start < ctx.raw.length && /\s/.test(ctx.raw[start])) start += 1;
  const q = ctx.raw[start];
  const first = stringLiteralAt(ctx.raw, end);
  if (first === null) return null;
  let text = first;
  let tailStartLine = ctx.index + 1;
  let tailHead = ctx.raw.slice(end);
  if (q === '`' && ctx.raw.indexOf('`', start + 1) === -1) {
    // Multi-line Go raw backtick SQL literal: read until the closing backtick so
    // bound `$1`/`?` parameters on subsequent lines are visible to the classifier.
    let closed = false;
    for (let k = ctx.index + 1; k < ctx.rawLines.length && k < ctx.index + 24; k += 1) {
      const l = ctx.rawLines[k];
      const closeAt = l.indexOf('`');
      if (closeAt >= 0) {
        text += `\n${l.slice(0, closeAt)}`;
        tailHead = `""${l.slice(closeAt + 1)}`;
        tailStartLine = k + 1;
        closed = true;
        break;
      }
      text += `\n${l}`;
    }
    if (!closed) return { text, args: [] };
  } else {
    let line = ctx.raw;
    for (let k = ctx.index + 1; k < ctx.rawLines.length && k < ctx.index + 8 && /"\s*\+\s*$/.test(line); k += 1) {
      line = ctx.rawLines[k];
      const more = stringLiteralAt(line, 0);
      if (more === null) break;
      text += more;
    }
  }
  const tail = `${tailHead}\n${ctx.rawLines.slice(tailStartLine, tailStartLine + 8).join('\n')}`;
  return { text, args: splitCallArgs(tail).slice(1) };
}

const GO_QUOTED_IDENT_RE = /\b(?:quoteIdent(?:ifier)?|QuoteIdent(?:ifier)?|QuoteTable(?:Name)?|quote\.(?:Table|Ident)|strconv\.QuoteToASCII)\s*\(/;

/**
 * Classify one `fmt.Sprintf("<SQL>", ...)`: 'value' when any verb stands where
 * a value goes, or its argument can come from a request, or the query binds
 * nothing (unless every verb is an explicitly identifier-quoted name);
 * 'identifier' when every verb names a table or sequence from the code's own
 * data AND the values are bound with `?` / `$n` (or explicitly quoted).
 */
function sprintfSqlKind(ctx) {
  let kind = null;
  for (const { end } of codeMatches(ctx, /\bfmt\.Sprintf\s*\(/g)) {
    const first = stringLiteralAt(ctx.raw, end);
    if (first === null || !SQL_SHAPE_RE.test(first)) continue;
    const parts = sprintfParts(ctx, end);
    if (!parts || !/%[-+# 0-9.]*[sqv]/.test(parts.text)) continue;
    const text = parts.text.replace(/%%/g, '__');
    const { view, inString } = sqlView(text, SQL_VERB_RE);
    const verbs = [...view.matchAll(SQL_VERB_RE)];
    let hasBoundPlaceholders = /\?|\$\d/.test(view);
    if (verbs.length === 0 || /%\[/.test(text) || verbs.length > parts.args.length) return 'value';
    let allConst = true;
    let allQuotedIdent = true;
    let allSafe = true;
    for (let n = 0; n < verbs.length; n += 1) {
      const v = verbs[n];
      const arg = parts.args[n];
      if (!arg || argIsTainted(ctx, arg)) { allConst = false; allQuotedIdent = false; allSafe = false; continue; }
      if (!isGoStrConst(ctx, arg)) allConst = false;
      const isIdent = verbIsSqlIdentifier(view, inString, v.index, v[0].length, arg);
      if (!isIdent || !GO_QUOTED_IDENT_RE.test(arg)) allQuotedIdent = false;
      if (isIdent) continue;
      const before = view.slice(0, v.index);
      const after = view.slice(v.index + v[0].length);
      if (!inString[v.index] && /\b(?:IN|VALUES)\s*\(\s*$/i.test(before) && /^\s*\)/.test(after) && isProvenGoPlaceholders(ctx, arg)) {
        hasBoundPlaceholders = true;
        continue;
      }
      allSafe = false;
    }
    if (allConst) { kind = kind || 'const'; continue; }
    if (!allSafe || (!hasBoundPlaceholders && !allQuotedIdent)) return 'value';
    kind = 'identifier';
  }
  return kind;
}

/** `fmt.Sprintf("SELECT … %s", x)` — SQL text built with a string verb in a VALUE position, or from the request. */
const sqlSprintf = (ctx) => sprintfSqlKind(ctx) === 'value';
/** The same call where every verb is a table / sequence name of the code's own and the values are bound: not injection of a value, still a name that must be trusted. */
const sqlSprintfIdentifier = (ctx) => sprintfSqlKind(ctx) === 'identifier';

/**
 * Package-level `http.ListenAndServe(addr, handler)` / `ListenAndServeTLS(...)`
 * uses the default zero-timeout server (Slowloris DoS). A method call on a
 * struct field (`s.http.ListenAndServe()`) calls ListenAndServe on a configured
 * `*http.Server` (often with ReadHeaderTimeout/ReadTimeout already set) and
 * takes zero arguments — never flag `.http.ListenAndServe` or zero-arg calls.
 */
function httpListenAndServeNoTimeout(ctx) {
  return codeMatches(ctx, /\bhttp\.ListenAndServe(?:TLS)?\s*\(/g).some(({ index, end }) => {
    const before = ctx.masked.slice(0, index);
    if (/\.\s*$/.test(before)) return false;
    if (/^\s*\)/.test(ctx.masked.slice(end))) return false;
    return true;
  });
}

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
        if (ctx.maskedLines.some((l) => /^\s*package\s+main\b/.test(l))) return 'panic in executable package main, not library code';
        const fn = enclosingGoFunc(ctx.maskedLines, ctx.index);
        if (fn === 'init' || fn === 'main') return 'panic during package initialisation or entrypoint (Effective Go)';
        if (fn && /^[Mm]ust(?:[A-Z_]\w*)?$/.test(fn)) return 'Must*/must* helper panics by contract';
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
    { name: 'http-no-timeout', detect: httpListenAndServeNoTimeout, severity: 'warning',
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
