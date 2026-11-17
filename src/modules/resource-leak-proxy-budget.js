'use strict';
/**
 * The work budget of the proxy-stream rules (resource-leak-proxy-*.js). Every scan of function or file
 * text in those modules goes through this file: each helper charges the characters it reads, and once
 * the budget is spent it throws `BudgetSpent`, which scanProxyStream turns into "not checked". So no
 * scan can run uncharged, and no input can cost more than the budget and still come back checked.
 * Reviews of 9391bebb, 1416a774 and c6daa6da each found a new uncharged scan;
 * tests/resource-leak-proxy-bounded.test.js fails when a proxy module calls a text method directly.
 *
 * The budget is 200 units per character of the file plus a fixed 1e6, created before any scan.
 * Bracket and statement passes cost a few units per character; the rest is what a file's shape asks for.
 */

class BudgetSpent extends Error {}

const newBudget = (chars) => ({ n: 200 * chars + 1e6 });

/** Take `k` units; throws BudgetSpent once the budget is below zero. */
function charge(b, k) {
  b.n -= k;
  if (b.n < 0) throw new BudgetSpent('proxy-stream work budget spent');
}

/** re.test(s), charged the length of s. */
function test(b, re, s) {
  charge(b, s.length + 1);
  return re.test(s);
}

/** re.exec(s), charged the characters it moved over (from lastIndex for a global or sticky regex). */
function exec(b, re, s) {
  const from = re.global || re.sticky ? re.lastIndex : 0;
  const m = re.exec(s);
  charge(b, (m ? m.index + m[0].length : s.length) - from + 1);
  return m;
}

/** s.slice(a, e), charged its length. */
function slice(b, s, a, e = s.length) {
  const from = Math.max(0, Math.min(a, s.length));
  const to = Math.max(from, Math.min(e, s.length));
  charge(b, to - from + 1);
  return s.slice(from, to);
}

/** s.indexOf(sub, from), charged the distance searched. */
function indexOf(b, s, sub, from = 0) {
  const r = s.indexOf(sub, from);
  charge(b, (r < 0 ? s.length : r) - from + 1);
  return r;
}

/** s.replace(re, by), charged the length of s. */
function replace(b, s, re, by) {
  charge(b, s.length + 1);
  return s.replace(re, by);
}

/** s.split(sep), charged the length of s. */
function split(b, s, sep) {
  charge(b, s.length + 1);
  return s.split(sep);
}

/** s.trim(), charged the length of s. */
function trim(b, s) {
  charge(b, s.length + 1);
  return s.trim();
}

/** s.startsWith(sub, at), charged the length of sub. */
function startsWith(b, s, sub, at = 0) {
  charge(b, sub.length + 1);
  return s.startsWith(sub, at);
}

module.exports = {
  BudgetSpent, newBudget, charge, test, exec, slice, indexOf, replace, split, trim, startsWith,
};
