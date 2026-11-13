'use strict';
/**
 * ruby:system-interp — what an interpolated value in a shell command can be.
 *
 * The rule's shape (`system "…#{x}…"`, `` `…#{x}…` ``) says a string reaches a
 * shell. Whether it is a DEFECT depends on who controls the value. A shape
 * match with positive evidence that no request or user input can be the value
 * stays visible but drops to a warning (the engine's one convention for that:
 * a rule's `downgrade(line, content)` returns the reason). Everything else
 * keeps the rule's error: `params[:dir]`, a bare local, a method parameter —
 * provenance unknown is not provenance proven.
 *
 * Per interpolated expression, in order:
 *   numeric  `$$`, `Process.pid`, `Integer(..)`, `x.to_i/.size/.length/.count`,
 *            or a local the file assigns from fork, Process.fork or an integer
 *   escaped  the WHOLE expression is `Shellwords.escape(..)` / `.join(..)` or
 *            `x.shellescape` — metacharacters are neutralised whatever x is
 *   internal a constant (`BIN`, `Foo::PATH`), `Rails.root`, `__dir__`,
 *            `RbConfig.ruby`, `Gem.ruby`, `File.join(..)`/`Rails.root.join(..)`
 *            of only such atoms and string/symbol literals, or a helper call
 *            whose every argument is a symbol or string literal and whose
 *            name is not a request accessor (rails `executable(:diff)`)
 * A line downgrades only when EVERY interpolation on it is one of these.
 */

const TAINT_WORD = /(?<![\w.])(?:params|request|cookies|session|headers|ARGV|ENV|STDIN|gets|readline|readlines|argv)\b|\$stdin/;
const CONSTANT = /^(?:::)?[A-Z][A-Za-z0-9_]*(?:::[A-Z][A-Za-z0-9_]*)*$/;
const LITERAL = String.raw`(?::\w+|"[^"#\\\n]*"|'[^'\\\n]*')`;
const ATOM_SRC = String.raw`(?:(?:::)?[A-Z][A-Za-z0-9_]*(?:::[A-Z][A-Za-z0-9_]*)*|Rails\.root|__dir__|__FILE__|${LITERAL})`;
const ATOM = new RegExp(`^${ATOM_SRC}$`);
const JOIN_OF_ATOMS = new RegExp(`^(?:File\\.join|Rails\\.root\\.join|Pathname\\.new)\\(\\s*${ATOM_SRC}(?:\\s*,\\s*${ATOM_SRC})*\\s*\\)$`);
const LITERAL_ARG_HELPER = new RegExp(`^([a-z_]\\w*[?!]?)\\(\\s*${LITERAL}(?:\\s*,\\s*${LITERAL})*\\s*\\)$`);
const NUMERIC = /^(?:\$\$|\d+|Process\.pid|Integer\([^)]*\)|[\w.@$:[\]]+\.(?:to_i|size|length|count))$/;
const ESCAPED = /^(?:Shellwords\.(?:escape|shellescape|join)\((?:[^()]|\([^()]*\))*\)|[\w.@$:[\]()'"]+\.shellescape)$/;
const INTERNAL_FIXED = new Set(['Rails.root', '__dir__', '__FILE__', 'RbConfig.ruby', 'Gem.ruby']);

function isNumericLocal(id, content) {
  return new RegExp(
    `^\\s*${id}\\s*=\\s*(?:fork\\b|Process\\.(?:fork|spawn|pid)\\b|\\d+\\s*$|[^\\n]*\\.to_i\\s*$)`, 'm'
  ).test(content);
}

function isInternal(expr) {
  if (INTERNAL_FIXED.has(expr) || JOIN_OF_ATOMS.test(expr)) return true;
  if (CONSTANT.test(expr) || ATOM.test(expr)) return true;
  const helper = LITERAL_ARG_HELPER.exec(expr);
  return Boolean(helper) && !TAINT_WORD.test(helper[1]);
}

/** 'numeric' | 'escaped' | 'internal' for one interpolated expression, or null when its origin is not proven harmless. */
function classifyInterpolation(expr, content) {
  const e = expr.trim();
  if (NUMERIC.test(e) || (/^[a-z_]\w*$/.test(e) && isNumericLocal(e, content))) return 'numeric';
  if (ESCAPED.test(e)) return 'escaped';
  if (!TAINT_WORD.test(e) && isInternal(e)) return 'internal';
  return null;
}

/** The downgrade reason for a rule line, or null (keep the error). `line` is the raw source line. */
function shellInterpDowngrade(line, content) {
  const interps = [...line.matchAll(/#\{([^}]*)\}/g)].map((m) => m[1]);
  if (interps.length === 0) return null;
  const kinds = interps.map((expr) => classifyInterpolation(expr, content));
  if (kinds.includes(null)) return null;
  if (kinds.every((k) => k === 'numeric')) {
    return 'every interpolated value is a provable integer (pid/count), which cannot carry shell metacharacters';
  }
  return 'every interpolated value is numeric, shell-escaped or an internal constant/helper; no request input reaches the shell';
}

module.exports = { shellInterpDowngrade, classifyInterpolation };
