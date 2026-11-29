'use strict';
/** Agreement and accuracy maths for the two-judge harness (ADR-034 section 3). */
const LABELS = Object.freeze(['TP', 'FP', 'UNSURE']);

/**
 * Cohen's kappa over paired labels. Pairs where either side is not a valid
 * label are the caller's to exclude. Returns null when undefined (no pairs, or
 * chance agreement is 1): a number would be a claim the data cannot support.
 * @param {Array<[string,string]>} pairs
 */
function cohenKappa(pairs) {
  const n = pairs.length;
  if (!n) return null;
  let agree = 0;
  const a = {}; const b = {};
  for (const [x, y] of pairs) {
    if (x === y) agree += 1;
    a[x] = (a[x] || 0) + 1; b[y] = (b[y] || 0) + 1;
  }
  const po = agree / n;
  const pe = Object.keys(a).reduce((s, k) => s + (a[k] / n) * ((b[k] || 0) / n), 0);
  if (pe >= 1) return null;
  return (po - pe) / (1 - pe);
}

/**
 * Split two judges' results for the same findings into the agreed set (both
 * valid, same label) and the disputed set (valid but different), and count the
 * rest as invalid. Only the agreed set may feed rule standing.
 * @param {Array<{id:string, a:object, b:object}>} rows each judgement is {label, valid}
 */
function combine(rows) {
  const agreed = []; const disputed = []; const invalid = [];
  for (const r of rows) {
    const okA = r.a && r.a.valid; const okB = r.b && r.b.valid;
    if (!okA || !okB) { invalid.push(r); continue; }
    (r.a.label === r.b.label ? agreed : disputed).push(r);
  }
  const kappa = cohenKappa([...agreed, ...disputed].map((r) => [r.a.label, r.b.label]));
  return { agreed, disputed, invalid, kappa };
}

const round4 = (x) => (x === null || x === undefined ? null : Math.round(x * 10000) / 10000);

module.exports = { LABELS, cohenKappa, combine, round4 };
