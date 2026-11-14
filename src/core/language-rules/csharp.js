'use strict';
/**
 * csharp:catch-all — a catch that swallows everything and does nothing. Until
 * 2026-11-13 the regex needed an unqualified exception type, so a
 * namespace-qualified or global:: type, a catch with no type and a catch with a
 * `when` filter were all missed, and so were the multi-line shapes real code
 * takes (the brace on the catch line or on the next one). Matched on the masked line; the
 * raw one says whether the empty block carries a comment (a recorded decision,
 * as in the java rule).
 */

// no type | Exception, System.Exception or global::System.Exception with an optional name, optional `when (…)`, then `{`
// on the same line (group 1 is what follows it) or the line ends (Allman style: `{` is on the next).
const CATCH_HEAD_RE = /\bcatch\s*(?:\(\s*(?:global\s*::\s*)?(?:[A-Za-z_]\w*\s*\.\s*)*Exception\b[^)]*\))?\s*(?:when\s*\(.*\)\s*)?(?:\{(.*)|\s*)$/;

/**
 * Judge a block opened at `braceAt` of line `index`: the raw text inside it when
 * it closes with nothing but whitespace and comments between, else null.
 */
function emptyBlockText(ctx, index, braceAt) {
  const masked = ctx.maskedLines[index];
  const rest = masked.slice(braceAt + 1);
  if (rest.trim().startsWith('}')) return ctx.rawLines[index].slice(braceAt + 1, braceAt + 1 + rest.indexOf('}'));
  if (rest.trim() !== '') return null;
  let inside = ctx.rawLines[index].slice(braceAt + 1);
  for (let k = index + 1; k < ctx.maskedLines.length; k += 1) {
    const line = ctx.maskedLines[k];
    if (line.trim()) return line.trim().startsWith('}') ? inside : null;
    inside += `\n${ctx.rawLines[k]}`;
  }
  return null;
}

/** Allman style: where the next code line opens its block with `{`, as { index, braceAt }, else null. */
function nextLineBrace(ctx) {
  for (let k = ctx.index + 1; k < ctx.maskedLines.length; k += 1) {
    if (!ctx.maskedLines[k].trim()) continue;
    return ctx.maskedLines[k].trim().startsWith('{') ? { index: k, braceAt: ctx.maskedLines[k].indexOf('{') } : null;
  }
  return null;
}

/** detect(ctx): an empty catch of everything, with no comment saying why. */
function detectEmptyCatchAll(ctx) {
  const m = CATCH_HEAD_RE.exec(ctx.masked);
  if (!m) return false;
  const open = m[1] === undefined ? nextLineBrace(ctx) : { index: ctx.index, braceAt: ctx.masked.length - m[1].length - 1 };
  if (!open) return false;
  const inside = emptyBlockText(ctx, open.index, open.braceAt);
  return inside !== null && !/\/\/|\/\*/.test(inside);
}

module.exports = { detectEmptyCatchAll };
