'use strict';

/**
 * Middle truncation for ids, SHAs, paths and keys in the owner console
 * (docs/admin-audit/05-synthesis.md §2 "Ids truncate in the middle").
 *
 * The two ends are what an operator matches on — the prefix of a SHA, the
 * file name at the end of a path — so the cut goes in the middle, and the
 * full value always stays in `title` and on the copy button.
 *
 *   truncateMiddle("4f1e9c2e0b7a1d9c5e61", 12)  → "4f1e9c…c5e61"
 *   (6 + 1 + 5 = 12; the head keeps the larger half)
 *
 * Plain CommonJS so node:test can require it.
 *
 * @param {string} value
 * @param {number} max   total visible length including the ellipsis (min 5)
 * @returns {string}
 */
function truncateMiddle(value, max) {
  const s = String(value ?? '');
  const limit = Math.max(5, Math.floor(max));
  const chars = [...s];
  if (chars.length <= limit) return s;
  const keep = limit - 1;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - tail).join('')}`;
}

module.exports = { truncateMiddle };
