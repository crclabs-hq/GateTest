'use strict';
/**
 * Rust line rules. Matched on the masked line — the C-like grammar in
 * src/core/source-strip.js, after neutraliseRustLifetimes() so `'a` does not
 * open a phantom string. Planted bugs and quiet idioms:
 * reliability-corpus/language-recall/rust/, measured by
 * scripts/language-recall.js.
 */

const { SQL_SHAPE_RE, codeMatches, stringLiteralAt } = require('./shared');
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

/** `format!("SELECT … {}", x)` — SQL text with an interpolation hole. */
function sqlFormat(ctx) {
  return codeMatches(ctx, /\bformat!\s*\(/g).some(({ end }) => {
    const text = stringLiteralAt(ctx.raw, end);
    return text !== null && SQL_SHAPE_RE.test(text) && /\{[^{}]*\}/.test(text.replace(/\{\{|\}\}/g, ''));
  });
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
      exempt: isInsideQuoteMacro,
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
    { name: 'refcell-double-borrow', detect: refcellDoubleBorrow, severity: 'error',
      message: 'Overlapping mutable borrow on the same RefCell — panics at runtime (CWE-248)',
      suggestion: 'Drop the first RefMut guard (end its block scope or call drop(guard)) before borrowing again, or use try_borrow_mut().' },
  ],
};

module.exports = { RUST_SPEC, hasSafetyComment };
