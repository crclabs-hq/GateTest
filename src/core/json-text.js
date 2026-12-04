'use strict';

/**
 * The one place a JSON document read from a customer's tree is parsed.
 *
 * A UTF-8 byte-order mark is legal in the wild (Node's own `require` accepts it, and Windows editors
 * write it), but `JSON.parse` rejects U+FEFF. vitejs/vite @7d0c054f ships
 * `playground/resolve/utf8-bom-package/package.json` with a BOM, and both the supply-chain auditor
 * and the AI-footprint inventory reported it as "invalid package.json". Strip exactly one leading
 * U+FEFF, then parse; every other malformed document still throws.
 */

/** Text without a single leading byte-order mark. */
function stripBom(text) {
  const s = String(text);
  return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;
}

/** JSON.parse that tolerates a leading BOM; throws the same SyntaxError otherwise. */
function parseJsonText(text) {
  return JSON.parse(stripBom(text));
}

module.exports = { stripBom, parseJsonText };
