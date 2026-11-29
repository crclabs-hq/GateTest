'use strict';
/**
 * Calls the constant-flow engine models (src/core/const-flow.js): list, dict
 * and ConfigParser mutation and reads, and a few pure string methods.
 * Anything else is an unknown call: its arguments are consumed as scalars,
 * which POISONS any container passed to it (a callee may mutate it), and its
 * result is UNKNOWN.
 */

const F = require('./const-flow');

const { scalar, poison, isContainer, cset, keyOf, newCfg, CFG_CLASSES } = F;
const isNum = (x) => typeof x === 'number';
const one = (v) => (v && v.v.length === 1 ? v.v[0] : undefined);

/** Constant value of the only member, or undefined when the argument is not a single constant. */
function single(arg, S, evalNode) { return one(scalar(evalNode(arg, S))); }

function listCall(recv, m, n, S, ev) {
  const py = S.lang === 'py';
  const a0 = n.args[0];
  if (m === (py ? 'append' : 'add') && n.args.length === 1) {
    const v = scalar(ev(a0, S));
    if (S.pure) { poison(recv); return null; }
    recv.items.push(v);
    return null;
  }
  const idx = n.args.length <= 1 ? (a0 ? single(a0, S, ev) : -1) : undefined;
  const isRemove = m === (py ? 'pop' : 'remove');
  if (isRemove && isNum(idx) && Number.isInteger(idx) && !S.pure) {
    const at = idx < 0 ? recv.items.length + idx : idx;
    if (at >= 0 && at < recv.items.length) return recv.items.splice(at, 1)[0];
  }
  if (!py && m === 'get' && isNum(idx) && idx >= 0 && idx < recv.items.length) return recv.items[idx];
  poison(recv);
  return null;
}

function dictCall(recv, m, n, S, ev) {
  const py = S.lang === 'py';
  const k = n.args[0] ? single(n.args[0], S, ev) : undefined;
  if (m === 'get' && k !== undefined && (n.args.length === 1 || (py && n.args.length === 2))) {
    const hit = recv.m.get(keyOf(k));
    if (hit !== undefined) return hit;
    return n.args.length === 2 ? scalar(ev(n.args[1], S)) : null;
  }
  if (m === 'put' && !py && n.args.length === 2) {
    const v = scalar(ev(n.args[1], S));
    if (k !== undefined && !S.pure) { recv.m.set(keyOf(k), v); return null; }
  }
  poison(recv);
  return null;
}

// configparser lowercases option names (optionxform); section names are exact.
const opt = (s) => (typeof s === 'string' ? s.toLowerCase() : s);

function cfgCall(recv, m, n, S, ev) {
  const a = n.args.map((x) => single(x, S, ev));
  if (m === 'add_section' && n.args.length === 1 && a[0] !== undefined && !S.pure && !recv.secs.has(a[0])) {
    recv.secs.set(a[0], new Map());
    return null;
  }
  const sec = a[0] !== undefined && recv.secs.get(a[0]);
  if (m === 'set' && n.args.length === 3 && sec && a[1] !== undefined && !S.pure) {
    sec.set(opt(a[1]), scalar(ev(n.args[2], S)));
    return null;
  }
  if (m === 'get' && n.args.length === 2 && !n.kw.fallback && sec && a[1] !== undefined) {
    const hit = sec.get(opt(a[1]));
    return hit && hit.v.every((x) => typeof x === 'string' && !x.includes('%')) ? hit : null;
  }
  poison(recv);
  return null;
}

const STR_PURE = {
  py: {
    lower: (s) => s.toLowerCase(), upper: (s) => s.toUpperCase(), strip: (s) => s.trim(),
  },
  java: { toString: (s) => s, trim: (s) => s.trim(), toLowerCase: (s) => s.toLowerCase(), toUpperCase: (s) => s.toUpperCase() },
};

function strCall(recv, m, n, S, ev) {
  const strs = recv.v.every((x) => typeof x === 'string');
  const pure = STR_PURE[S.lang][m];
  if (strs && pure && n.args.length === 0) return cset(recv.v.map(pure));
  const args = n.args.map((x) => scalar(ev(x, S)));
  if (!strs || args.some((x) => !x)) return null;
  if (S.lang === 'java' && m === 'charAt' && args.length === 1) {
    return cset(recv.v.flatMap((s) => args[0].v.map((i) => s[i])).filter((c) => c !== undefined));
  }
  if (S.lang === 'py' && (m === 'startswith' || m === 'endswith') && args.length === 1) {
    return cset(recv.v.flatMap((s) => args[0].v.map((p) => (typeof p === 'string' ? s[m === 'startswith' ? 'startsWith' : 'endsWith'](p) : undefined))).filter((x) => x !== undefined));
  }
  if (S.lang === 'java' && m === 'equals' && args.length === 1) {
    return cset(recv.v.flatMap((s) => args[0].v.map((p) => s === p)));
  }
  return null;
}

function newCfgIfConstructor(f, n) {
  const name = f.t === 'name' ? f.n : (f.t === 'attr' ? f.n : null);
  return name && CFG_CLASSES.has(name) && !n.args.length && !Object.keys(n.kw).length ? newCfg() : null;
}

function evalCall(n, S, ev) {
  const f = n.f;
  if (f.t === 'attr') {
    const recv = ev(f.o, S);
    if (isContainer(recv) && !recv.poison) {
      if (recv.k === 'list') return listCall(recv, f.n, n, S, ev);
      if (recv.k === 'dict') return dictCall(recv, f.n, n, S, ev);
      return cfgCall(recv, f.n, n, S, ev);
    }
    if (recv && recv.k === 'c') return strCall(recv, f.n, n, S, ev);
    if (S.lang === 'py') { const c = newCfgIfConstructor(f, n); if (c) return c; }
  } else if (S.lang === 'py') {
    const c = newCfgIfConstructor(f, n);
    if (c) return c;
  }
  for (const a of n.args) scalar(ev(a, S));
  for (const a of Object.values(n.kw || {})) scalar(ev(a, S));
  return null;
}

module.exports = { evalCall };
