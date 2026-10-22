/**
 * Language idioms — proofs that a line a universal-checker rule matched is
 * the legitimate form of the shape, not the defect.
 *
 * Each export is an `exempt(line, ctx)` predicate for a pattern in
 * `LANGUAGE_SPECS` (src/core/universal-checker.js). `ctx` carries:
 *   lines  — every line of the file
 *   index  — zero-based index of the matched line
 *   col    — index of the match inside the line
 *   content — the whole file
 *
 * An exemption is a PROOF about this file, never a blanket allowance: when the
 * proof cannot be completed (a caller we cannot see, an unterminated string, a
 * binding we do not recognise) the predicate answers false and the rule fires.
 * Every predicate here was exposed by a line in third-party code
 * (reliability-corpus/real-world.json); the test beside each names the file.
 */

'use strict';

const { stripLineLiterals } = require('./source-strip');

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------------------------------------------------------------------------
// Python
// ---------------------------------------------------------------------------

/**
 * `eval(compile(f.read(), startup, "exec"), ns)` where `startup` is the
 * PYTHONSTARTUP file — what the stock interpreter does with that variable
 * (flask/cli.py `flask shell`, django/core/management/commands/shell.py).
 * The operator chose to run their own startup script in their own shell.
 *
 * Proven, not assumed: the filename argument is a name that the file binds
 * ONLY from the PYTHONSTARTUP environment variable, the file opens that name,
 * and the source argument is a bare name or `name.read()` — never an
 * expression that could carry a request.
 */
function isPythonStartupFileExec(line, ctx) {
  const m = /(?<![.\w])(?:eval|exec)\s*\(\s*compile\s*\(\s*(\w+)(?:\.read\(\s*\))?\s*,\s*(\w+)\s*,\s*["']exec["']\s*\)/.exec(line);
  if (!m) return false;
  const filename = m[2];
  const id = escapeRe(filename);
  if (!new RegExp(`\\bopen\\(\\s*${id}\\b`).test(ctx.content)) return false;
  let bindings = 0;
  for (let i = 0; i < ctx.lines.length; i += 1) {
    const isAssign = new RegExp(`^\\s*${id}\\s*=(?!=)`).test(ctx.lines[i]);
    const isFor = new RegExp(`^\\s*for\\s+${id}\\s+in\\b`).test(ctx.lines[i]);
    if (!isAssign && !isFor) continue;
    bindings += 1;
    const window = ctx.lines.slice(i, i + (isFor ? 4 : 3)).join('\n');
    if (!/environ(?:\.get\s*\(|\s*\[)\s*["']PYTHONSTARTUP["']|getenv\s*\(\s*["']PYTHONSTARTUP["']/.test(window)) return false;
  }
  return bindings > 0;
}

/**
 * `code = input()` … `eval(code, {}, {...})` — what the operator typed at an
 * interactive terminal prompt (django/db/migrations/questioner.py,
 * `_ask_default`). `input()` reads the process's own stdin; nobody remote is
 * on the other end of it.
 *
 * Proven: the evaluated argument is a bare name that is not itself a
 * parameter and, inside its enclosing function, is assigned ONLY from the
 * builtin `input(...)` (at least once) or from a parameter of that function
 * (`if not code and default: code = default`).
 */
function isInteractivePromptEval(line, ctx) {
  const m = /(?<![.\w])eval\s*\(\s*([A-Za-z_]\w*)\s*[,)]/.exec(line);
  if (!m) return false;
  const name = m[1];
  const id = escapeRe(name);
  let defIndex = -1;
  for (let i = ctx.index; i >= 0; i -= 1) {
    if (/^\s*(?:async\s+)?def\s+\w+\s*\(/.test(ctx.lines[i])) { defIndex = i; break; }
  }
  if (defIndex < 0) return false;
  const params = /\(([^)]*)\)/.exec(ctx.lines[defIndex]);
  const paramNames = params ? params[1].split(',').map((p) => p.trim().replace(/^\*+/, '').split(/[=:\s]/)[0]) : [];
  if (paramNames.includes(name)) return false;
  let fromInput = 0;
  for (let i = defIndex + 1; i <= ctx.index; i += 1) {
    const text = ctx.lines[i];
    if (new RegExp(`^\\s*for\\s+(?:[\\w,\\s]*\\b)?${id}\\b[\\w,\\s]*\\bin\\b|\\bas\\s+${id}\\b`).test(text)) return false;
    const a = new RegExp(`^\\s*${id}\\s*=(?!=)\\s*(.*?)\\s*$`).exec(text);
    if (!a) continue;
    if (/^input\s*\([^()]*\)$/.test(a[1])) fromInput += 1;
    else if (/^[A-Za-z_]\w*$/.test(a[1]) && paramNames.includes(a[1])) continue;
    else return false;
  }
  return fromInput > 0;
}

// ---------------------------------------------------------------------------
// PHP
// ---------------------------------------------------------------------------

/**
 * laravel Support/Onceable.php:60 — `str_contains($f, 'eval()\\'d code')`.
 * True when the match column lies inside a quoted string (or a trailing
 * comment) on its line. The one definition of that question is
 * src/core/source-strip.js: a masked character that differs from the raw one
 * is inside a literal. A string it cannot resolve answers false, so the rule
 * keeps firing.
 */
function isInsideStringLiteral(line, ctx) {
  return stripLineLiterals(line)[ctx.col] !== line[ctx.col];
}

// ---------------------------------------------------------------------------
// Ruby
// ---------------------------------------------------------------------------

function positionalParams(paramText) {
  return paramText.split(',').map((p) => p.trim())
    .filter((p) => p && !/^[*&]/.test(p) && !/^\w+:/.test(p))
    .map((p) => p.split(/[=\s]/)[0]);
}

/**
 * `` `#{command}` `` inside a private helper whose every caller, in this
 * file, passes a string literal (rails generators/app_base.rb
 * `capture_command`). The interpolated value is the helper's first parameter
 * and nothing but literals reaches it.
 *
 * Proven: the whole backtick body is one interpolation of the first
 * positional parameter; the `def` sits under `private`/`protected`; the name
 * occurs elsewhere in the file ONLY as a call with a literal first argument
 * (no `send`, no `method(:…)`, no variable argument) and at least once.
 * A helper another file could call is outside what a single file can prove,
 * so a subclass in a different file calling it with a variable is the
 * accepted miss — the same trade `private` is trusted for everywhere else.
 */
function isLiteralOnlyCommandWrapper(line, ctx) {
  const m = /`\s*#\{\s*([a-z_]\w*)\s*\}\s*`/.exec(line);
  if (!m) return false;
  const name = m[1];
  let def = null;
  let defIndex = -1;
  for (let i = ctx.index; i >= 0; i -= 1) {
    const d = /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[?!]?)\s*(?:\(([^)]*)\))?/.exec(ctx.lines[i]);
    if (d) { def = d; defIndex = i; break; }
  }
  if (!def) return false;
  const params = positionalParams(def[2] || '');
  if (params[0] !== name) return false;
  let visibility = 'public';
  for (let i = 0; i < defIndex; i += 1) {
    const v = /^\s*(private|protected|public)\s*(?:#.*)?$/.exec(ctx.lines[i]);
    if (v) visibility = v[1];
  }
  if (visibility === 'public') return false;
  const fn = escapeRe(def[1]);
  const mention = new RegExp(`(?<![\\w.@$])${fn}(?![\\w?!])`, 'g');
  const literalCall = new RegExp(`(?<![\\w.@$])${fn}\\s*\\(?\\s*(?:"[^"#\\\\\\n]*"|'[^'\\\\\\n]*')\\s*(?:,|\\)|$)`, 'g');
  let calls = 0;
  for (let i = 0; i < ctx.lines.length; i += 1) {
    if (i === defIndex || /^\s*#/.test(ctx.lines[i])) continue;
    const mentions = (ctx.lines[i].match(mention) || []).length;
    if (mentions === 0) continue;
    const literal = (ctx.lines[i].match(literalCall) || []).length;
    if (literal !== mentions) return false;
    calls += literal;
  }
  return calls > 0;
}

// ---------------------------------------------------------------------------
// Rust
// ---------------------------------------------------------------------------

function stripRustNoise(text) {
  return text
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/'(?:\\.|[^'\\])'/g, "''")
    .replace(/\/\/.*$/, '');
}

/**
 * True when the match sits inside the body of a `quote! { … }` family macro:
 * tokens emitted into the USER's generated code, not executed by this crate
 * (axum-macros from_request/mod.rs emits `::std::unimplemented!()` into the
 * derived impl on purpose). Walks outward through unmatched brackets and asks
 * of each whether a `quote!` / `quote_spanned!` / `parse_quote!` opened it.
 */
function isInsideQuoteMacro(line, ctx) {
  let closers = 0;
  for (let i = ctx.index; i >= 0; i -= 1) {
    const text = stripRustNoise(i === ctx.index ? line.slice(0, ctx.col) : ctx.lines[i]);
    for (let c = text.length - 1; c >= 0; c -= 1) {
      const ch = text[c];
      if (ch === '}' || ch === ')' || ch === ']') closers += 1;
      else if (ch === '{' || ch === '(' || ch === '[') {
        if (closers > 0) { closers -= 1; continue; }
        if (/\b(?:quote|quote_spanned|parse_quote|parse_quote_spanned)\s*!\s*$/.test(text.slice(0, c))) return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Kotlin
// ---------------------------------------------------------------------------

/**
 * `TODO("… is not supported …")` — the stdlib's NotImplementedError used as
 * the deliberate throw for an option a platform does not offer (ktor
 * ktor-client-webrtc MediaDevices.kt: "Latency is not supported yet for
 * Android"; ktor-network DatagramSendChannelBase.kt: "doesn't support
 * [onSend]"). The message STATES the limitation. A bare `TODO()`, the IDE's
 * `TODO("Not yet implemented")`, or `TODO("implement later")` is a placeholder
 * and still fires.
 */
function isUnsupportedFeatureTodo(line, ctx) {
  const m = /^TODO\s*\(\s*"((?:[^"\\]|\\.)+)"\s*\)$/.exec(ctx.m[0]);
  if (!m) return false;
  return /\bunsupported\b|\bnot\s+supported\b|\b(?:does|do|did)(?:n't|\s+not)\s+support\b|\bnot\s+available\b/i.test(m[1]);
}

/**
 * Adapt an idiom proof `(line, ctx)` to the checker's hook shape
 * `(line, lines, index, match, content)` — the same leading arguments every
 * other `exempt` takes, so proofs from different batches are interchangeable.
 */
const withCtx = (fn) => (line, lines, index, m, content) => fn(line, { lines, index, col: m.index, content, m });

module.exports = {
  isPythonStartupFileExec: withCtx(isPythonStartupFileExec),
  isInteractivePromptEval: withCtx(isInteractivePromptEval),
  isInsideStringLiteral: withCtx(isInsideStringLiteral),
  isLiteralOnlyCommandWrapper: withCtx(isLiteralOnlyCommandWrapper),
  isInsideQuoteMacro: withCtx(isInsideQuoteMacro),
  isUnsupportedFeatureTodo: withCtx(isUnsupportedFeatureTodo),
};
