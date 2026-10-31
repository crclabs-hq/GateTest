/**
 * Typosquat detection - offline. Compares a declared dependency name with the
 * bundled, dated list of popular package names (popular-packages.json, made by
 * scripts/generate-popular-packages.js). No network at scan time.
 *
 * A name that is ITSELF on the popular list is never flagged (that list is the
 * allow-list of legitimate near-names: lodash-es sits beside lodash, both
 * popular, both quiet). Otherwise a name is a suspect when it is:
 *   - one edit (insert, delete, substitute, transpose) from a popular name
 *   - the same name after confusable folding (0/o, 1/l, rn/m, vv/w, ...)
 *   - the same name once separators (- _ .) and the scope slash are removed
 *     (cross_env vs cross-env, types-node vs @types/node)
 *   - a scope one edit from a popular scope with the same package part
 *     (@typse/node), or a scope fused into the name (@types-node/x)
 */
'use strict';

const data = require('./popular-packages.json');

const MIN_LEN = 5; // shorter names are too close to everything
const CONFUSABLE = [['rn', 'm'], ['vv', 'w'], ['cl', 'd'], ['0', 'o'], ['1', 'l'], ['i', 'l'], ['5', 's']];

function sets(rawList) {
  const list = rawList.map((n) => n.toLowerCase());
  const set = new Set(list);
  const fold = new Map();
  const squash = new Map();
  for (const n of list) {
    if (!fold.has(foldName(n))) fold.set(foldName(n), n);
    if (!squash.has(squashName(n))) squash.set(squashName(n), n);
  }
  const byLen = new Map();
  for (const n of list) {
    if (!byLen.has(n.length)) byLen.set(n.length, []);
    byLen.get(n.length).push(n);
  }
  const scopes = new Set(list.filter((n) => n[0] === '@').map((n) => n.split('/')[0]));
  return { set, fold, squash, byLen, scopes, list };
}

function foldName(name) {
  let s = name.toLowerCase();
  for (const [from, to] of CONFUSABLE) s = s.split(from).join(to);
  return s;
}

function squashName(name) {
  return name.toLowerCase().replace(/^@/, '').replace(/[-_./]/g, '');
}

/** True when a and b are at Damerau-Levenshtein (optimal string alignment) distance exactly 1. */
function withinOneEdit(a, b) {
  if (a === b) return false;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0;
  while (i < la && i < lb && a[i] === b[i]) i += 1;
  if (la === lb) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true; // substitution
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2); // transposition
  }
  const [long, short] = la > lb ? [a, b] : [b, a];
  return long.slice(i + 1) === short.slice(i); // insertion / deletion
}

const INDEX = { npm: sets(data.npm), pypi: sets(data.pypi) };

function normalize(ecosystem, name) {
  const n = String(name).trim().toLowerCase();
  return ecosystem === 'pypi' ? n.replace(/[-_.]+/g, '-') : n;
}

function nearest(ix, name) {
  if (name.length >= MIN_LEN) {
    const f = ix.fold.get(foldName(name));
    if (f && f !== name) return { target: f, kind: 'confusable-characters' };
    for (const cand of [name.length - 1, name.length, name.length + 1].flatMap((l) => ix.byLen.get(l) || [])) {
      if (withinOneEdit(name, cand)) return { target: cand, kind: 'one-edit' };
    }
  }
  return null;
}

/**
 * @param {'npm'|'pypi'} ecosystem
 * @param {string} rawName declared dependency name
 * @returns {{target: string, kind: string}|null}
 */
function checkTyposquat(ecosystem, rawName) {
  const ix = INDEX[ecosystem];
  if (!ix) return null;
  const name = normalize(ecosystem, rawName);
  if (!name || ix.set.has(name)) return null;
  if (/[^\x00-\x7f]/.test(name)) return { target: '(ascii name)', kind: 'non-ascii-characters' };
  if (ecosystem === 'pypi') return nearest(ix, name);
  const sq = ix.squash.get(squashName(name));
  if (sq && sq !== name && squashName(name).length >= MIN_LEN) return { target: sq, kind: 'separator-or-scope-confusion' };
  if (name[0] === '@') return scopeConfusion(ix, name) || nearest(ix, name);
  return nearest(ix, name);
}

function scopeConfusion(ix, name) {
  const [scope, rest] = name.split('/');
  if (!rest || ix.scopes.has(scope)) return null;
  for (const s of ix.scopes) {
    if (s.length >= MIN_LEN && withinOneEdit(scope, s) && ix.set.has(`${s}/${rest}`)) {
      return { target: `${s}/${rest}`, kind: 'scope-confusion' };
    }
  }
  return null;
}

module.exports = { checkTyposquat, withinOneEdit, foldName, squashName, POPULAR_SOURCES: data.sources };
