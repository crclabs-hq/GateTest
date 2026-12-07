'use strict';
/**
 * Rust line rules. Matched on the masked line — the C-like grammar in
 * src/core/source-strip.js, after neutraliseRustLifetimes() so `'a` does not
 * open a phantom string. Planted bugs and quiet idioms:
 * reliability-corpus/language-recall/rust/, measured by
 * scripts/language-recall.js.
 */

const { SQL_SHAPE_RE, codeMatches, stringLiteralAt, sqlView, splitCallArgs, verbIsSqlIdentifier } = require('./shared');
const { isInsideQuoteMacro } = require('../language-idioms');
const { refcellDoubleBorrow } = require('../rust-borrow-scope');

/**
 * `.unwrap()` on a lock guard is the documented idiom — the std::sync::Mutex
 * examples write `data.lock().unwrap()`, because a poisoned lock means
 * another thread already panicked mid-update and propagating that panic is
 * the correct response (also argued in "Using unwrap() in Rust is Okay").
 * The line is reported only when SOME unwrap on it is not on a lock.
 * RwLock's read()/write() take no argument; io::Read/Write's do.
 */
function unwrapNotOnLock(ctx) {
  return codeMatches(ctx, /\.unwrap\s*\(\s*\)/g)
    .some(({ index }) => !/\.(?:lock|read|write)\s*\(\s*\)\s*$/.test(ctx.masked.slice(0, index)));
}

/**
 * Is there a `// SAFETY:` comment on this line or directly above it
 * (comment lines and attributes may sit between)? The convention the Rust
 * standard library holds itself to, and clippy's undocumented_unsafe_blocks.
 */
function hasSafetyComment(ctx) {
  if (/\/\/\s*SAFETY\s*:/i.test(ctx.raw)) return true;
  // Also accept `// SAFETY:` on the first line inside a multi-line `unsafe {` block.
  if (/\bunsafe\s*\{\s*$/.test(ctx.masked)) {
    for (let k = ctx.index + 1; k < ctx.rawLines.length && k <= ctx.index + 2; k += 1) {
      const next = ctx.rawLines[k].trim();
      if (!next) continue;
      if (/^(?:\/\/|\/\*|\*)/.test(next) && /\bSAFETY\s*:/i.test(next)) return true;
      break;
    }
  }
  let stepped = 0;
  let sawBlank = false;
  for (let k = ctx.index - 1; k >= 0 && k >= ctx.index - 10; k -= 1) {
    const t = ctx.rawLines[k].trim();
    if (!t) {
      // A blank line ends a contiguous group of unsafe statements, though
      // blank lines directly below a comment (before any code) are ignored.
      if (stepped > 0) return false;
      sawBlank = true;
      continue;
    }
    if (/^(?:\/\/|\/\*|\*)/.test(t)) { if (/\bSAFETY\s*:/i.test(t)) return true; continue; }
    if (t.startsWith('#[')) continue;
    // Step up past the enclosing statement header (e.g. `let ok =\n unsafe {`)
    // OR an immediately contiguous preceding `unsafe` statement sharing one
    // grouped `// SAFETY:` comment above the run. Never step past code after
    // crossing a blank line, and inspect the masked line so trailing `/* ... */`
    // comments after `;` are not misclassified as open headers.
    const maskedLine = (ctx.maskedLines ? ctx.maskedLines[k] : t).trim();
    const isContiguousUnsafe = /\bunsafe\s*\{/.test(maskedLine);
    const isOpenHeader = !/[;{}]\s*(?:\/\/.*)?$/.test(maskedLine);
    if (!sawBlank && stepped < 3 && (isOpenHeader || isContiguousUnsafe)) {
      stepped += 1;
      continue;
    }
    return false;
  }
  return false;
}

const RUST_HOLE_RE = /\{([^{}]*)\}/g;
const RUST_TAINT_RE = /\b(?:req|request|http_req|payload|body|query|params|headers?|cookies?|form|input|user_input)\b|\b(?:Path|Query|Json|Form)\s*\(/i;
const RUST_QUOTED_IDENT_RE = /\b(?:quote_ident(?:ifier)?|quote_table(?:_reference|_name)?|quoted_table_name|to_quoted_string)\s*\(/;

function rustFormatParts(ctx, end) {
  let start = end;
  while (start < ctx.raw.length && /\s/.test(ctx.raw[start])) start += 1;
  const rawMatch = /^r(#*)"/.exec(ctx.raw.slice(start));
  const delim = rawMatch ? `"${rawMatch[1]}` : '"';
  if (!rawMatch && ctx.raw[start] !== '"') return null;
  let text = rawMatch ? ctx.raw.slice(start + rawMatch[0].length) : stringLiteralAt(ctx.raw, end);
  if (text === null) return null;
  let tailStart = ctx.index + 1;
  let tailHead = ctx.raw.slice(end);
  const findClose = (s, from = 0) => {
    if (rawMatch) return s.indexOf(delim, from);
    for (let j = from; j < s.length; j += 1) { if (s[j] === '\\') j += 1; else if (s[j] === '"') return j; }
    return -1;
  };
  const c0 = rawMatch ? findClose(text) : findClose(ctx.raw, start + 1);
  if (c0 >= 0) {
    if (rawMatch) { tailHead = `""${text.slice(c0 + delim.length)}`; text = text.slice(0, c0); }
  } else {
    for (let k = ctx.index + 1; k < ctx.rawLines.length && k < ctx.index + 24; k += 1) {
      const l = ctx.rawLines[k]; const c = findClose(l);
      if (c >= 0) { text += `\n${l.slice(0, c)}`; tailHead = `""${l.slice(c + delim.length)}`; tailStart = k + 1; break; }
      text += `\n${l}`;
    }
  }
  return { text, args: splitCallArgs(`${tailHead}\n${ctx.rawLines.slice(tailStart, tailStart + 8).join('\n')}`, '"').slice(1) };
}

function rustArgTainted(ctx, arg) {
  if (!arg || RUST_TAINT_RE.test(arg)) return true;
  let from = ctx.index;
  while (from > 0 && ctx.index - from < 200 && !/^\s*(?:pub\s+)?(?:async\s+)?fn\b/.test(ctx.maskedLines[from])) from -= 1;
  const id = /^([A-Za-z_]\w*)/.exec(arg.trim());
  if (id && RUST_TAINT_RE.test(ctx.rawLines[from] || '') && new RegExp(`\\b${id[1]}\\b`).test(ctx.rawLines[from])) return true;
  const tainted = new Set(); const stmts = [];
  const uses = (s) => RUST_TAINT_RE.test(s) || (s.match(/[A-Za-z_]\w*/g) || []).some((t) => tainted.has(t));
  for (let k = from; k < ctx.index; k += 1) {
    const m = /^\s*let\s+(?:mut\s+)?([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*(.+)/.exec(ctx.rawLines[k]);
    if (m) stmts.push({ lhs: m[1], rhs: m[2] });
  }
  for (let pass = 0; pass < 6; pass += 1) {
    let grew = false;
    for (const { lhs, rhs } of stmts) if (uses(rhs) && !tainted.has(lhs)) { tainted.add(lhs); grew = true; }
    if (!grew) break;
  }
  return uses(arg);
}

function isProvenRustPlaceholders(ctx, arg) {
  const builderRe = /\bvec!\s*\[\s*"\?"|repeat\s*\(\s*"\?"\s*\)|"\?"\.repeat|format!\s*\(\s*"(?:\$|\?)\{|\.map\s*\(\s*\|[^|]*\|\s*"\?"/;
  if (builderRe.test(arg)) return true;
  const jm = /^([A-Za-z_]\w*)\.join\s*\(\s*"\s*,\s*"\s*\)$/.exec(arg.trim());
  const name = jm ? jm[1] : (/^[A-Za-z_]\w*$/.test(arg) ? arg : null);
  if (!name) return false;
  let from = ctx.index;
  while (from > 0 && ctx.index - from < 200 && !/^\s*(?:pub\s+)?(?:async\s+)?fn\b/.test(ctx.maskedLines[from])) from -= 1;
  const letRe = new RegExp(`^\\s*let\\s+(?:mut\\s+)?${name}\\b[^=]*=\\s*(.+)`);
  let matched = false;
  for (let k = from; k < ctx.index; k += 1) {
    if (!letRe.test(ctx.rawLines[k])) continue;
    if (!builderRe.test(ctx.rawLines.slice(k, Math.min(ctx.index, k + 8)).join(' '))) return false;
    matched = true;
  }
  return matched;
}

const isRustStrConst = (ctx, arg) => /^[A-Z][A-Z0-9_]+$/.test(arg)
  && ctx.rawLines.some((l) => new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?const\\s+${arg}\\s*:\\s*&(?:'static\\s+)?str\\s*=\\s*"`).test(l));
const isDoubleQuoteEscaped = (view, at, len, arg) => /"$/.test(view.slice(0, at)) && /^"/.test(view.slice(at + len)) && /\.replace\s*\(\s*'"'\s*,\s*"\\"\\""\s*\)/.test(arg);

/** Classify `format!("<SQL>", ...)`: 'value' vs 'identifier' (bound or explicitly quoted) vs 'const'. Mirrors Go GT-F.263. */
function rustSqlFormatKind(ctx) {
  let kind = null;
  for (const { end } of codeMatches(ctx, /\bformat!\s*\(/g)) {
    const parts = rustFormatParts(ctx, end);
    if (!parts || !SQL_SHAPE_RE.test(parts.text)) continue;
    const { view, inString } = sqlView(parts.text.replace(/\{\{|\}\}/g, '__'), RUST_HOLE_RE);
    const holes = [...view.matchAll(RUST_HOLE_RE)];
    if (holes.length === 0) continue;
    let hasBound = /\?|\$\d/.test(view); let posIdx = 0; let allConst = true; let allQuotedIdent = true; let allSafe = true;
    const resolveArg = (spec) => {
      const head = spec.split(':')[0].trim();
      if (!head) { const a = parts.args[posIdx]; posIdx += 1; return a || null; }
      if (/^\d+$/.test(head)) return parts.args[Number(head)] || null;
      if (!/^[A-Za-z_]\w*$/.test(head)) return null;
      const named = parts.args.find((a) => a.startsWith(head) && /^\s*=/.test(a.slice(head.length)));
      return named ? named.slice(head.length).replace(/^\s*=\s*/, '') : head;
    };
    for (const h of holes) {
      const arg = resolveArg(h[1]);
      if (!arg || rustArgTainted(ctx, arg)) { allConst = false; allQuotedIdent = false; allSafe = false; continue; }
      if (!isRustStrConst(ctx, arg)) allConst = false;
      const isIdent = verbIsSqlIdentifier(view, inString, h.index, h[0].length, arg);
      if (!isIdent || (!RUST_QUOTED_IDENT_RE.test(arg) && !isDoubleQuoteEscaped(view, h.index, h[0].length, arg))) allQuotedIdent = false;
      if (isIdent) continue;
      const before = view.slice(0, h.index); const after = view.slice(h.index + h[0].length);
      if (!inString[h.index] && /\b(?:IN|VALUES)\s*\(\s*$/i.test(before) && /^\s*\)/.test(after) && isProvenRustPlaceholders(ctx, arg)) { hasBound = true; continue; }
      allSafe = false;
    }
    if (allConst) { kind = kind || 'const'; continue; }
    if (!allSafe || (!hasBound && !allQuotedIdent)) return 'value';
    kind = 'identifier';
  }
  return kind;
}

/** `format!("SELECT … {}", x)` — SQL text with an interpolation hole in a value/unbound/tainted position. */
const sqlFormat = (ctx) => rustSqlFormatKind(ctx) === 'value';
const sqlFormatIdentifier = (ctx) => rustSqlFormatKind(ctx) === 'identifier';

/**
 * Deliberate unsupported-feature `unimplemented!("... not supported ...")`:
 * exempt only when the message explicitly states the feature is unsupported or
 * unavailable and does not admit it is unfinished ("not yet", "later", "for now").
 */
function isUnsupportedFeatureUnimplemented(line, lines, index, m) {
  const start = m ? m.index : line.indexOf('unimplemented!');
  if (start < 0) return false;
  const msg = /^unimplemented!\s*\(\s*"((?:[^"\\]|\\.)+)"/.exec(line.slice(start));
  if (!msg) return false;
  const text = msg[1];
  if (/\b(?:not\s+yet|later|for\s+now|implement|unimplemented|not\s+implemented|todo|fixme|temporar(?:y|ily))\b/i.test(text)) return false;
  return /\bunsupported\b|\bnot\s+supported\b|\b(?:does|do|did)(?:n't|\s+not)\s+support\b|\bnot\s+available\b|\bonly\s+[\w\s]{1,30}\s+(?:is|are)\s+supported\b/i.test(text);
}

const RUST_SPEC = {
  name: 'rust',
  displayName: 'Rust',
  extensions: ['.rs'],
  mask: true,
  patterns: [
    { name: 'unwrap', detect: unwrapNotOnLock, severity: 'warning',
      message: '.unwrap() panics on error — production code should handle Result explicitly',
      suggestion: 'Use ? for propagation, .expect("context") for clarity, or a proper match.' },
    { name: 'panic-macro', pattern: /\bpanic!\s*\(/, severity: 'warning',
      message: 'panic!() in source — crashes the process',
      suggestion: 'Return a Result<T, E> with a meaningful error.' },
    // `todo!("wire up auth")` panics exactly like `todo!()`; the old pattern
    // required empty parentheses and missed every placeholder with a note.
    //
    // `exempt` (todo-macro and unimplemented) — a `todo!()` /
    // `unimplemented!()` inside a `quote!{}` body is a TOKEN emitted into
    // the user's generated code (axum-macros from_request/mod.rs:339), not a
    // panic in this crate.
    { name: 'todo-macro', pattern: /\btodo!\s*\(/, severity: 'error',
      exempt: isInsideQuoteMacro,
      message: 'todo!() placeholder left in code — will panic at runtime',
      suggestion: 'Replace with real implementation before merging.' },
    { name: 'unimplemented', pattern: /\bunimplemented!\s*\(/, severity: 'error',
      exempt: (...args) => isInsideQuoteMacro(...args) || isUnsupportedFeatureUnimplemented(...args),
      message: 'unimplemented!() left in code — runtime panic',
      suggestion: 'Implement, or return an explicit error.' },
    // Was an always-passing info line on every unsafe block, documented or
    // not. Now a warning only when nothing says why the block is sound.
    { name: 'unsafe-block', pattern: /\bunsafe\s*\{/, severity: 'warning',
      quietIf: (ctx) => (hasSafetyComment(ctx) ? 'a // SAFETY: comment documents the invariant' : null),
      message: 'unsafe block without a // SAFETY: comment',
      suggestion: 'Add // SAFETY: describing why this block is sound.' },
    { name: 'sql-format', detect: sqlFormat, severity: 'error',
      message: 'SQL built with format! — SQL injection risk (CWE-89)',
      suggestion: 'Bind values instead: sqlx::query("… WHERE id = $1").bind(id).' },
    { name: 'sql-format-identifier', detect: sqlFormatIdentifier, severity: 'warning',
      message: 'SQL built with format!: a table or column NAME is interpolated, values are bound — safe only while the name is a constant of yours',
      suggestion: 'Keep the name from a fixed allow-list or constant; never from a request.' },
    { name: 'refcell-double-borrow', detect: refcellDoubleBorrow, severity: 'error',
      message: 'Overlapping mutable borrow on the same RefCell — panics at runtime (CWE-248)',
      suggestion: 'Drop the first RefMut guard (end its block scope or call drop(guard)) before borrowing again, or use try_borrow_mut().' },
  ],
};

module.exports = { RUST_SPEC, hasSafetyComment };
