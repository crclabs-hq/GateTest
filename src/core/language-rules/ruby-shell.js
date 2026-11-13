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
 * (trailing `\`, `,`, `+`, an unclosed bracket or string) are gathered up to
 * STATEMENT_CAP lines and every `#{…}` across them is classified. A statement
 * whose end is not visible inside the cap, or that opens a heredoc, never
 * downgrades.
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
const FIXED_ATOMS = new Set(['Rails.root', '__dir__', '__FILE__', 'RbConfig.ruby', 'Gem.ruby']);
const BUILDERS = /^(?:File\.(?:join|expand_path|dirname|basename)|Pathname\.new|Rails\.root\.join|(?:::)?[A-Z][A-Za-z0-9_]*\.join)$/;
const ALLOWED_HELPERS = new Set(['executable']);
const NUMERIC = /^(?:\$\$|\d+|Process\.pid|Integer\([^)]*\)|[\w.@$:[\]]+\.(?:to_i|size|length|count))$/;
const SHELLWORDS = /^Shellwords\.(?:escape|shellescape|join)\((?:[^()]|\([^()]*\))*\)$/;
const SHELLESCAPE_CALL = /^[\w.@$:[\]()'"]+\.shellescape$/;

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

function constantInitialiser(name, content) {
  const last = name.split('::').pop();
  const m = new RegExp(`^\\s*${last}\\s*=\\s*(.*)$`, 'm').exec(content);
  return m ? m[1] : null;
}

/** `def name … end` defined in this file whose entire body is one proven atom (no parameter used). */
function definedHelperIsAtom(name, content, depth) {
  const lines = content.split('\n');
  const at = lines.findIndex((l) => new RegExp(`^\\s*def\\s+(?:self\\.)?${name}\\b`).test(l));
  if (at < 0) return false;
  const def = /^(\s*)def\s+\S+?\s*(?:\(([^)]*)\))?\s*(.*)$/.exec(lines[at]);
  const params = (def[2] || '').split(',').map((p) => p.trim().replace(/[=*&:].*$/, '')).filter(Boolean);
  const body = [];
  for (let i = at + 1; i < lines.length && body.length <= 3; i += 1) {
    const t = lines[i].trim();
    if (/^end\b/.test(t) && lines[i].search(/\S/) <= def[1].length) break;
    if (t && !t.startsWith('#')) body.push(t);
  }
  if (body.length !== 1 || params.some((p) => new RegExp(`\\b${p}\\b`).test(body[0]))) return false;
  return isAtom(body[0].replace(/^return\s+/, ''), content, depth + 1);
}

function isAtom(expr, content, depth = 0) {
  const e = expr.trim();
  if (depth > 3 || !e || isTainted(e)) return false;
  if (FIXED_ATOMS.has(e) || LITERAL_RE.test(e)) return true;
  if (CONST_RE.test(e)) {
    const init = constantInitialiser(e, content);
    return init === null || (!isTainted(init) && !/\b(?:ENV|ARGV)\b/.test(init));
  }
  const call = /^([\w:.]+[?!]?)\((.*)\)$/.exec(e);
  if (!call) return false;
  const args = splitArgs(call[2]);
  if (BUILDERS.test(call[1])) return args.length > 0 && args.every((a) => isAtom(a, content, depth + 1));
  const literalArgs = args.every((a) => LITERAL_RE.test(a));
  if (ALLOWED_HELPERS.has(call[1])) return literalArgs;
  return /^[a-z_]\w*[?!]?$/.test(call[1]) && literalArgs && definedHelperIsAtom(call[1], content, depth);
}

function isEscaped(e, content, before) {
  if (before === "'") return false;
  if (/def\s+(?:self\.)?shellescape\b|(?:module|class)\s+Shellwords\b/.test(content)) return false;
  return SHELLWORDS.test(e) || SHELLESCAPE_CALL.test(e);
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
 * null when its end is not visible within STATEMENT_CAP lines or it opens a heredoc.
 */
function statementLines(ctx) {
  const out = [];
  let depth = 0;
  let quotes = 0;
  for (let i = ctx.index; i < ctx.rawLines.length && out.length < STATEMENT_CAP; i += 1) {
    const raw = ctx.rawLines[i].replace(/\r$/, '');
    const masked = (ctx.maskedLines[i] || raw).replace(/\r$/, '');
    if (/<<[~-]?["'`A-Za-z_]/.test(masked)) return null;
    out.push({ raw, masked });
    depth += depthDelta(masked);
    quotes += (masked.match(/["`]/g) || []).length;
    if (depth <= 0 && quotes % 2 === 0 && !endsOpen(masked)) return out;
  }
  return null;
}

/** The downgrade reason for a rule match, or null (keep the error). `ctx` is the scan context of the matched line. */
function shellInterpDowngrade(line, content, ctx) {
  const stmt = ctx && ctx.rawLines ? statementLines(ctx) : [{ raw: line, masked: line }];
  if (!stmt) return null;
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

module.exports = { shellInterpDowngrade, classifyInterpolation, isTainted };
