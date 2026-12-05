'use strict';
/**
 * Constant-flow engine: the value lattice and expression evaluator behind
 * the "this sink argument is provably a constant" proofs (Python
 * eval/exec/pickle/yaml, Java sql-concat). Intra-procedural constant
 * propagation: it never answers "this is tainted", only "every value this
 * name can hold at this point is a compile-time constant".
 *
 * A value is `null` (UNKNOWN, the default for everything it cannot read), a
 * constant set { k: 'c', v: [primitives] } (at most MAX_SET members, the
 * branches of an undecidable condition joined), or a container (list, dict,
 * ConfigParser) with identity, so `b = a; b.append(x)` is seen through the
 * alias. A container that is used in a way this file does not model is
 * POISONED: every later read of it is UNKNOWN, so an unmodelled mutation can
 * only cost a proof, never forge one.
 *
 * The statement walkers live in const-flow-python.js and const-flow-java.js;
 * the grammar in const-flow-parse.js.
 */

const MAX_SET = 16;
const PRIMS = new Set(['int', 'char', 'long', 'double', 'boolean', 'byte', 'short', 'float']);
const JAVA_MAPS = new Set(['HashMap', 'LinkedHashMap', 'TreeMap', 'Hashtable', 'ConcurrentHashMap']);
const JAVA_LISTS = new Set(['ArrayList', 'LinkedList', 'Vector']);
const CFG_CLASSES = new Set(['ConfigParser', 'RawConfigParser', 'SafeConfigParser']);

let nextId = 1;
const cset = (arr) => {
  const v = [...new Set(arr)];
  return v.length > 0 && v.length <= MAX_SET ? { k: 'c', v } : null;
};
const isContainer = (v) => Boolean(v) && (v.k === 'list' || v.k === 'dict' || v.k === 'cfg');
const poison = (v) => { if (isContainer(v)) v.poison = true; };
/** A value consumed as a plain scalar: a container used that way is poisoned. */
function scalar(v) {
  if (isContainer(v)) { poison(v); return null; }
  return v || null;
}
const newList = () => ({ k: 'list', id: nextId++, items: [], poison: false });
const newDict = () => ({ k: 'dict', id: nextId++, m: new Map(), poison: false });
const newCfg = () => ({ k: 'cfg', id: nextId++, secs: new Map(), poison: false });
const keyOf = (p) => `${typeof p}:${p}`;
const newState = (lang) => ({ vars: new Map(), lang, pure: false });

function pairs(a, b, fn) {
  const out = [];
  for (const x of a.v) for (const y of b.v) {
    const r = fn(x, y);
    if (r === undefined) return null;
    out.push(r);
  }
  return cset(out);
}
const isNum = (x) => typeof x === 'number';
const isStr = (x) => typeof x === 'string';

function arith(op, lang, x, y) {
  if (op === '+') {
    if (isStr(x) && isStr(y)) return x + y;
    return isNum(x) && isNum(y) ? x + y : undefined;
  }
  if (!isNum(x) || !isNum(y)) return undefined;
  if (op === '-') return x - y;
  if (op === '*') return x * y;
  if (y === 0) return undefined;
  if (op === '/') return lang === 'java' && Number.isInteger(x) && Number.isInteger(y) ? Math.trunc(x / y) : x / y;
  if (op === '//') return Math.floor(x / y);
  if (op === '%') return lang === 'py' ? ((x % y) + y) % y : x % y;
  return undefined;
}

const sameKind = (x, y) => typeof x === typeof y;
function compare(op, x, y) {
  if (op === '==') return sameKind(x, y) ? x === y : false;
  if (op === '!=') return sameKind(x, y) ? x !== y : true;
  if (!sameKind(x, y) || typeof x === 'boolean') return undefined;
  return { '<': x < y, '>': x > y, '<=': x <= y, '>=': x >= y }[op];
}

function containsOp(op, l, r) {
  const neg = op === 'not in';
  if (r && r.k === 'c') return pairs(l, r, (x, y) => (isStr(x) && isStr(y) ? y.includes(x) !== neg : undefined));
  if (!r || r.poison || !isContainer(r)) return null;
  if (r.k === 'dict') return cset(l.v.map((x) => r.m.has(keyOf(x)) !== neg));
  if (r.k !== 'list' || r.items.some((it) => !it)) return null;
  return cset(l.v.map((x) => r.items.some((it) => it.v.includes(x)) !== neg));
}

const truthy = (lang, x) => (lang === 'py' ? Boolean(x) : x === true);

/** Kleene truth of an expression node: true, false, or null (undecided). */
function truth(n, S) {
  if (n.t === 'bool') {
    const l = truth(n.l, S);
    const r = truth(n.r, S);
    if (n.op === 'and') return l === false || r === false ? false : (l === true && r === true ? true : null);
    return l === true || r === true ? true : (l === false && r === false ? false : null);
  }
  if (n.t === 'un' && n.op === '!') { const t = truth(n.e, S); return t === null ? null : !t; }
  const v = scalar(evalNode(n, S));
  if (!v) return null;
  if (S.lang === 'java' && v.v.some((x) => typeof x !== 'boolean')) return null;
  const all = v.v.map((x) => truthy(S.lang, x));
  if (all.every(Boolean)) return true;
  return all.some(Boolean) ? null : false;
}

function union(a, b) {
  return a && b && a.k === 'c' && b.k === 'c' ? cset([...a.v, ...b.v]) : null;
}

function sliceStr(s, lo, hi) {
  const n = s.length;
  const norm = (x, d) => (x === null ? d : Math.max(0, Math.min(n, x < 0 ? n + x : x)));
  return s.slice(norm(lo, 0), norm(hi, n));
}

function evalIndex(n, S) {
  const o = evalNode(n.o, S);
  const iv = scalar(evalNode(n.i, S));
  if (!iv || !o || o.poison) { scalar(o); return null; }
  const at = (len, x) => (isNum(x) && Number.isInteger(x) ? (x < 0 ? len + x : x) : -1);
  if (o.k === 'c') {
    return pairs(o, iv, (s, x) => (isStr(s) && at(s.length, x) >= 0 && at(s.length, x) < s.length ? s[at(s.length, x)] : undefined));
  }
  if (o.k === 'dict') {
    const hits = iv.v.map((x) => o.m.get(keyOf(x)));
    return hits.every((h) => h && h.k === 'c') ? cset(hits.flatMap((h) => h.v)) : null;
  }
  if (o.k === 'list') {
    const hits = iv.v.map((x) => o.items[at(o.items.length, x)]);
    return hits.every((h) => h && h.k === 'c') ? cset(hits.flatMap((h) => h.v)) : null;
  }
  return null;
}

function evalSlice(n, S) {
  const o = scalar(evalNode(n.o, S));
  const lo = n.lo ? scalar(evalNode(n.lo, S)) : cset([null]);
  const hi = n.hi ? scalar(evalNode(n.hi, S)) : cset([null]);
  if (!o || !lo || !hi || o.v.some((x) => !isStr(x))) return null;
  const out = [];
  for (const s of o.v) for (const a of lo.v) for (const b of hi.v) {
    if ((a !== null && !isNum(a)) || (b !== null && !isNum(b))) return null;
    out.push(sliceStr(s, a, b));
  }
  return cset(out);
}

function evalNode(n, S) {
  switch (n.t) {
    case 'num': return cset([n.v]);
    case 'str': return cset([n.v]);
    case 'name': return S.vars.get(n.n) || null;
    case 'attr': scalar(evalNode(n.o, S)); return null;
    case 'cast': return n.prim ? (scalar(evalNode(n.e, S)), null) : evalNode(n.e, S);
    case 'bin': {
      const l = scalar(evalNode(n.l, S));
      const r = scalar(evalNode(n.r, S));
      return l && r ? pairs(l, r, (x, y) => arith(n.op, S.lang, x, y)) : null;
    }
    case 'un': {
      if (n.op === '!') { const t = truth(n, S); return t === null ? null : cset([t]); }
      const v = scalar(evalNode(n.e, S));
      return v && v.v.every(isNum) ? cset(v.v.map((x) => (n.op === '-' ? -x : x))) : null;
    }
    case 'cmp': {
      const l = scalar(evalNode(n.l, S));
      const r = n.op === 'in' || n.op === 'not in' ? evalNode(n.r, S) : scalar(evalNode(n.r, S));
      if (!l || !r) { scalar(r); return null; }
      if (n.op === 'in' || n.op === 'not in') return containsOp(n.op, l, r);
      return pairs(l, r, (x, y) => compare(n.op, x, y));
    }
    case 'bool': { const t = truth(n, S); return t === null ? null : cset([t]); }
    case 'cond': return evalCond(n, S);
    case 'list': return evalListLiteral(n, S);
    case 'dict': return evalDictLiteral(n, S);
    case 'idx': return evalIndex(n, S);
    case 'slice': return evalSlice(n, S);
    case 'new': return evalNew(n, S);
    case 'call': return require('./const-flow-calls').evalCall(n, S, evalNode);
    default: return null;
  }
}

function evalCond(n, S) {
  const t = truth(n.c, S);
  if (t === true) return evalNode(n.a, S);
  if (t === false) return evalNode(n.b, S);
  const was = S.pure;
  S.pure = true;
  const a = scalar(evalNode(n.a, S));
  const b = scalar(evalNode(n.b, S));
  S.pure = was;
  return union(a, b);
}

function evalListLiteral(n, S) {
  const l = newList();
  for (const it of n.items) l.items.push(scalar(evalNode(it, S)));
  return l;
}

function evalDictLiteral(n, S) {
  const d = newDict();
  for (const [k, v] of n.pairs) {
    const kv = scalar(evalNode(k, S));
    const vv = scalar(evalNode(v, S));
    if (kv && kv.v.length === 1) d.m.set(keyOf(kv.v[0]), vv); else d.poison = true;
  }
  return d;
}

function evalNew(n, S) {
  for (const a of n.args) scalar(evalNode(a, S));
  if (n.args.length) return null;
  if (JAVA_MAPS.has(n.cls)) return newDict();
  return JAVA_LISTS.has(n.cls) ? newList() : null;
}

// --- state copies and joins ---------------------------------------------

function cloneValue(v, memo) {
  if (!isContainer(v)) return v;
  if (memo.has(v)) return memo.get(v);
  const c = { ...v };
  memo.set(v, c);
  if (v.k === 'list') c.items = v.items.map((x) => x);
  else if (v.k === 'dict') c.m = new Map(v.m);
  else c.secs = new Map([...v.secs].map(([s, m]) => [s, new Map(m)]));
  return c;
}

function cloneState(S) {
  const memo = new Map();
  const vars = new Map();
  for (const [k, v] of S.vars) vars.set(k, cloneValue(v, memo));
  return { vars, lang: S.lang, pure: S.pure };
}

const stable = (v) => JSON.stringify(v, (k, x) => (x instanceof Map ? [...x] : x));

function joinValues(vals) {
  if (vals.some((v) => !v)) return null;
  if (vals.every((v) => v.k === 'c')) return cset(vals.flatMap((v) => v.v));
  const first = vals[0];
  if (!vals.every((v) => isContainer(v) && v.id === first.id)) return null;
  if (!vals.every((v) => stable(v) === stable(first))) first.poison = true;
  return first;
}

/** The state where the live branches meet. An empty list is unreachable code: UNKNOWN everywhere. */
function joinStates(states, lang) {
  const out = newState(lang);
  if (!states.length) return out;
  const names = new Set(states.flatMap((s) => [...s.vars.keys()]));
  for (const name of names) {
    const v = joinValues(states.map((s) => s.vars.get(name) || null));
    if (v) out.vars.set(name, v);
  }
  return out;
}

module.exports = {
  evalNode, truth, newState, cloneState, joinStates, cset, scalar, poison, isContainer, newList, newDict, newCfg, keyOf, PRIMS, CFG_CLASSES,
};
