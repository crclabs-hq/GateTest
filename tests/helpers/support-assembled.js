'use strict';

/**
 * The oracle for "the model wrote none of this": a customer-visible support
 * reply must be a sequence of fixed lines (lib/support/copy.js COPY and the
 * hand-off lines) and facts rendered verbatim (engine.js factLine) — nothing
 * else, separated only by newlines. Returns the first stretch that is
 * neither, so a failure shows the stray text.
 */

const { COPY, handoffLine } = require('../../website/app/lib/support/copy');
const { factLine } = require('../../website/app/lib/support/engine');

function allowedPieces(facts) {
  const pieces = new Set([...Object.values(COPY), ...['filed', 'failed', 'none'].map(handoffLine)]);
  for (const f of facts.values()) pieces.add(factLine(f));
  // Longest first, so a fact line is never mistaken for a shorter prefix.
  return [...pieces].sort((a, b) => b.length - a.length);
}

/**
 * @param {string} text the composed reply (copy.compose)
 * @param {Map<string, object>} facts every fact this request could quote
 * @returns {{ ok: boolean, stray: string|null }}
 */
function assembledOnly(text, facts) {
  const pieces = allowedPieces(facts);
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\n') { i += 1; continue; }
    const p = pieces.find((piece) => text.startsWith(piece, i) && (i + piece.length === text.length || text[i + piece.length] === '\n'));
    if (!p) return { ok: false, stray: text.slice(i, i + 120) };
    i += p.length;
  }
  return { ok: true, stray: null };
}

module.exports = { assembledOnly };
