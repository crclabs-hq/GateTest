'use strict';
/**
 * ruby:system-interp — what an interpolated value in a shell command can be.
 * (Also ruby:eval helpers at the end: declaration, shadowing, and the
 * fail-closed source-file loader downgrade.)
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

// ─────────────────────────────────────────────────────────────────────────────
// ruby:eval — source-file loader idiom (`instance_eval(File.read(p), p.to_s)`).
// Evaluates a Ruby source FILE as itself (Kernel#load semantics with receiver).
// Downgrades to warning only with positive, fail-closed proof across the
// statement and its entire enclosing `def ... end` method.

const READ_CALL = /^(?:File|IO)\.(?:read|binread)\(\s*([a-z_]\w*)\s*\)$/;
const EVAL_CALL_RE = /(?<![.\w])(?<!(?<!:):)(instance_|class_|module_)?eval\s*\(/;
const EVAL_TOKEN_G = /(?<![.\w])(?<!(?<!:):)(?:instance_|class_|module_)?eval\b/g;
const CALL_PREFIX_OK = /^\s*(?:(?:[A-Za-z_@$][\w.@$]*\s*=\s*|return\s+))?(?:(?:Kernel)?::)?$/;
const RAW_SOURCES = /\bENV\b|\bARGV\b|\$stdin\b|\bSTDIN\b|\bgets\b|\bNet::HTTP\b|\bURI\.open\b/;
const INTERPOLATION = /#\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g;
const DEF_LINE_RE = /^(\s*)def\s+(?:self\.)?[\w?!=]+\s*(?:\(([^)]*)\)|([^\n#;=]*))?(.*)$/;
const ENDLESS_DEF_RE = /^\s*def\s+(?:self\.)?[\w?!=]+\s*(?:\([^)]*\))?\s*=(?![=~>])/;
const SCOPE_OPEN_RE = /^(\s*)(?:class|module)\b/;
const END_LINE_RE = /^(\s*)end\b/;
const BINDING_ARG_RE = /^(?:binding|TOPLEVEL_BINDING|[a-z_]\w*(?:\.binding)?)$/;
const INTERNAL_ROOT_RE = /^(?:__dir__|__FILE__|Rails\.root|@[a-z_]\w*(?:\.(?:first|last|root|dir|path|to_s|to_path))?|(?:::)?[A-Z][A-Z0-9_]+(?:::[A-Z][A-Z0-9_]+)*(?:\.(?:root|dir|path|to_s|to_path))?)$/;
const ROOTED_INIT_RE = /^(?:__dir__|__FILE__|Rails\.root|@[a-z_]\w*\b|(?:::)?[A-Z][A-Z0-9_]+(?:::[A-Z][A-Z0-9_]+)*\b|"[^"#\\\n]*"|'[^'\\\n]*')/;
const PATH_BUILDER_RE = /^(File\.(?:join|expand_path|realpath|absolute_path)|Pathname\.new|Rails\.root\.join|(?:(?:::)?[A-Z][A-Z0-9_]+(?:::[A-Z][A-Z0-9_]+)*|@[a-z_]\w*|[a-z_]\w*)\.join)\((.*)\)$/;
const INTERP_RB_PATH_RE = /^"([^"\n]*\/[^"\n]*)\.rb"$/;
const MUTATOR_TAIL = String.raw`(?:<<|\+=|\|\|=|&&=|\[[^\]\n]*\]\s*(?:=(?![=~])|<<|\+=)|\.(?:(?:replace|concat|prepend|insert|clear|push|append|unshift)(?![\w?!])|[a-z_]+!(?!\w)))`;

function carriesInput(text) {
  if (isTainted(text) || RAW_SOURCES.test(text)) return true;
  for (const m of text.matchAll(INTERPOLATION)) if (carriesInput(m[1])) return true;
  return false;
}

/** Quote- and escape-aware comma split of an argument list. */
function splitArgsQuoted(src) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let cur = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < src.length) { cur += src[i + 1]; i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth -= 1;
    if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/** Index of closing `)` for call opening at `open`, agreeing on raw and masked lines, or -1. */
function parenClose(raw, masked, open) {
  let depth = 1;
  let quote = null;
  for (let i = open; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\' && i + 1 < raw.length) { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return masked[i] === ')' ? i : -1;
    }
  }
  return -1;
}

/** Find the matching closing `end` line index for a `def` at `defIdx` with `defIndent`, or -1. */
function findMethodEnd(maskedLines, defIdx, defIndent) {
  for (let k = defIdx + 1; k < maskedLines.length; k += 1) {
    const ml = (maskedLines[k] || '').replace(/\r$/, '');
    if (!ml.trim()) continue;
    const ind = ml.search(/\S/);
    if (ind > defIndent) continue;
    if (END_LINE_RE.test(ml)) return k;
    return -1;
  }
  return -1;
}

/** Enclosing multi-line `def ... end` containing `index`, or null (fail closed). */
function enclosingMethod(rawLines, maskedLines, index) {
  const evalIndent = (maskedLines[index] || '').search(/\S/);
  if (evalIndent <= 0) return null;
  for (let i = index - 1; i >= 0; i -= 1) {
    const ml = (maskedLines[i] || '').replace(/\r$/, '');
    if (!ml.trim()) continue;
    const dm = DEF_LINE_RE.exec(ml);
    if (dm) {
      const defIndent = dm[1].length;
      if (defIndent >= evalIndent) continue;
      if (ENDLESS_DEF_RE.test(ml) || /;|\bend\b/.test(ml.slice(defIndent + 3))) continue;
      const endIdx = findMethodEnd(maskedLines, i, defIndent);
      if (endIdx > index) return { defIdx: i, endIdx, defLine: rawLines[i], defMasked: ml };
      if (defIndent === 0) return null;
      continue;
    }
    const sm = SCOPE_OPEN_RE.exec(ml);
    if (sm && sm[1].length < evalIndent) return null;
  }
  return null;
}

function paramNames(defMasked) {
  const m = DEF_LINE_RE.exec(defMasked);
  const list = (m && (m[2] || m[3])) || '';
  return splitArgsQuoted(list)
    .map((p) => p.replace(/^[*&]+/, '').split(/[:=\s]/)[0])
    .filter((p) => /^[a-z_]\w*$/.test(p));
}

/** Verify every binding/mutation of local `name` in `[from, to)` is a clean plain `=` before `evalIdx`. */
function collectCleanLocalAssignments(name, rawLines, maskedLines, from, evalIdx, endIdx) {
  const mutRe = new RegExp(`\\b${name}\\s*${MUTATOR_TAIL}`);
  const plainRe = new RegExp(`^\\s*${name}\\s*=(?![=~>])\\s*(.+)$`);
  const anyAssignRe = new RegExp(`(?:^|[^\\w.@$:])${name}\\s*(?:[+\\-*/%&|^]|&&|\\|\\|)?=(?![=~>])|,\\s*${name}\\s*=|\\b${name}\\s*,[^=]*=|\\|[^|\\n]*\\b${name}\\b[^|\\n]*\\|`);
  const assigns = [];
  for (let i = from; i < endIdx; i += 1) {
    if (i === evalIdx) continue;
    const ml = (maskedLines[i] || '').replace(/\r$/, '');
    const rl = (rawLines[i] || '').replace(/\r$/, '');
    if (mutRe.test(ml)) return null;
    if (i > evalIdx) { if (anyAssignRe.test(ml)) return null; continue; }
    if (!anyAssignRe.test(ml)) continue;
    const pm = plainRe.exec(rl);
    if (!pm || !plainRe.test(ml) || ml.includes(';')) return null;
    assigns.push(pm[1].trim());
  }
  return assigns.length > 0 ? assigns : null;
}

/** True when `name` is a non-param local assigned solely from internal roots before `evalIdx`. */
function isGroundedLocal(name, rawLines, maskedLines, from, evalIdx, endIdx, params) {
  if (!/^[a-z_]\w*$/.test(name) || params.has(name)) return false;
  const assigns = collectCleanLocalAssignments(name, rawLines, maskedLines, from, evalIdx, endIdx);
  if (!assigns) return false;
  return assigns.every((rhs) => !carriesInput(rhs) && ROOTED_INIT_RE.test(rhs));
}

function isInternalOrGrounded(expr, ctxInfo) {
  const e = expr.trim();
  if (!e || carriesInput(e)) return false;
  if (LITERAL_RE.test(e) || INTERNAL_ROOT_RE.test(e)) return true;
  return isGroundedLocal(e, ctxInfo.rawLines, ctxInfo.maskedLines, ctxInfo.from, ctxInfo.evalIdx, ctxInfo.endIdx, ctxInfo.params);
}

/** Positive check that `rhs` constructs a rooted file path (never a bare parameter or unproven call). */
function isRootedPathExpr(rhs, ctxInfo) {
  const e = rhs.trim();
  if (!e || carriesInput(e)) return false;
  if (LITERAL_RE.test(e)) return true;
  const bm = PATH_BUILDER_RE.exec(e);
  if (bm) {
    const fn = bm[1];
    const args = splitArgsQuoted(bm[2]);
    if (args.length === 0 || args.some((a) => carriesInput(a))) return false;
    if (fn === 'File.expand_path') {
      if (args.length === 1) return isInternalOrGrounded(args[0], ctxInfo);
      return args.length === 2 && isInternalOrGrounded(args[1], ctxInfo) && (LITERAL_RE.test(args[0]) || /\.rb["']$/.test(args[0]));
    }
    if (fn.startsWith('File.') || fn === 'Pathname.new') return isInternalOrGrounded(args[0], ctxInfo);
    if (/^(?:Rails\.root|(?:::)?[A-Z][A-Z0-9_]+(?:::[A-Z][A-Z0-9_]+)*|@[a-z_]\w*)\.join$/.test(fn)) return true;
    if (fn.endsWith('.join')) return isInternalOrGrounded(fn.slice(0, -5), ctxInfo);
    return false;
  }
  const im = INTERP_RB_PATH_RE.exec(e);
  if (!im) return false;
  const head = im[1].split('/')[0];
  const rootHole = /^#\{([^}]+)\}$/.exec(head);
  if (rootHole) return isInternalOrGrounded(rootHole[1], ctxInfo);
  return head.length > 0 && !head.includes('#{');
}

/** Verify exact eval call shape, arity, and matching source-location argument; returns local `p` or ''. */
function parseLoaderEvalCall(raw, masked) {
  if ((masked.match(EVAL_TOKEN_G) || []).length !== 1) return '';
  const call = EVAL_CALL_RE.exec(masked);
  if (!call || !CALL_PREFIX_OK.test(masked.slice(0, call.index))) return '';
  const open = call.index + call[0].length;
  const close = parenClose(raw, masked, open);
  if (close < 0 || !/^\s*(?:\}|end\b)?\s*$/.test(masked.slice(close + 1))) return '';
  const args = splitArgsQuoted(raw.slice(open, close));
  const read = args[0] && READ_CALL.exec(args[0]);
  if (!read) return '';
  const p = read[1];
  const locRe = new RegExp(`^${p}(?:\\.to_s|\\.to_path)?$`);
  const isReceiverEval = Boolean(call[1]);
  if (isReceiverEval) {
    if (args.length < 2 || args.length > 3 || !locRe.test(args[1])) return '';
    if (args.length === 3 && !/^\d+$/.test(args[2])) return '';
  } else {
    if (args.length < 3 || args.length > 4 || !BINDING_ARG_RE.test(args[1]) || !locRe.test(args[2])) return '';
    if (args.length === 4 && !/^\d+$/.test(args[3])) return '';
  }
  if (carriesInput(raw.slice(0, call.index) + ' ' + raw.slice(open, close))) return '';
  return p;
}

/** Downgrade reason for a ruby:eval match that is a proven source-file loader idiom, or '' when unproven. */
function rubyEvalLoaderDowngrade(line, _content, ctx) {
  if (!ctx || !Array.isArray(ctx.rawLines) || !Array.isArray(ctx.maskedLines)) return '';
  const raw = (ctx.rawLines[ctx.index] || line || '').replace(/\r$/, '');
  const masked = (ctx.maskedLines[ctx.index] || '').replace(/\r$/, '');
  const p = parseLoaderEvalCall(raw, masked);
  if (!p) return '';
  const method = enclosingMethod(ctx.rawLines, ctx.maskedLines, ctx.index);
  if (!method) return '';
  const params = new Set(paramNames(method.defMasked));
  if (params.has(p)) return '';
  for (let i = method.defIdx; i < method.endIdx; i += 1) {
    if (i === ctx.index) continue;
    if (carriesInput((ctx.maskedLines[i] || '').replace(/\r$/, ''))) return '';
  }
  const assigns = collectCleanLocalAssignments(p, ctx.rawLines, ctx.maskedLines, method.defIdx + 1, ctx.index, method.endIdx);
  if (!assigns) return '';
  const ctxInfo = { rawLines: ctx.rawLines, maskedLines: ctx.maskedLines, from: method.defIdx + 1, evalIdx: ctx.index, endIdx: method.endIdx, params };
  if (!assigns.every((rhs) => isRootedPathExpr(rhs, ctxInfo))) return '';
  return `file-loader idiom: evaluates the Ruby source file at \`${p}\` as that file (Kernel#load semantics), and no request input reaches the path`;
}

module.exports = { shellInterpDowngrade, classifyInterpolation, isTainted, isRubyEvalDecl, isShadowedRubyEval, rubyEvalLoaderDowngrade };
