'use strict';
/**
 * ruby:system-interp — what an interpolated value in a shell command can be.
 *
 * The rule's shape (`system "…#{x}…"`, `` `…#{x}…` ``) says a string reaches a
 * shell. Whether it is a DEFECT depends on who controls the value. A shape
 * match with POSITIVE evidence that no request or user input can be the value
 * stays visible but drops to a warning (the engine's one convention for that:
 * a rule's `downgrade(line, content, ctx)` returns the reason). Everything
 * else keeps the rule's error: `params[:dir]`, a bare local, a method
 * parameter, any helper not proven below — provenance unknown is not
 * provenance proven.
 *
 * The unit is the STATEMENT, not the physical line: continuation lines
 * (trailing `\`, `,`, `+`, an unclosed bracket) are gathered up to
 * STATEMENT_CAP lines and every `#{…}` across them is classified. A statement
 * whose end is not visible inside the cap never downgrades, and neither does
 * one with anything but the call left once its literals are removed (a heredoc
 * marker, a second argument, appended code).
 *
 * Per interpolated expression:
 *   numeric  `$$`, `Process.pid`, `Integer(..)`, `x.to_i/.size/.length/.count`,
 *            or a local the file assigns from fork, Process.fork or an integer
 *   escaped  the WHOLE expression is `Shellwords.escape/shellescape/join(..)`
 *            or `x.shellescape` — not inside single quotes (a `'` closes the
 *            quote the escape sits in), and not when the file defines its own
 *            `shellescape` / reopens Shellwords
 *   internal an atom: a string/symbol literal, `Rails.root`, `__dir__`,
 *            `__FILE__`, `RbConfig.ruby`, `Gem.ruby`; a constant whose same-file
 *            initialiser carries no request word; a path builder
 *            (`File.join`, `File.expand_path`, `File.dirname`, `File.basename`,
 *            `Pathname.new`, `Rails.root.join`, `CONST.join`) of atoms; the
 *            allow-listed framework helper `executable(<literals>)` (defined in
 *            railties base.rb, another file, so it is credited by NAME); or a
 *            helper DEFINED in this file whose whole body is one atom
 * Request-like words are matched per token (`user_params`, `fetchUserInput`).
 */

const STATEMENT_CAP = 10;
const TAINT_TOKENS = new Set([
  'params', 'param', 'input', 'user', 'request', 'req', 'argv', 'gets', 'stdin', 'env',
  'cookie', 'cookies', 'session', 'header', 'headers', 'query', 'body', 'form',
  'send', 'eval', 'readline', 'readlines',
]);
const LITERAL = String.raw`(?::\w+|"[^"#\\\n]*"|'[^'\\\n]*')`;
const LITERAL_RE = new RegExp(`^${LITERAL}$`);
const CONST_RE = /^(?:::)?[A-Z][A-Za-z0-9_]*(?:::[A-Z][A-Za-z0-9_]*)*$/;
const FIXED_ATOMS = new Set(['Rails.root', '__dir__', '__FILE__', 'RbConfig.ruby', 'Gem.ruby', 'File::NULL']);
const BUILDERS = /^(?:File\.(?:join|expand_path|dirname|basename)|Pathname\.new|Rails\.root\.join|(?:::)?[A-Z][A-Za-z0-9_]*\.join)$/;
const ALLOWED_HELPERS = new Set(['executable']);
const NUMERIC = /^(?:\$\$|\$PROCESS_ID|\$PID|\d+|Process\.p?pid|Integer\([^)]*\)|[\w.@$:[\]]+\.(?:to_i|size|length|count))$/;
const SHELLWORDS = /^Shellwords\.(?:escape|shellescape|join)\((?:[^()]|\([^()]*\))*\)$/;
const SHELLESCAPE_CALL = /^[\w.@$:[\]()'"]+\.shellescape$/;
const SHELLESCAPE_ARRAY_JOIN = /^[\w.@$:[\]()'"]+\.map\(&:shellescape\)\.join\(\s*(?:" "|' ')\s*\)$/;
const MULTI_ARG_LITERAL_RE = /^\s*(?:[A-Za-z_@$][\w.@$]*\s*=\s*|return\b\s+)?(?:Kernel\.)?(?:system|exec)\s*\(?\s*"[^"\n]*#\{[^"\n]*"\s*,\s*(?:"[^"#\\\n]*"|'[^'\\\n]*')(?:\s*,\s*(?:"[^"#\\\n]*"|'[^'\\\n]*'))*\s*\)?\s*$/;

/** True when an identifier-ish token of `text` (literals removed) names request or user input. */
function isTainted(text) {
  const bare = text.replace(/"[^"\n]*"|'[^'\n]*'|:\w+/g, ' ');
  const words = bare.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z0-9]+/g) || [];
  return words.some((w) => TAINT_TOKENS.has(w.toLowerCase()));
}

function isNumericLocal(id, content) {
  return new RegExp(
    `^\\s*${id}\\s*=\\s*(?:fork\\b|Process\\.(?:fork|spawn|pid)\\b|\\d+\\s*$|[^\\n]*\\.to_i\\s*$)`, 'm'
  ).test(content);
}

/** Top-level comma split of an argument list. */
function splitArgs(src) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of src) {
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth -= 1;
    if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/** Every assignment to constant `name` in the file as its right-hand side, or null when a mutating call touches it. */
function constantAssignments(name, content) {
  const last = name.split('::').pop();
  // Any mutating call disqualifies the constant, whatever its arguments: <<, +=,
  // an index assignment, the named mutators, and every bang method (`gsub!(`,
  // `gsub! "a"`). Predicates (`empty?`, `frozen?`) and other reads do not.
  const mutating = `<<|\\+=|\\[[^\\]\\n]*\\]\\s*(?:=(?![=~])|<<|\\+=)|\\.(?:(?:replace|concat|prepend|insert|clear|push|append|unshift)(?![\\w?!])|[a-z_]+!(?!\\w))`;
  if (new RegExp(`\\b${last}\\s*(?:${mutating})`).test(content)) return null;
  const re = new RegExp(`^\\s*(?:[A-Z]\\w*::)*${last}\\s*(?:\\|\\|)?=(?![=~])\\s*(.*)$`, 'gm');
  return [...content.matchAll(re)].map((m) => m[1]);
}

/** Every `def`, `def self.`, endless def, define_method or alias of `name` in the file: { at, endless } or 'dynamic'. */
function definitionsOf(name, content) {
  const lines = content.split('\n');
  const defs = [];
  const def = new RegExp(`^(\\s*)def\\s+(?:self\\.)?${name}\\b\\s*(?:\\(([^)]*)\\))?\\s*(.*)$`);
  const dynamic = new RegExp(`define_method\\s*\\(?\\s*[:"']${name}\\b|alias_method\\s+[:"']${name}\\b|\\balias\\s+:?${name}\\b|(?:attr_\\w+|delegate)\\b[^\\n]*:${name}\\b`);
  for (let i = 0; i < lines.length; i += 1) {
    if (dynamic.test(lines[i])) return 'dynamic';
    const m = def.exec(lines[i]);
    if (m) defs.push({ at: i, indent: m[1].length, rest: m[3].trim() });
  }
  return defs;
}

/** The single expression a definition returns, or null (several statements, a block, no body). */
function definitionBody(d, lines) {
  if (d.rest.startsWith('=')) return d.rest.slice(1).trim();
  if (d.rest && !d.rest.startsWith('#') && !d.rest.startsWith(';')) return null;
  const body = [];
  for (let i = d.at + 1; i < lines.length && body.length <= 3; i += 1) {
    const t = lines[i].trim();
    if (/^end\b/.test(t) && lines[i].search(/\S/) <= d.indent) return body.length === 1 ? body[0].replace(/^return\s+/, '') : null;
    if (t && !t.startsWith('#')) body.push(t);
  }
  return null;
}

/** The file defines `name`; EVERY definition must return one proven atom (the helper body is judged, the allow-list never applies). */
function definedHelperIsAtom(name, content, depth) {
  const defs = definitionsOf(name, content);
  if (defs === 'dynamic' || defs.length === 0) return false;
  const lines = content.split('\n');
  return defs.every((d) => {
    const body = definitionBody(d, lines);
    return body !== null && isAtom(body, content, depth + 1);
  });
}

function constantIsAtom(e, content) {
  const rhs = constantAssignments(e, content);
  return rhs === null ? false : rhs.every((r) => !isTainted(r) && !/\b(?:ENV|ARGV)\b/.test(r));
}

function isAtom(expr, content, depth = 0) {
  const e = expr.trim();
  if (depth > 3 || !e || isTainted(e)) return false;
  if (FIXED_ATOMS.has(e) || LITERAL_RE.test(e)) return true;
  if (CONST_RE.test(e)) return constantIsAtom(e, content);
  const call = /^([\w:.]+[?!]?)\((.*)\)$/.exec(e);
  if (!call) return false;
  const args = splitArgs(call[2]);
  if (BUILDERS.test(call[1])) return args.length > 0 && args.every((a) => isAtom(a, content, depth + 1));
  if (!/^[a-z_]\w*[?!]?$/.test(call[1])) return false;
  const literalArgs = args.every((a) => LITERAL_RE.test(a));
  // An in-file definition always wins over the allow-list.
  if (definitionsOf(call[1], content) !== 'dynamic' && definitionsOf(call[1], content).length === 0) {
    return ALLOWED_HELPERS.has(call[1]) && literalArgs;
  }
  return literalArgs && definedHelperIsAtom(call[1], content, depth);
}

function isEscaped(e, content, before) {
  if (before === "'") return false;
  if (/def\s+(?:self\.)?shellescape\b|(?:module|class)\s+Shellwords\b/.test(content)) return false;
  return SHELLWORDS.test(e) || SHELLESCAPE_CALL.test(e) || SHELLESCAPE_ARRAY_JOIN.test(e);
}

/** 'numeric' | 'escaped' | 'internal' for one interpolated expression, or null when its origin is not proven harmless. */
function classifyInterpolation(expr, content, before = '') {
  const e = expr.trim();
  if (NUMERIC.test(e) || (/^[a-z_]\w*$/.test(e) && isNumericLocal(e, content))) return 'numeric';
  if (isEscaped(e, content, before)) return 'escaped';
  return isAtom(e, content) ? 'internal' : null;
}

/** Does a masked line leave its statement open (operator tail, backslash)? */
function endsOpen(masked) {
  const t = masked.replace(/\s+$/, '');
  return /\\$/.test(t) || /(?:[+\-*/,.|&=<>]|&&|\|\|)$/.test(t);
}

function depthDelta(masked) {
  let d = 0;
  for (const ch of masked) {
    if ('([{'.includes(ch)) d += 1;
    else if (')]}'.includes(ch)) d -= 1;
  }
  return d;
}

/**
 * The lines of the statement that starts at ctx.index, as [{raw, masked}], or
 * null when its end is not visible within STATEMENT_CAP lines.
 */
function statementLines(ctx) {
  const out = [];
  let depth = 0;
  for (let i = ctx.index; i < ctx.rawLines.length && out.length < STATEMENT_CAP; i += 1) {
    const raw = ctx.rawLines[i].replace(/\r$/, '');
    const masked = (ctx.maskedLines[i] || raw).replace(/\r$/, '');
    out.push({ raw, masked });
    depth += depthDelta(masked);
    if (depth <= 0 && !endsOpen(masked)) return out;
  }
  return null;
}

/**
 * What is left of the statement once its string literals and `#{…}` bodies are
 * removed must be the call itself and nothing else: an optional `lhs =` or
 * `return`, `system` / `exec` / `Kernel.exec`, parentheses, `+` joins between
 * literals and line-continuation backslashes. Any other token (`params[:x]` after
 * a `+`, `.concat(..)`, `% x`, `<< x`, a second argument, an options hash, a
 * trailing `if`) is code whose value the interpolation check never saw.
 */
function onlyTheCallRemains(statement) {
  const rest = statement
    .replace(/#\{[^}]*\}/g, '')
    .replace(/`[^`]*`(?:\.(?:chomp|strip|rstrip|lstrip|to_s|to_i|empty\?|downcase|upcase)(?:\(\s*\))?)*/g, '')
    .replace(/"[^"]*"|'[^']*'/g, '')
    .replace(/^\s*(?:[A-Za-z_@$][\w.@$]*\s*=\s*|return\b)?/, '')
    .replace(/(?:Kernel\.)?(?:system|exec)\b/, '');
  return /^[\s()+\\]*$/.test(rest);
}

/** The downgrade reason for a rule match, or null (keep the error). `ctx` is the scan context of the matched line. */
function shellInterpDowngrade(line, content, ctx) {
  const stmt = ctx && ctx.rawLines ? statementLines(ctx) : [{ raw: line, masked: line }];
  if (!stmt) return null;
  if (stmt.length === 1 && MULTI_ARG_LITERAL_RE.test(stmt[0].raw)) {
    const interps = [...stmt[0].masked.matchAll(/#\{([^}]*)\}/g)].map((m) => m[1]);
    if (interps.length > 0 && interps.every((e) => !isTainted(e))) {
      return 'multi-argument system/exec with literal arguments invokes execve directly without a shell';
    }
  }
  if (!onlyTheCallRemains(stmt.map((l) => l.masked).join('\n'))) return null;
  const kinds = [];
  for (const { raw, masked } of stmt) {
    for (const m of masked.matchAll(/#\{([^}]*)\}/g)) {
      kinds.push(classifyInterpolation(m[1], content, raw[m.index - 1] || ''));
    }
  }
  if (kinds.length === 0 || kinds.includes(null)) return null;
  if (kinds.every((k) => k === 'numeric')) {
    return 'every interpolated value is a provable integer (pid/count), which cannot carry shell metacharacters';
  }
  return 'every interpolated value is numeric, shell-escaped or an internal constant/helper; no request input reaches the shell';
}

/** True when a matched Ruby eval line is a method definition or alias declaration, not a call. */
const isRubyEvalDecl = (ctx) => /^\s*(?:def\s+(?:self\.)?|alias\s+)(?:instance_|class_|module_)?eval\b/.test(ctx.masked);

/** True when bare `eval(...)` is shadowed by a same-file `def eval` instance method. */
const isShadowedRubyEval = (line, _lines, _i, match, content) => Boolean(match && /^eval\b/.test(match[0]) && !/::\s*$/.test(line.slice(0, match.index)) && /^\s*def\s+eval\b/m.test(content));

module.exports = { shellInterpDowngrade, classifyInterpolation, isTainted, isRubyEvalDecl, isShadowedRubyEval };
