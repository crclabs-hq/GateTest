'use strict';
/** Text helpers shared by guard-coverage.js and guard-proofs.js (one definition each). */

// Collapse first, then drop the single blank beside a dot: `\s*\.\s*` rescans a
// whole blank run from every start and went quadratic on a blanked line (GT-F.263).
const norm = (s) => String(s || '').replace(/\s+/g, ' ').replace(/ ?\. ?/g, '.');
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

/**
 * Request-data expressions that taint a sink: the ONE definition imported by
 * security.js's path-traversal, prototype-pollution and XSS rules. Headers,
 * cookies and the URL are attacker-controlled exactly like the body.
 */
const REQUEST_DATA_RE = /\b(?:req|request|ctx|event)\s*\.\s*(?:body|query|params|payload|headers|cookies|signedCookies|url|originalUrl)(?:\s*\.\s*[\w$]+)*/;

module.exports = { norm, esc, word, references, closeParen, REQUEST_DATA_RE };
