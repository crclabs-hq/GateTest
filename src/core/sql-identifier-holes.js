'use strict';

/**
 * SQL template holes that cannot carry a value into the statement text: each
 * `${...}` hole is one call of a recognised identifier quoter (issue #25431,
 * Merjax src/db/move.ts). Read by the dataIntegrity SQL-interpolation check.
 */

/** A template hole that is one call of a recognised SQL identifier quoter:
 *  `${q(table)}`, `${quoteIdent(t)}`, `${quoteIdentifier(t)}`,
 *  `${client.escapeIdentifier(t)}`, `${sql.identifier(t)}`. A quoted identifier
 *  cannot carry a value into the statement (issue #25431, Merjax src/db/move.ts). */
const IDENT_QUOTER_HOLE_RE = /^(?:q|quoteIdent|quoteIdentifier|(?:[A-Za-z_$][\w$]*\.)?escapeIdentifier|sql\.identifier)\s*\(([^()`'"]*)\)$/;

/**
 * The `${…}` hole expressions of the template literal whose opening backtick is
 * `text[tick]`, or null when it does not close. A hole is read to its balanced `}`,
 * so a nested template or object inside a hole is one hole.
 */
function templateHoles(text, tick) {
  const holes = [];
  let i = tick + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '`') return holes;
    if (ch === '$' && text[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        if (text[j] === '{') depth += 1;
        else if (text[j] === '}') depth -= 1;
        j += 1;
      }
      if (depth !== 0) return null;
      holes.push(text.slice(i + 2, j - 1).trim());
      i = j;
      continue;
    }
    i += 1;
  }
  return null;
}

/** True when the SQL call matched at `callIdx` is a template literal whose every
 *  hole is an identifier-quoter call: no value reaches the statement text. */
function onlyQuotedIdentifierHoles(content, callIdx) {
  const open = content.indexOf('(', callIdx);
  const tick = open === -1 ? -1 : content.slice(open + 1).search(/\S/) + open + 1;
  if (tick <= open || content[tick] !== '`') return false;
  const holes = templateHoles(content, tick);
  return holes !== null && holes.length > 0 && holes.every((h) => IDENT_QUOTER_HOLE_RE.test(h));
}

module.exports = { IDENT_QUOTER_HOLE_RE, templateHoles, onlyQuotedIdentifierHoles };
