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

const { stripLineLiterals, stripPythonStringsAndComments, maskSource, splitTopLevel } = require('./source-strip');

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------------------------------------------------------------------------
// Python
// ---------------------------------------------------------------------------

let maskedCache = { content: null, lines: null };
/** The file's lines with strings and comments blanked (offset-preserving). */
function pyMaskedLines(content) {
  if (maskedCache.content !== content) {
    maskedCache = { content, lines: stripPythonStringsAndComments(content).split('\n') };
  }
  return maskedCache.lines;
}

const indentOf = (text) => /^\s*/.exec(text)[0].length;

/**
 * The function body the matched line sits in: from its nearest enclosing
 * `def` (indented less than the line) to the line before the next line at or
 * above the def's indent. No enclosing def -> the whole file.
 */
function pyScope(masked, index) {
  const lineIndent = indentOf(masked[index]);
  for (let i = index; i >= 0; i -= 1) {
    const d = /^(\s*)(?:async\s+)?def\s+\w+/.exec(masked[i]);
    if (!d || d[1].length >= lineIndent) continue;
    let end = masked.length - 1;
    for (let j = i + 1; j < masked.length; j += 1) {
      if (masked[j].trim() && indentOf(masked[j]) <= d[1].length) { end = j - 1; break; }
    }
    return { start: i, end, defLine: i };
  }
  return { start: 0, end: masked.length - 1, defLine: -1 };
}

/** Parameter names of the scope's def, and the index of its last header line. */
function pyParams(masked, scope) {
  if (scope.defLine < 0) return { names: new Set(), headerEnd: -1 };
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

/** Text of `line` with everything inside brackets blanked, to find top-level `=`. */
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
 * comprehension), `with`/`except`/`import ... as`, `import`, `def`/`class`,
 * `global`/`nonlocal`, `del`, and a parameter of the enclosing def (reported
 * as the def line). The proofs below require their variable to have exactly
 * ONE binding, so every form a reviewer could slip a second value in through
 * must be seen here; over-reporting only withholds an exemption.
 */
function pyBindingSites(masked, scope, name) {
  const id = escapeRe(name);
  const word = new RegExp(`(?<![.\\w])${id}(?!\\w)`);
  const sites = [];
  const { names, headerEnd } = pyParams(masked, scope);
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
      const ops = [...flat.matchAll(ASSIGN_OP_RE)];
      let from = 0;
      for (const op of ops) {
        if (word.test(text.slice(from, op.index))) { binds = true; break; }
        from = op.index + op[0].length;
      }
    }
    if (binds) sites.push(i);
  }
  return sites;
}

const PYTHONSTARTUP_GET_RE = /os\.(?:environ\.get|getenv)\(\s*["']PYTHONSTARTUP["']\s*\)/;

/** Is the single binding of `name` at line `site` an environ read of PYTHONSTARTUP? */
function bindsPythonStartup(lines, site, name) {
  const id = escapeRe(name);
  const raw = lines[site].replace(/\r$/, '');
  const assign = new RegExp(`^\\s*${id}\\s*=\\s*(?:os\\.(?:environ\\.get|getenv)\\(\\s*["']PYTHONSTARTUP["']\\s*\\)|os\\.environ\\[\\s*["']PYTHONSTARTUP["']\\s*\\])\\s*$`);
  if (assign.test(raw)) return true;
  if (!new RegExp(`^\\s*for\\s+${id}\\s+in\\b`).test(raw)) return false;
  let end = site;
  while (end < lines.length - 1 && end < site + 8 && !/:\s*$/.test(lines[end].replace(/\s*#.*$/, '').replace(/\r$/, ''))) end += 1;
  const header = lines.slice(site, end + 1).join(' ');
  let iterable = header.slice(header.search(/\sin\s/) + 3);
  if (!PYTHONSTARTUP_GET_RE.test(iterable)) return false;
  iterable = iterable
    .replace(new RegExp(PYTHONSTARTUP_GET_RE.source, 'g'), '')
    .replace(/os\.path\.expanduser\(\s*["'][^"'\\]*["']\s*\)/g, '')
    .replace(/\b(?:OrderedSet|set|list|tuple)\b/g, '');
  return /^[\s,()[\]:]*$/.test(iterable);
}

/**
 * `eval(compile(f.read(), startup, "exec"), ns)` where `startup` is the
 * PYTHONSTARTUP file — what the stock interpreter does with that variable
 * (flask/cli.py `flask shell`, django/core/management/commands/shell.py).
 * The operator chose to run their own startup script in their own shell.
 *
 * Proven, for the call AT the matched column (not anywhere on the line):
 *   - the filename is a name whose ONLY binding in the function is the
 *     PYTHONSTARTUP environ read (or a loop over a list made only of it and
 *     literal paths) — augmented, tuple, `with ... as`, parameter, global,
 *     walrus or any other second binding withholds the exemption;
 *   - the source is `<handle>.read()` or a name whose only binding is
 *     `<handle> .read()`, and the handle's only binding is
 *     `open(<that filename>)` — so no expression other than the file the
 *     operator named can reach compile().
 */
function isPythonStartupFileExec(line, ctx) {
  const m = /^(?:eval|exec)\s*\(\s*compile\s*\(\s*(\w+(?:\.read\(\s*\))?)\s*,\s*(\w+)\s*,\s*["']exec["']\s*\)/.exec(line.slice(ctx.col));
  if (!m) return false;
  const masked = pyMaskedLines(ctx.content);
  const scope = pyScope(masked, ctx.index);
  const only = (name) => { const s = pyBindingSites(masked, scope, name); return s.length === 1 ? s[0] : -1; };
  const filename = m[2];
  const fSite = only(filename);
  if (fSite < 0 || !bindsPythonStartup(ctx.lines, fSite, filename)) return false;
  let handle;
  if (m[1].endsWith(')')) {
    handle = m[1].replace(/\.read\(\s*\)$/, '');
  } else {
    const sSite = only(m[1]);
    const s = sSite < 0 ? null : new RegExp(`^\\s*${escapeRe(m[1])}\\s*=\\s*(\\w+)\\.read\\(\\s*\\)\\s*$`).exec(masked[sSite]);
    if (!s) return false;
    handle = s[1];
  }
  if (handle === filename) return false;
  const hSite = only(handle);
  if (hSite < 0) return false;
  const h = escapeRe(handle);
  const f = escapeRe(filename);
  const opened = `open\\(\\s*${f}\\s*(?:,[^()]*)?\\)`;
  return new RegExp(`^\\s*with\\s+${opened}\\s+as\\s+${h}\\s*:|^\\s*${h}\\s*=\\s*${opened}\\s*$`).test(masked[hSite]);
}

/**
 * `code = input()` … `eval(code, {}, {...})` — what the operator typed at an
 * interactive terminal prompt (django/db/migrations/questioner.py,
 * `_ask_default`). `input()` reads the process's own stdin; nobody remote is
 * on the other end of it.
 *
 * Proven, for the call at the matched column: the evaluated argument is a
 * bare name that is not a parameter and whose bindings in the enclosing
 * function are ALL either `name = input(...)` (at least one) or a copy of a
 * parameter (`if not code and default: code = default`). Any other binding
 * form — augmented, tuple, `with ... as`, `for`, walrus — withholds it.
 */
function isInteractivePromptEval(line, ctx) {
  const m = /^eval\s*\(\s*([A-Za-z_]\w*)\s*[,)]/.exec(line.slice(ctx.col));
  if (!m) return false;
  const masked = pyMaskedLines(ctx.content);
  const scope = pyScope(masked, ctx.index);
  if (scope.defLine < 0) return false;
  const name = m[1];
  const { names } = pyParams(masked, scope);
  if (names.has(name)) return false;
  const sites = pyBindingSites(masked, scope, name);
  const plain = new RegExp(`^\\s*${escapeRe(name)}\\s*=(?!=)\\s*(.*?)\\s*$`);
  let fromInput = 0;
  for (const site of sites) {
    const a = plain.exec(masked[site]);
    if (!a) return false;
    if (/^input\s*\([^()]*\)$/.test(a[1])) fromInput += 1;
    else if (!(/^[A-Za-z_]\w*$/.test(a[1]) && names.has(a[1]))) return false;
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

/** Index of the bracket closing the one opened at `open` in `masked`, or -1. */
function closingBracket(masked, open) {
  let depth = 0;
  for (let k = open; k < masked.length; k += 1) {
    if ('([{'.includes(masked[k])) depth += 1;
    else if (')]}'.includes(masked[k]) && --depth === 0) return k;
  }
  return -1;
}

/**
 * Does no file of the repo declare a `var_export` function or import one
 * (`use function Foo\\var_export;`, `use function x as var_export;`,
 * grouped `use function A\\{ x as var_export }`)? Read through the run's
 * repo view; no view, or one that could not read everything, answers no.
 * EVERY text file that mentions var_export is read, whatever its extension:
 * Drupal keeps PHP in .module/.install/.theme/.profile/.engine, CakePHP in
 * .ctp (review of #6980 round 2, php9) — a non-PHP mention only costs the
 * exemption. Cached on the repo object.
 */
function noLocalVarExport(repo) {
  if (!repo || typeof repo.texts !== 'function') return false;
  if (repo._phpNoVarExport !== undefined) return repo._phpNoVarExport;
  const { sources, blind } = repo.texts();
  repo._phpNoVarExport = !blind && !sources.some((src) => /var_export/i.test(src.text) && declaresVarExport(src.text));
  return repo._phpNoVarExport;
}

/**
 * `text` with every PHP comment (`/* … *\/`, `//`, `#` but not a `#[`
 * attribute; a line comment ends at a newline or `?>`) replaced by one
 * space. Single- and double-quoted strings and heredoc/nowdoc bodies are
 * kept as written and skipped, so a `#` or `/*` inside one starts no
 * comment. One linear pass; an unterminated string or comment runs to the
 * end of the text. With `strings: false` quotes and heredocs are not
 * special — a string-blind strip that can over-strip but never hides a
 * comment behind an apostrophe in inline HTML (`<p>Don't</p>` before
 * `<?php`, review of #6980 round 4, php16/php20).
 */
function stripPhpComments(text, { strings = true } = {}) {
  let out = '';
  let from = 0;
  let k = 0;
  const n = text.length;
  while (k < n) {
    const ch = text[k];
    if (strings && (ch === "'" || ch === '"')) {
      k += 1;
      while (k < n && text[k] !== ch) k += text[k] === '\\' ? 2 : 1;
      k += 1;
      continue;
    }
    if (strings && ch === '<' && text.startsWith('<<<', k)) {
      const head = /^<<<[ \t]*(['"]?)([A-Za-z_]\w*)\1\r?\n/.exec(text.slice(k, k + 200));
      if (head) {
        const endRe = new RegExp(`\\n[ \\t]*${head[2]}\\b`, 'g');
        endRe.lastIndex = k + head[0].length - 1;
        const m = endRe.exec(text);
        k = m ? m.index + m[0].length : n;
        continue;
      }
    }
    let end = -1;
    if (ch === '/' && text[k + 1] === '*') {
      const close = text.indexOf('*/', k + 2);
      end = close === -1 ? n : close + 2;
    } else if ((ch === '#' && text[k + 1] !== '[') || (ch === '/' && text[k + 1] === '/')) {
      end = k + 1;
      while (end < n && text[end] !== '\n' && !(text[end] === '?' && text[end + 1] === '>')) end += 1;
    }
    if (end === -1) { k += 1; continue; }
    out += `${text.slice(from, k)} `;
    from = end;
    k = end;
  }
  return out + text.slice(from);
}

/**
 * Is a `var_export` in `text` declared as a function? Every comment of the
 * file is stripped first (`stripPhpComments`, string- and heredoc-aware),
 * then `function`, an optional `&` and `var_export(` must meet with only
 * whitespace between: `function /* any length *\/ var_export(` is a
 * declaration (php10; php13, a comment longer than the old 300-character
 * window, review of #6980 round 3). The raw text and a string-blind strip
 * are matched the same way too: the string-aware pass starts in PHP mode,
 * so an apostrophe in inline HTML opens a "string" (php16/php20, round 4);
 * the string-blind pass reads through that. Each extra reading can only
 * add a declaration. Linear. Any doubt answers yes.
 */
function declaresVarExport(text) {
  if (/\buse\s+function\b[^;]*\bvar_export\b/i.test(text)) return true;
  const DECL_RE = /\bfunction\s*(?:&\s*)?var_export\s*\(/i;
  return DECL_RE.test(text) || DECL_RE.test(stripPhpComments(text)) || DECL_RE.test(stripPhpComments(text, { strings: false }));
}

/**
 * laravel Foundation/Console/ConfigCacheCommand.php:75 —
 * `eval(var_export($value, true).';');`, a serialisability probe over the
 * app's own config values (verdict #68, 2026-10-24).
 *
 * `var_export($v, true)` RETURNS PHP source that PHP itself generated from an
 * in-process value: string contents are escaped inside single quotes, array
 * keys likewise, numbers are numerals, and an object is rebuilt through its
 * own class's `__set_state` (an enum through its case, stdClass through an
 * `(object)` cast). Nothing in that text came from the value's bytes as code,
 * so evaluating it runs no code the value could choose — whatever the value
 * is, user input included. That is a statement about PHP's serialiser, not
 * about where the value came from.
 *
 * Proven, for the eval at the matched column: its whole argument is one call
 * to the global `var_export` (`\var_export`, or bare when no PHP file of the
 * repo declares or imports its own `var_export`; never a method) with
 * exactly two arguments, the second the literal `true`, optionally
 * concatenated with ONE string literal holding only `;` and whitespace.
 * Anything else — a second operand, a prefix, a method named var_export, a
 * one-argument var_export, a call that does not close on the line — fires.
 */
function isVarExportRoundTrip(line, ctx) {
  const masked = stripLineLiterals(line);
  const call = /^eval\s*\(/.exec(masked.slice(ctx.col));
  if (!call) return false;
  const open = ctx.col + call[0].length - 1;
  const close = closingBracket(masked, open);
  if (close === -1) return false;
  const lead = masked.slice(open + 1, close).search(/\S/);
  if (lead === -1) return false;
  const argAt = open + 1 + lead;
  const ve = /^\\?var_export\s*\(/.exec(masked.slice(argAt, close));
  if (!ve) return false;
  // An unqualified call resolves to the CURRENT namespace's var_export first
  // (review of #6980: `namespace App; function var_export($v,$r){return $v;}`
  // turns the "round trip" into eval of input). Bare is accepted only when
  // no PHP file of the repo declares or imports a var_export of its own.
  if (!ve[0].startsWith('\\') && !noLocalVarExport(ctx.repo)) return false;
  const veOpen = argAt + ve[0].length - 1;
  const veClose = closingBracket(masked, veOpen);
  if (veClose === -1 || veClose > close) return false;
  const args = splitTopLevel(masked.slice(veOpen + 1, veClose), ',');
  if (args.length !== 2 || !args[0].trim()) return false;
  if (!/^true$/i.test(line.slice(veClose - args[1].length, veClose).trim())) return false;
  const tail = line.slice(veClose + 1, close).trim();
  return tail === '' || /^\.\s*(['"])[\s;]*;[\s;]*\1$/.test(tail);
}

// ---------------------------------------------------------------------------
// Ruby
// ---------------------------------------------------------------------------

/**
 * The visibility in force at the `def` on line `defIndex`: the last bare
 * `private` / `protected` / `public` BEFORE it that sits at the def's own
 * indent (the same body level) inside its enclosing class or module — never
 * a keyword from a sibling class, and never one inside a nested class (that
 * body is indented deeper). No enclosing class: the file's top level.
 */
function rubyVisibilityAt(lines, defIndex) {
  const defIndent = indentOf(lines[defIndex]);
  let from = 0;
  let classIndent = -1;
  for (let i = defIndex - 1; i >= 0; i -= 1) {
    const c = /^(\s*)(?:class|module)\b/.exec(lines[i]);
    if (c && c[1].length < defIndent) { from = i + 1; classIndent = c[1].length; break; }
  }
  // A keyword aligned with the defs (`private` then defs at the same indent) or
  // outdented to the class keyword (Rails style: `private` under `class`).
  const keywordIndents = new Set([defIndent, classIndent]);
  let visibility = 'public';
  let nested = -1; // indent of a nested class/module whose body we are skipping
  for (let i = from; i < defIndex; i += 1) {
    const text = lines[i];
    if (nested >= 0) {
      if (new RegExp(`^\\s{${nested}}end\\b`).test(text) && indentOf(text) === nested) nested = -1;
      continue;
    }
    const n = /^(\s*)(?:class|module)\b/.exec(text);
    if (n && n[1].length >= defIndent) { nested = n[1].length; continue; }
    const v = /^(\s*)(private|protected|public)\s*(?:#.*)?$/.exec(text);
    if (v && keywordIndents.has(v[1].length)) visibility = v[2];
  }
  return visibility;
}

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
  const m = /^[=(,]\s*`\s*#\{\s*([a-z_]\w*)\s*\}\s*`$/.exec(ctx.m[0].trim());
  if (!m) return false;
  const name = m[1];
  let def = null;
  let defIndex = -1;
  for (let i = ctx.index; i >= 0; i -= 1) {
    const d = /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[?!]?)\s*(?:\(([^)]*)\))?/.exec(ctx.lines[i]);
    if (d) { def = d; defIndex = i; break; }
  }
  if (!def) return false;
  const defIndent = indentOf(ctx.lines[defIndex]);
  // The matched line must be INSIDE that def, not at class-body level after it.
  for (let i = defIndex + 1; i <= ctx.index; i += 1) {
    if (ctx.lines[i].trim() && indentOf(ctx.lines[i]) <= defIndent) return false;
  }
  const params = positionalParams(def[2] || '');
  if (params[0] !== name) return false;
  if (rubyVisibilityAt(ctx.lines, defIndex) === 'public') return false;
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

let rustCache = { content: null, lines: null };
/**
 * The file's lines with strings, char literals and comments (line AND block,
 * spanning lines) blanked — the one definition, src/core/source-strip.js.
 * Rust lifetimes (`'a`) are not char literals; the tick is blanked first so
 * the stripper does not read the rest of the line as a string.
 */
function rustMaskedLines(content) {
  if (rustCache.content !== content) {
    const unticked = content.replace(/'(?=[A-Za-z_]\w*(?![\w']))/g, ' ');
    rustCache = { content, lines: maskSource(unticked, 'lib.rs').split('\n') };
  }
  return rustCache.lines;
}

/**
 * True when the match sits inside the body of a `quote! { … }` family macro:
 * tokens emitted into the USER's generated code, not executed by this crate
 * (axum-macros from_request/mod.rs emits `::std::unimplemented!()` into the
 * derived impl on purpose). Walks outward through unmatched brackets — on the
 * masked text, so a brace or `quote! {` inside a string, char literal or any
 * comment opens nothing — and asks of each whether a `quote!` /
 * `quote_spanned!` / `parse_quote!` opened it.
 */
function isInsideQuoteMacro(line, ctx) {
  const masked = rustMaskedLines(ctx.content);
  let closers = 0;
  for (let i = ctx.index; i >= 0; i -= 1) {
    const text = i === ctx.index ? masked[i].slice(0, ctx.col) : masked[i];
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
  if (/\bunsupported\b|\bnot\s+supported\b|\b(?:does|do|did)(?:n't|\s+not)\s+support\b|\bnot\s+available\b/i.test(m[1])) return true;
  return isOtherPlatformActualStub(m[1], ctx);
}

// Kotlin Multiplatform target families. A source-set name (`jvm`, `jsMain`,
// `web`, `nonJvm`, `jvmAndPosix`, ktor's `<module>/<set>/src` or the Gradle
// `src/<set>Main/kotlin` layout) and a platform named in prose both map here.
const KMP_FAMILIES = ['jvm', 'android', 'js', 'wasm', 'native'];
const KMP_ATOMS = [
  [/^(?:jvm|java)$/, ['jvm']],
  [/^android$/, ['android']],
  [/^(?:js|javascript|browser|node(?:\.?js)?)$/, ['js']],
  [/^(?:wasm|wasmjs|wasmwasi|webassembly)$/, ['wasm']],
  [/^web$/, ['js', 'wasm']],
  [/^(?:native|posix|nix|unix|darwin|apple|ios|macos|tvos|watchos|linux|mingw|windows)(?:x64|x86|arm64|arm32|simulatorarm64)?$/, ['native']],
  [/^androidnative(?:x64|x86|arm64|arm32)?$/, ['native']],
];

/** The target families a source-set or platform name covers, or null when it is not one. */
function kmpFamilies(name) {
  const n = String(name).toLowerCase();
  if (n === 'common') return new Set(KMP_FAMILIES);
  if (/^non[a-z]/.test(n)) {
    const excluded = kmpFamilies(n.slice(3));
    return excluded ? new Set(KMP_FAMILIES.filter((f) => !excluded.has(f))) : null;
  }
  const parts = String(name).split(/And(?=[A-Z])/);
  if (parts.length > 1) {
    const sets = parts.map(kmpFamilies);
    return sets.every(Boolean) ? new Set(sets.flatMap((x) => [...x])) : null;
  }
  for (const [re, fam] of KMP_ATOMS) if (re.test(n)) return new Set(fam);
  return null;
}

/**
 * The source set a Kotlin file belongs to, from its repo-relative path: the
 * Gradle `src/<set>Main/` segment, else the segment right before a `src/`
 * (ktor's `<module>/<set>/src/` layout). Null when neither names a set.
 */
function kotlinSourceSet(relPath) {
  const segs = String(relPath || '').split('/');
  const main = segs.find((s) => /^[a-z]\w*Main$/.test(s));
  if (main) return main.slice(0, -'Main'.length);
  const at = segs.indexOf('src');
  return at > 0 ? segs[at - 1] : null;
}

/**
 * ktor ktor-server-sessions/web/src/.../SessionDeferral.web.kt:11-12
 * (verdict #48, 2026-10-24):
 *
 *     internal actual fun isDeferredSessionsEnabled(): Boolean = false
 *     internal actual fun createDeferredSession(...): StatefulSession =
 *         TODO("Deferred session retrieval is currently only available for JVM")
 *
 * The platform implementation of an `expect` declaration, on a target the
 * feature does not exist on, saying so. Proven only when ALL hold:
 *   - the message says "only available / supported / implemented (for|on|in)
 *     <platform>" and that platform is a known target family, and does not
 *     also admit it is unfinished ("later", "yet", "for now", "implement");
 *   - the nearest declaration above the TODO (within the statement's lines)
 *     carries the `actual` modifier — a platform implementation, not
 *     ordinary code;
 *   - the file's source set is known, is not `common`, and covers NONE of
 *     the named platform's families (a JVM source set saying "only on JVM"
 *     is a contradiction, so it fires).
 * Anything unreadable answers false and the rule fires.
 */
function isOtherPlatformActualStub(message, ctx) {
  // A message that admits the stub is unfinished is a placeholder, whatever
  // platform it names: "only available for JVM for now, implement for JS
  // later" (review of #6980).
  if (/\b(?:later|yet|for\s+now|implement|unimplemented|not\s+implemented|todo|fixme|temporar(?:y|ily))\b/i.test(message)) return false;
  const said = /\bonly\s+(?:available|supported|implemented)\s+(?:for|on|in)\s+(?:the\s+)?([A-Za-z][\w.]*?)(?:\s+(?:platform|target)s?)?(?:[\s.,;:!)]|$)/i.exec(message);
  if (!said) return false;
  const named = kmpFamilies(said[1]);
  if (!named) return false;
  const set = kotlinSourceSet(ctx.relPath);
  if (!set) return false;
  const covered = kmpFamilies(set);
  if (!covered || covered.size === KMP_FAMILIES.length) return false;
  if ([...named].some((f) => covered.has(f))) return false;
  const head = ctx.lines[ctx.index].slice(Math.max(0, ctx.col - 500), ctx.col);
  for (let i = ctx.index, text = head; i >= 0 && i > ctx.index - 4; i -= 1, text = (ctx.lines[i] || '').slice(0, 500)) {
    if (i < ctx.index && /[;{}]\s*$/.test(text)) return false;
    const decl = /(?:^|\s)((?:[a-z]+\s+)*)(?:fun|val|var)\s/.exec(text);
    if (decl) return /\bactual\b/.test(decl[1]);
  }
  return false;
}

/**
 * Adapt an idiom proof `(line, ctx)` to the checker's hook shape
 * `(line, lines, index, match, content, relPath, repo)` — the same leading arguments every
 * other `exempt` takes, so proofs from different batches are interchangeable.
 */
const withCtx = (fn) => (line, lines, index, m, content, relPath, repo) => fn(line, { lines, index, col: m.index, content, m, relPath, repo });

module.exports = {
  // The Python scope readers, for proofs kept in their own modules
  // (src/core/operator-cli-python.js).
  pythonScope: { pyMaskedLines, pyScope, pyParams, pyBindingSites },
  isPythonStartupFileExec: withCtx(isPythonStartupFileExec),
  isInteractivePromptEval: withCtx(isInteractivePromptEval),
  isInsideStringLiteral: withCtx(isInsideStringLiteral),
  isVarExportRoundTrip: withCtx(isVarExportRoundTrip),
  isLiteralOnlyCommandWrapper: withCtx(isLiteralOnlyCommandWrapper),
  isInsideQuoteMacro: withCtx(isInsideQuoteMacro),
  isUnsupportedFeatureTodo: withCtx(isUnsupportedFeatureTodo),
};
