/**
 * Minimal npm range matcher (no dependency added). satisfies() returns true,
 * false, or null when the range or version is not one we can judge - callers
 * treat null as "not checked", never as drift.
 */
'use strict';

const VER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parse(v) {
  const m = VER.exec(String(v).trim());
  return m ? { n: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || null } : null;
}

function cmp(a, b) {
  for (let i = 0; i < 3; i += 1) if (a.n[i] !== b.n[i]) return a.n[i] < b.n[i] ? -1 : 1;
  if (a.pre === b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  return a.pre < b.pre ? -1 : 1;
}

function partial(s) {
  const m = /^[v=]*(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s);
  if (!m) return null;
  const num = (x) => (x === undefined || /[xX*]/.test(x) ? null : Number(x));
  return { major: num(m[1]), minor: num(m[2]), patch: num(m[3]), pre: m[4] || null };
}

function lowOf(p) {
  return { n: [p.major || 0, p.minor || 0, p.patch || 0], pre: p.pre };
}

/** [lo, hi) bounds, hi exclusive; null hi means unbounded. */
function expand(op, p) {
  if (p.major === null) return op === '<' ? null : [{ n: [0, 0, 0], pre: null }, null, true];
  const lo = lowOf(p);
  const bump = (i) => { const n = [p.major, p.minor || 0, p.patch || 0]; n[i] += 1; for (let j = i + 1; j < 3; j += 1) n[j] = 0; return { n, pre: null }; };
  if (op === '^') {
    const i = p.major > 0 || p.minor === null ? 0 : (p.minor > 0 || p.patch === null ? 1 : 2);
    return [lo, bump(i)];
  }
  if (op === '~') return [lo, bump(p.minor === null ? 0 : 1)];
  if (op === '') {
    if (p.minor === null) return [lo, bump(0)];
    if (p.patch === null) return [lo, bump(1)];
    return [lo, bump(2)];
  }
  return [lo, null];
}

function comparator(tok, ver) {
  const m = /^(\^|~|>=|<=|>|<|=)?(.+)$/.exec(tok);
  const p = m && partial(m[2]);
  if (!p) return null;
  const op = m[1] || '';
  const b = expand(op === '=' ? '' : op, p);
  if (!b) return null;
  const [lo, hi] = b;
  if (op === '>=') return cmp(ver, lo) >= 0;
  if (op === '>') {
    return p.patch !== null ? cmp(ver, lo) > 0 : cmp(ver, expand('', p)[1]) >= 0;
  }
  if (op === '<') return cmp(ver, lo) < 0;
  if (op === '<=') return p.patch !== null ? cmp(ver, lo) <= 0 : cmp(ver, expand('', p)[1]) < 0;
  return cmp(ver, lo) >= 0 && (!hi || cmp(ver, hi) < 0);
}

function satisfiesSet(set, ver) {
  const src = set.trim().replace(/\s+-\s+/, ' HYPHEN ').replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1');
  const toks = src.split(/\s+/).filter(Boolean);
  const h = toks.indexOf('HYPHEN');
  const list = h > 0 ? [`>=${toks[h - 1]}`, `<=${toks[h + 1]}`] : toks;
  let all = true;
  for (const t of list) {
    const r = comparator(t, ver);
    if (r === null) return null;
    if (!r) all = false;
  }
  return all;
}

/** @returns {boolean|null} */
function satisfies(version, range) {
  const ver = parse(version);
  if (!ver) return null;
  const r = String(range).trim();
  if (r === '' || r === '*' || r === 'latest') return true;
  let unknown = false;
  for (const set of r.split('||')) {
    const res = satisfiesSet(set, ver);
    if (res === null) unknown = true;
    else if (res && !(ver.pre && !/\d+\.\d+\.\d+-/.test(set))) return true;
  }
  return unknown ? null : false;
}

module.exports = { satisfies, parse };
