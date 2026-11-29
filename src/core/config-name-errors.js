'use strict';

/** Up to three names within edit distance 3 of `name`, closest first (case-insensitive). */
function nearestNames(name, valid) {
  const dist = (a, b) => {
    const row = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      let prev = row[0];
      row[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const tmp = row[j];
        row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = tmp;
      }
    }
    return row[b.length];
  };
  const lower = name.toLowerCase();
  return valid
    .map((v) => ({ v, d: dist(lower, v.toLowerCase()) }))
    .filter((x) => x.d <= 3)
    .sort((x, y) => x.d - y.d)
    .slice(0, 3)
    .map((x) => x.v);
}

/**
 * The one error for a suite or module name that does not exist. `code` lets
 * the CLI turn it into a usage error (exit 2) with the valid names listed.
 */
function unknownNameError(kind, name, valid) {
  const near = nearestNames(String(name), valid);
  const hint = valid.length <= 12
    ? `Valid ${kind}s: ${valid.join(', ')}`
    : (near.length ? `Did you mean: ${near.join(', ')}?` : `${valid.length} ${kind}s exist; see gatetest --list`);
  const err = new Error(`Unknown ${kind} "${name}". ${hint}`);
  err.code = 'GATETEST_UNKNOWN_NAME';
  err.kind = kind;
  err.valid = valid;
  return err;
}

module.exports = { nearestNames, unknownNameError };
