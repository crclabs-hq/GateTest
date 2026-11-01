'use strict';

/**
 * Fuzzy match for the command palette. Pure, dependency-free (CommonJS so the
 * root node:test suite and the website both import this one definition).
 *
 * A query matches when its characters appear in the label in order. The score
 * rewards a contiguous run, a match at a word start and an early match.
 * Returns null when the query does not match; a higher score is better.
 */

const isBoundary = (label, i) => i === 0 || /[\s/_\-.:]/.test(label[i - 1]);

/**
 * @param {string} query
 * @param {string} label
 * @returns {{ score: number, indices: number[] } | null}
 */
function fuzzyMatch(query, label) {
  const q = String(query || '').toLowerCase().replace(/\s+/g, '');
  const text = String(label || '');
  const lower = text.toLowerCase();
  if (q === '') return { score: 0, indices: [] };
  const indices = [];
  let score = 0;
  let from = 0;
  let prev = -2;
  for (const ch of q) {
    const at = lower.indexOf(ch, from);
    if (at === -1) return null;
    score += 1;
    if (at === prev + 1) score += 5;
    if (isBoundary(text, at)) score += 3;
    score -= at * 0.01;
    indices.push(at);
    prev = at;
    from = at + 1;
  }
  return { score, indices };
}

/**
 * Rank items by their best match over `keys(item)`; non-matches are dropped.
 * Ties keep input order (the sort is stable), so a registry's own order is the
 * tie-break.
 * @template T
 * @param {string} query
 * @param {ReadonlyArray<T>} items
 * @param {(item: T) => string[]} keys
 * @returns {Array<{ item: T, score: number }>}
 */
function rank(query, items, keys) {
  const out = [];
  for (const item of items) {
    let best = null;
    for (const k of keys(item)) {
      const m = fuzzyMatch(query, k);
      if (m && (best === null || m.score > best)) best = m.score;
    }
    if (best !== null) out.push({ item, score: best });
  }
  return out.sort((a, b) => b.score - a.score);
}

module.exports = { fuzzyMatch, rank };
