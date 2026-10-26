'use strict';

/** Run `fn` over `items` with at most `limit` in flight; results keep input order. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** The message of anything thrown, without ever carrying a header or token. */
const reasonOf = (err) => String((err && err.message) || err || 'failed').slice(0, 200);

/** Run a read; on failure record why in `notChecked` and give back `fallback`. */
async function guarded(notChecked, label, fn, fallback = null) {
  try {
    return await fn();
  } catch (err) {
    notChecked.push(`${label}: ${reasonOf(err)}`);
    return fallback;
  }
}

module.exports = { mapLimit, reasonOf, guarded };
