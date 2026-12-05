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
// on the same line (group 3 is what follows it) or the line ends (Allman style: `{` is on the next).
const CATCH_HEAD_RE = /\bcatch\s*(?:\(\s*(?:global\s*::\s*)?(?:[A-Za-z_]\w*\s*\.\s*)*Exception(?:\s+([A-Za-z_]\w*))?\s*\))?\s*(?:when\s*\((.*)\)\s*)?(?:\{(.*)|\s*)$/;
const SPECIFIC_TYPE_RE = /^(?:global\s*::\s*)?(?:[A-Za-z_]\w*\s*\.\s*)*([A-Za-z_]\w*)$/;
const BROAD_TYPES = new Set(['Exception', 'object', 'not']);

/** Strip matching balanced outer parentheses from `expr`. */
function stripOuterParens(expr) {
  let s = expr.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0, quote = '', wraps = true;
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (quote) { if (ch === '\\') i += 1; else if (ch === quote) quote = ''; continue; }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      if (depth === 0 && i < s.length - 1) { wraps = false; break; }
    }
    if (!wraps || depth !== 0) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

/** Split `expr` on top-level `op` outside parens/brackets/strings; returns null if unbalanced. */
function splitTopLevel(expr, op) {
  const parts = [];
  let depth = 0, start = 0, quote = '';
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (quote) { if (ch === '\\') i += 1; else if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') { depth -= 1; if (depth < 0) return null; }
    else if (depth === 0 && expr.startsWith(op, i)) { parts.push(expr.slice(start, i)); i += op.length - 1; start = i + 1; }
  }
  return depth === 0 && !quote ? [...parts, expr.slice(start)] : null;
}

/** True when a `when (...)` clause narrows `varName` to specific exception subtypes or passes it to a positive classifier predicate. */
function isNarrowWhenFilter(varName, whenExpr) {
  if (!varName || !whenExpr) return false;
  const trimmed = stripOuterParens(whenExpr);
  const disjuncts = splitTopLevel(trimmed, '||');
  if (!disjuncts || disjuncts.length > 1) return false;
  const conjuncts = splitTopLevel(trimmed, '&&');
  if (!conjuncts) return false;
  const typeClauseRe = new RegExp(`^${varName}\\s+is\\s+([^()]+?)$`);
  const predCallRe = new RegExp(`^(?:[A-Za-z_]\\w*\\s*\\.\\s*)*[A-Za-z_]\\w*\\s*\\(\\s*${varName}\\s*(?:,[^)]*)?\\)$`);
  return conjuncts.some((rawPart) => {
    const part = stripOuterParens(rawPart);
    if (part !== rawPart.trim() && isNarrowWhenFilter(varName, part)) return true;
    const tm = typeClauseRe.exec(part);
    if (tm) {
      const types = tm[1].split(/\s+or\s+/);
      return types.length > 0 && types.every((t) => {
        const sm = SPECIFIC_TYPE_RE.exec(t.trim());
        return Boolean(sm) && !BROAD_TYPES.has(sm[1]);
      });
    }
    return predCallRe.test(part);
  });
}

/**
 * Judge a block opened at `braceAt` of line `index`: `{ inside, trailing }` when
 * it closes with nothing but whitespace and comments between, else null.
 */
function emptyBlockInfo(ctx, index, braceAt) {
  const masked = ctx.maskedLines[index];
  const rest = masked.slice(braceAt + 1);
  if (rest.trim().startsWith('}')) {
    const closeCol = braceAt + 1 + rest.indexOf('}');
    return {
      inside: ctx.rawLines[index].slice(braceAt + 1, closeCol),
      trailing: ctx.rawLines[index].slice(closeCol + 1),
    };
  }
  if (rest.trim() !== '') return null;
  let inside = ctx.rawLines[index].slice(braceAt + 1);
  for (let k = index + 1; k < ctx.maskedLines.length; k += 1) {
    const line = ctx.maskedLines[k];
    if (line.trim()) {
      if (!line.trim().startsWith('}')) return null;
      const closeCol = line.indexOf('}');
      return { inside, trailing: ctx.rawLines[k].slice(closeCol + 1) };
    }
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
  if (isNarrowWhenFilter(m[1], m[2])) return false;
  const open = m[3] === undefined ? nextLineBrace(ctx) : { index: ctx.index, braceAt: ctx.masked.length - m[3].length - 1 };
  if (!open) return false;
  const block = emptyBlockInfo(ctx, open.index, open.braceAt);
  if (!block) return false;
  if (/\/\/|\/\*/.test(block.inside)) return false;
  if (/^\s*(?:\/\/|\/\*)/.test(block.trailing)) return false;
  return true;
}

module.exports = { detectEmptyCatchAll };
