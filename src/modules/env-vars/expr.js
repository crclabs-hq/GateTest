'use strict';
/**
 * Expression-level reasoning for the envVars guard analysis. A read is guarded
 * only when a test of THAT variable provably excludes `undefined` on every path
 * to it; when unsure, it is unguarded (an error, as before this analysis).
 *
 * `scan` walks the tokens of an expression once, left to right, with one frame
 * per bracket group. Each frame keeps what is proven for the position it is at:
 *   - the finished `&&` operands of the current `||` operand (true => defined),
 *   - the finished `||` operands (false => defined),
 *   - the ternary / `if` conditions it sits inside.
 * `condClass` answers, for a COMPLETE condition: which keys are defined when it
 * is true (`pos`) and when it is false (`neg`). Only these tests count:
 *   X, !!X, X != null, X != undefined, X !== undefined, typeof X !== 'undefined',
 *   typeof X === 'string'  (true => defined), and their exact negations (false =>
 *   defined). `X !== ''`, `X !== 'off'`, `X !== null`, `X === ''`, `X === null`
 *   and `typeof X === 'undefined'` as an entering test pass `undefined` through.
 */

const EMPTY = Object.freeze({ pos: new Set(), neg: new Set() });
const TOKEN_RE = /\s+|(process\s*\.\s*env|(?<![\w$.])env)(?:\s*\.\s*([A-Z][A-Z0-9_]+|npm_config_[a-zA-Z0-9_]+)\b|\s*\[\s*(['"`])([A-Z][A-Z0-9_]+|npm_config_[a-zA-Z0-9_]+)\3\s*\])|([A-Za-z_$][\w$]*)|(\d[\w.]*)|(['"`])((?:(?!\7)[^\n])*)\7|(===|!==|&&=|\|\|=|\?\?=|\.\.\.|==|!=|<=|>=|&&|\|\||\?\?|\?\.|=>|\*\*|[-+*/%&|^]=|[\s\S])/gy;
const RESET_WORDS = new Set(['return', 'throw', 'yield', 'await', 'case', 'else', 'do', 'in', 'of']);
const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '||=', '&&=', '??=', '=>']);
const MAX_TOKENS = 1200;

// Source text, strings put back: the mask keeps a literal's quotes and blanks
// what is between them, the raw text still holds it (same offsets).
function unmask(masked, raw) {
  if (!/['"`]/.test(masked)) return masked;
  let out = '';
  let i = 0;
  while (i < masked.length) {
    const c = masked[i];
    if (c === '\'' || c === '"' || c === '`') {
      const j = masked.indexOf(c, i + 1);
      if (j !== -1 && /^ *$/.test(masked.slice(i + 1, j))) { out += c + raw.slice(i + 1, j) + c; i = j + 1; continue; }
    }
    out += c;
    i += 1;
  }
  return out;
}

// Tokens of `src`: env references (`ref`, value = the key), watched identifiers
// (`ref`, value = '@name'), other identifiers, numbers, strings and operators.
function tokenize(src, watch) {
  const out = [];
  TOKEN_RE.lastIndex = 0;
  let m;
  while (out.length < MAX_TOKENS && (m = TOKEN_RE.exec(src)) !== null) {
    if (m[0] === '' ) { TOKEN_RE.lastIndex += 1; continue; }
    if (m[1] !== undefined) out.push({ t: 'ref', v: m[2] || m[4] });
    else if (m[5] !== undefined) {
      const prev = out[out.length - 1];
      const watched = watch && watch.has(m[5]) && !(prev && prev.t === 'op' && prev.v === '.');
      out.push(watched ? { t: 'ref', v: `@${m[5]}` } : { t: 'id', v: m[5] });
    } else if (m[6] !== undefined) out.push({ t: 'num', v: m[6] });
    else if (m[7] !== undefined) out.push({ t: 'str', v: m[8] });
    else if (m[9] !== undefined) {
      if (m[9].trim() !== '') out.push({ t: 'op', v: m[9] });
    }
  }
  return out;
}

const one = (r) => ({ pos: new Set([r]), neg: new Set() });
const only = (r, side) => (side === 'pos' ? one(r) : { pos: new Set(), neg: new Set([r]) });
const swap = (c) => ({ pos: c.neg, neg: c.pos });

// The class of ONE operand: `X`, `X != null`, `typeof X !== 'undefined'`, a closed
// group, any of them under `!`. Everything else is EMPTY: no claim.
function leafClass(toks) {
  let n = 0;
  while (n < toks.length && toks[n].t === 'op' && toks[n].v === '!') n += 1;
  const rest = toks.slice(n);
  const c = baseClass(rest);
  return n % 2 === 1 ? swap(c) : c;
}

function baseClass(r) {
  if (r.length === 1 && r[0].t === 'grp') return r[0].cls;
  if (r.length === 1 && r[0].t === 'ref') return one(r[0].v);
  if (r.length === 3 && r[0].t === 'ref' && r[1].t === 'op' && r[2].t === 'id') return nullTest(r[0].v, r[1].v, r[2].v);
  if (r.length === 4 && r[0].v === 'typeof' && r[1].t === 'ref' && r[2].t === 'op' && r[3].t === 'str') {
    return typeofTest(r[1].v, r[2].v, r[3].v);
  }
  return EMPTY;
}

function nullTest(ref, op, word) {
  if (word !== 'undefined' && word !== 'null') return EMPTY;
  if ((op === '!=' ) || (op === '!==' && word === 'undefined')) return only(ref, 'pos');
  if ((op === '==') || (op === '===' && word === 'undefined')) return only(ref, 'neg');
  return EMPTY;
}

function typeofTest(ref, op, lit) {
  if (lit === 'undefined') return op === '!==' ? only(ref, 'pos') : op === '===' ? only(ref, 'neg') : EMPTY;
  if (lit === 'string') return op === '===' ? only(ref, 'pos') : op === '!==' ? only(ref, 'neg') : EMPTY;
  return EMPTY;
}

const union = (a, b) => { if (!b.size) return a; const o = new Set(a); for (const k of b) o.add(k); return o; };
const inter = (a, b) => { const o = new Set(); for (const k of a) if (b.has(k)) o.add(k); return o; };
function andRun(list) { // all true => every pos; false => some false => only the common neg
  if (list.length === 1) return list[0];
  let pos = new Set();
  let neg = list[0].neg;
  for (const c of list) { pos = union(pos, c.pos); neg = inter(neg, c.neg); }
  return { pos, neg };
}
function orRun(list) { // all false => every neg; true => some true => only the common pos
  if (list.length === 1) return list[0];
  let neg = new Set();
  let pos = list[0].pos;
  for (const c of list) { neg = union(neg, c.neg); pos = inter(pos, c.pos); }
  return { pos, neg };
}

const newFrame = (inh) => ({ inh, disj: [], conj: [], cur: [], tern: [], poison: false });
function reset(f) { f.disj = []; f.conj = []; f.cur = []; f.poison = false; }
function leaf(f) { const c = leafClass(f.cur); f.cur = []; return c; }
function classOf(f) {
  if (f.poison) return EMPTY;
  return orRun([...f.disj, andRun([...f.conj, leafClass(f.cur)])]);
}
// What holds for an operand that starts now: the inherited facts, the finished
// `&&` operands (true) and the finished `||` operands (false).
function factsNow(f) {
  let k = f.inh;
  for (const c of f.conj) k = union(k, c.pos);
  for (const c of f.disj) k = union(k, c.neg);
  return k;
}

function onOperator(f, v) {
  if (v === '&&') f.conj.push(leaf(f));
  else if (v === '||') { f.disj.push(andRun([...f.conj, leaf(f)])); f.conj = []; }
  else if (v === '??') { reset(f); f.poison = true; }
  else if (v === '?') {
    const c = classOf(f);
    f.tern.push({ base: f.inh, neg: c.neg });
    f.inh = union(f.inh, c.pos);
    reset(f);
  } else if (v === ':') {
    const t = f.tern.pop();
    if (t) f.inh = union(t.base, t.neg);
    reset(f);
  } else if (v === ',' || ASSIGN_OPS.has(v)) reset(f);
  else f.cur.push({ t: 'op', v });
}

function closeGroup(stack, opener) {
  const f = stack.pop();
  const parent = stack[stack.length - 1];
  const cls = opener === '(' ? classOf(f) : EMPTY;
  const w = f.word;
  if (opener === '(' && (w === 'if' || w === 'while')) {
    parent.cur.pop();
    if (w === 'if') parent.tern.push({ base: parent.inh, neg: cls.neg });
    parent.inh = union(parent.inh, cls.pos);
    reset(parent);
  } else if (opener === '(' && (w === 'for' || w === 'switch' || w === 'catch' || w === 'with')) {
    parent.cur.pop();
    reset(parent);
  } else parent.cur.push({ t: 'grp', cls });
}

function scan(tokens, inh) {
  const stack = [newFrame(inh || new Set())];
  for (const tk of tokens) {
    const f = stack[stack.length - 1];
    if (tk.t === 'op' && (tk.v === '(' || tk.v === '[' || tk.v === '{')) {
      const g = newFrame(factsNow(f));
      const last = f.cur[f.cur.length - 1];
      g.word = tk.v === '(' && last && last.t === 'id' && f.cur.length === 1 ? last.v : '';
      g.opener = tk.v;
      stack.push(g);
    } else if (tk.t === 'op' && (tk.v === ')' || tk.v === ']' || tk.v === '}')) {
      if (stack.length > 1) closeGroup(stack, stack[stack.length - 1].opener);
    } else if (tk.t === 'op') onOperator(f, tk.v);
    else if (tk.t === 'id' && RESET_WORDS.has(tk.v)) {
      if (tk.v === 'else') { const t = f.tern.pop(); if (t) f.inh = union(t.base, t.neg); }
      reset(f);
    } else f.cur.push(tk);
  }
  return stack;
}

// The class of a complete condition (`if (...)` header, ternary test).
function condClass(tokens) {
  const stack = scan(tokens);
  return stack.length === 1 ? classOf(stack[0]) : EMPTY;
}

// The keys proven defined for an operand that follows `tokens` in the same statement.
function factsAfter(tokens) {
  const stack = scan(tokens);
  return factsNow(stack[stack.length - 1]);
}

module.exports = { tokenize, unmask, condClass, factsAfter, EMPTY };
