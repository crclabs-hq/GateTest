'use strict';
/** Text helpers shared by guard-coverage.js and guard-proofs.js (one definition each). */

const norm = (s) => String(s || '').replace(/\s*\.\s*/g, '.').replace(/\s+/g, ' ');
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const word = (name) => new RegExp(`(?<![\\w$.])${esc(name)}(?![\\w$])`);

/** Does normalised text reference `expr` as a whole token path? */
function references(text, expr) {
  return new RegExp(`(?<![\\w$.])${esc(expr)}(?![\\w$])`).test(norm(text));
}

/** Index of the `)` closing the `(` at `open` in `text`, or -1. */
function closeParen(text, open) {
  let depth = 0;
  for (let k = open; k < text.length; k++) {
    if (text[k] === '(') depth++;
    else if (text[k] === ')' && --depth === 0) return k;
  }
  return -1;
}

module.exports = { norm, esc, word, references, closeParen };
