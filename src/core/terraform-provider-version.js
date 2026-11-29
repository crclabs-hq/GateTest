'use strict';

/**
 * Resolve the single provider MAJOR version a Terraform constraint set allows.
 * A rule whose default changed across provider versions reads this: a number
 * means every allowed version shares that major; null means unresolved, and the
 * caller reports an advisory instead of a verdict.
 */

const CLAUSE = /^(=|!=|>=|<=|>|<|~>)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/;

/** `[lowestMajor, highestMajor]` one clause allows, or undefined when not understood. */
function clauseRange(clause) {
  const m = CLAUSE.exec(clause.trim());
  if (!m) return undefined;
  const op = m[1] || '=';
  const major = Number(m[2]);
  const rest = Number(m[3] || 0) + Number(m[4] || 0);
  if (op === '!=') return [0, Infinity];
  if (op === '=') return [major, major];
  if (op === '~>') return m[3] === undefined ? undefined : [major, major];
  if (op === '>=' || op === '>') return [major, Infinity];
  if (op === '<=') return [0, major];
  return [0, rest === 0 ? major - 1 : major];
}

/** Major version every allowed provider version shares, or null when it cannot be resolved. */
function resolveMajor(constraints) {
  let lo = 0;
  let hi = Infinity;
  let seen = false;
  for (const text of constraints || []) {
    for (const clause of String(text).split(',')) {
      const range = clauseRange(clause);
      if (range === undefined) return null;
      lo = Math.max(lo, range[0]);
      hi = Math.min(hi, range[1]);
      seen = true;
    }
  }
  return seen && lo === hi && Number.isFinite(lo) ? lo : null;
}

module.exports = { resolveMajor };
