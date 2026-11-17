'use strict';
/**
 * The work budget of the proxy-stream rules (resource-leak-proxy-*.js). Every scan of function or file
 * text in those modules goes through this file: each helper charges the characters it reads, and once
 * the budget is spent it throws `BudgetSpent`, which scanProxyStream turns into "not checked". So no
 * scan can run uncharged, and no input can cost more than the budget and still come back checked.
 * Names are hashed only here (id): every Map and Set in those modules is keyed by ids, offsets or
 * constants, never by text of the input. Reviews of 9391bebb, 1416a774, c6daa6da and 892b13f1 each found
 * a new uncharged path; tests/resource-leak-proxy-bounded.test.js fails when a proxy module reads, builds
 * or hashes input text another way (a source rule), or keys a Map or Set by it at run time. Hand-written
 * character loops (`s[i]`) are outside the source rule; each charges its own steps.
 *
 * The budget is 200 units per character of the file plus a fixed 1e6, created before any scan.
 * Bracket and statement passes cost a few units per character; the rest is what a file's shape asks for.
 */

class BudgetSpent extends Error {}

const newBudget = (chars) => ({ n: 200 * chars + 1e6, byHash: new Map(), names: [null], tuples: new Map(), tupleCount: 0 });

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

/**
 * A small integer id (from 1) for name `s`, the same for equal names in one file. Every Map or Set in the
 * proxy modules is keyed by ids or offsets, never by a name: hashing a name per lookup was uncharged, and
 * V8 hashes a string longer than 16383 characters by its length alone, so long names collided and every
 * lookup compared them (review of 892b13f1: a 8300-character name under 4000 blocks took 20.6 s). The
 * hash here is our own, over every character, charged with each comparison.
 */
function id(b, s) {
  charge(b, s.length + 1);
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  h >>>= 0;
  let bucket = b.byHash.get(h);
  if (!bucket) { bucket = []; b.byHash.set(h, bucket); }
  for (let i = 0; i < bucket.length; i += 1) {
    charge(b, s.length + 1);
    if (b.names[bucket[i]] === s) return bucket[i];
  }
  b.names.push(s);
  bucket.push(b.names.length - 1);
  return b.names.length - 1;
}

/** A small integer id for a tuple of integers (ids, offsets, flags), the same for equal tuples in one file. */
function key(b, ...ints) {
  charge(b, ints.length + 1);
  if (!b.tuples.has(ints.length)) b.tuples.set(ints.length, new Map()); // tuples of each length apart: no tuple is a prefix of another
  let level = b.tuples.get(ints.length);
  for (let i = 0; i < ints.length - 1; i += 1) {
    if (!level.has(ints[i])) level.set(ints[i], new Map());
    level = level.get(ints[i]);
  }
  const last = ints[ints.length - 1];
  if (!level.has(last)) { b.tupleCount += 1; level.set(last, b.tupleCount); }
  return level.get(last);
}

/** s.toLowerCase(), charged the length of s. */
function lower(b, s) {
  charge(b, s.length + 1);
  return s.toLowerCase();
}

const STRING_METHODS = {
  includes: (s, a) => s.includes(a[0], a[1]),
  startsWith: (s, a) => s.startsWith(a[0], a[1]),
  endsWith: (s, a) => s.endsWith(a[0], a[1]),
  indexOf: (s, a) => s.indexOf(a[0], a[1]),
  toLowerCase: (s) => s.toLowerCase(),
  toUpperCase: (s) => s.toUpperCase(),
  trim: (s) => s.trim(),
  split: (s, a) => s.split(a[0], a[1]),
  slice: (s, a) => s.slice(a[0], a[1]),
  toString: (s) => s.toString(),
};
/**
 * The guard evaluator's string builtins: `s.<method>(...args)` for the methods it reads, on primitive
 * values (literals of the guard text), charged the length of `s` and of each string argument.
 */
function stringMethod(b, s, method, args) {
  let k = s.length + 1;
  for (let i = 0; i < args.length; i += 1) if (typeof args[i] === 'string') k += args[i].length;
  charge(b, k);
  return STRING_METHODS[method](s, args);
}

const BUILTINS = {
  Number: (a) => Number(a[0]), parseInt: (a) => parseInt(a[0], a[1]), parseFloat: (a) => parseFloat(a[0]), String: (a) => String(a[0]), Boolean: (a) => Boolean(a[0]),
};
/** The guard evaluator's numeric and string conversions, charged the length of each string argument. */
function builtin(b, name, args) {
  let k = 1;
  for (let i = 0; i < args.length; i += 1) if (typeof args[i] === 'string') k += args[i].length;
  charge(b, k);
  return BUILTINS[name](args);
}

module.exports = {
  BudgetSpent, newBudget, charge, test, exec, slice, indexOf, replace, split, trim, startsWith, id, key, lower, stringMethod, builtin,
  STRING_METHOD_NAMES: new Set(Object.keys(STRING_METHODS)), BUILTIN_NAMES: new Set(Object.keys(BUILTINS)),
};
