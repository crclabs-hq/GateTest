/**
 * Minimal npm range matcher (no dependency added), a port of node-semver's
 * range rules: x-ranges, ~, ^, hyphen ranges, || sets, and the prerelease rule
 * (a prerelease version only satisfies a set that has a comparator with a
 * prerelease on the SAME major.minor.patch).
 *
 * satisfies() returns true, false, or null when the range or version is not
 * one we can judge (dist-tags like `latest`, URLs, junk) - callers treat null
 * as "not checked", never as drift. It never throws.
 */
'use strict';

const NUM = '(?:0|[1-9]\\d*)';
const PRE = '(?:-([0-9A-Za-z.-]+))?(?:\\+[0-9A-Za-z.-]+)?';
const VER = new RegExp(`^[v=\\s]*(${NUM})\\.(${NUM})\\.(${NUM})${PRE}\\s*$`);
const PARTIAL = new RegExp(`^[v=\\s]*(x|X|\\*|${NUM})(?:\\.(x|X|\\*|${NUM})(?:\\.(x|X|\\*|${NUM})${PRE})?)?\\s*$`);
const TOKEN = /^(<=|>=|<|>|=|\^|~)?\s*(\S+)$/;

const isX = (s) => s === undefined || s === 'x' || s === 'X' || s === '*';

function parseVersion(v) {
  const m = VER.exec(String(v));
  return m ? { n: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] } : null;
}

function cmpPre(a, b) {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (a[i] === undefined) return -1;
    if (b[i] === undefined) return 1;
    const an = /^\d+$/.test(a[i]);
    const bn = /^\d+$/.test(b[i]);
    if (an && bn) { if (Number(a[i]) !== Number(b[i])) return Number(a[i]) < Number(b[i]) ? -1 : 1; }
    else if (an) return -1;
    else if (bn) return 1;
    else if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function cmp(a, b) {
  for (let i = 0; i < 3; i += 1) if (a.n[i] !== b.n[i]) return a.n[i] < b.n[i] ? -1 : 1;
  return cmpPre(a.pre, b.pre);
}

const V = (M, m, p, pre) => ({ n: [Number(M), Number(m), Number(p)], pre: pre ? pre.split('.') : [] });
const LT0 = (M, m, p) => ({ op: '<', v: V(M, m, p, '0') });
const GE = (M, m, p, pre) => ({ op: '>=', v: V(M, m, p, pre) });

/** One token -> comparators; [] means "any"; null means unparseable. */
function expandToken(op, M, m, p, pre) {
  if (isX(M)) return op === '>' || op === '<' ? [LT0(0, 0, 0)] : [];
  const xm = isX(m);
  const xp = isX(p);
  if (op === '~') {
    if (xm) return [GE(M, 0, 0), LT0(+M + 1, 0, 0)];
    return [GE(M, m, xp ? 0 : p, pre), LT0(M, +m + 1, 0)];
  }
  if (op === '^') {
    if (xm) return [GE(M, 0, 0), LT0(+M + 1, 0, 0)];
    if (xp) return [GE(M, m, 0), +M === 0 ? LT0(M, +m + 1, 0) : LT0(+M + 1, 0, 0)];
    const hi = +M !== 0 ? LT0(+M + 1, 0, 0) : (+m === 0 ? LT0(M, m, +p + 1) : LT0(M, +m + 1, 0));
    return [GE(M, m, p, pre), hi];
  }
  const plain = op === '' || op === '=';
  if (!xm && !xp) return [{ op: plain ? '=' : op, v: V(M, m, p, pre) }];
  if (plain) return xm ? [GE(M, 0, 0), LT0(+M + 1, 0, 0)] : [GE(M, m, 0), LT0(M, +m + 1, 0)];
  if (op === '>') return xm ? [GE(+M + 1, 0, 0)] : [GE(M, +m + 1, 0)];
  if (op === '<=') return [xm ? LT0(+M + 1, 0, 0) : LT0(M, +m + 1, 0)];
  if (op === '<') return [LT0(M, xm ? 0 : m, 0)];
  return [GE(M, xm ? 0 : m, 0)]; // >=
}

function expandHyphen(from, to) {
  const f = PARTIAL.exec(from);
  const t = PARTIAL.exec(to);
  if (!f || !t) return null;
  const lo = isX(f[1]) ? [] : [GE(f[1], isX(f[2]) ? 0 : f[2], isX(f[3]) ? 0 : f[3], f[4])];
  let hi;
  if (isX(t[1])) hi = [];
  else if (isX(t[2])) hi = [LT0(+t[1] + 1, 0, 0)];
  else if (isX(t[3])) hi = [LT0(t[1], +t[2] + 1, 0)];
  else hi = [{ op: '<=', v: V(t[1], t[2], t[3], t[4]) }];
  return lo.concat(hi);
}

function parseSet(set) {
  const hy = /^\s*(\S+)\s+-\s+(\S+)\s*$/.exec(set);
  if (hy) return expandHyphen(hy[1], hy[2]);
  const toks = set.replace(/(<=|>=|<|>|=|\^|~)\s+/g, '$1').trim().split(/\s+/).filter(Boolean);
  const out = [];
  for (const tok of toks) {
    const m = TOKEN.exec(tok);
    const p = m && PARTIAL.exec(m[2]);
    if (!p) return null;
    out.push(...expandToken(m[1] || '', p[1], p[2], p[3], p[4]));
  }
  return out;
}

function test(c, ver) {
  const r = cmp(ver, c.v);
  return { '=': r === 0, '>': r > 0, '>=': r >= 0, '<': r < 0, '<=': r <= 0 }[c.op];
}

function testSet(comps, ver) {
  if (!comps.every((c) => test(c, ver))) return false;
  if (!ver.pre.length) return true;
  return comps.some((c) => c.v.pre.length && c.v.n[0] === ver.n[0] && c.v.n[1] === ver.n[1] && c.v.n[2] === ver.n[2]);
}

/** @returns {boolean|null} */
function satisfies(version, range) {
  try {
    const ver = parseVersion(version);
    if (!ver) return null;
    const sets = String(range).split('||').map(parseSet);
    if (sets.some((s) => s === null)) return null;
    // node-semver: an any-version set in a multi-set range replaces the rest.
    const effective = sets.length > 1 && sets.some((s) => s.length === 0) ? [[]] : sets;
    return effective.some((s) => testSet(s, ver));
  } catch {
    return null;
  }
}

module.exports = { satisfies, parse: parseVersion, cmp };
