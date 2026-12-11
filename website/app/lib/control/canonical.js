'use strict';

/**
 * JSON with sorted keys: the same value always serialises to the same bytes (hashes and step-up
 * bindings depend on it). Plain JavaScript with no imports, so the browser (the console's
 * step-up input hash) and the server share the one definition; `contracts.ts` re-exports it.
 * @param {unknown} v
 * @returns {string}
 */
function stableStringify(v) {
  if (v === undefined || v === null) return 'null';
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (typeof v === 'object') {
    const o = /** @type {Record<string, unknown>} */ (v);
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

module.exports = { stableStringify };
