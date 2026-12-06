'use strict';

/**
 * Proof that a Go package function does NOT return some of its parameters.
 *
 * A proof is the only thing that may REMOVE taint from a call, so everything here is a
 * whitelist: a function outside the modelled subset has no proof and its call keeps the
 * plain answer (a tainted argument taints the result). The model is flow-insensitive, so
 * labels, goto and loops cannot defeat it: the value of a name is the union of everything
 * assigned to it anywhere in the body.
 *
 * Modelled: a return of literals, `+` and comparison expressions over basic-typed parameters
 * and over locals declared at the top of the body, and `return tag` inside a string-literal
 * case of `switch tag`. Not modelled (no proof): variadic parameters, bare returns, func
 * literals, defer, fallthrough, calls, selectors, indexing, composite literals, pointers, globals.
 */

const VALUE_TYPES = new Set(['string', 'bool', 'byte', 'rune', 'int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'float32', 'float64']);
const ASSIGN_OPS = new Set([':=', '=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '&^=']);
const EXPR_OPS = new Set(['+', '-', '*', '/', '%', '(', ')', '==', '!=', '<', '>', '<=', '>=', '&&', '||', '!']);
const BRACKETS = new Set(['(', ')', '[', ']', '{', '}']);
const UNMODELLED = new Set(['func', 'fallthrough', 'const', 'defer']);
const HEADER_WORDS = new Set(['if', 'else', 'for', 'switch', 'select', 'case']);
const CONSTS = new Set(['true', 'false', 'nil']);
const isLit = (t) => t.type === 'string' || t.type === 'rune';
const ends = (t) => !isLit(t) && (t.type === 'newline' || t.value === ';' || t.value === '}' || t.value === '{' || t.value === ':');

// End of the expression that starts at i, skipping brackets.
function exprEnd(tokens, i, end, pairs) {
  let j = i;
  while (j < end && !ends(tokens[j])) j = (tokens[j].value === '(' || tokens[j].value === '[') && pairs[j] > j ? pairs[j] + 1 : j + 1;
  return Math.min(j, end);
}

// Parameters an expression can carry, or null when it is outside the modelled grammar.
function exprDeps(tokens, a, b, names) {
  const deps = new Set();
  for (let i = a; i < b; i += 1) {
    const t = tokens[i];
    if (t.type === 'string' || t.type === 'number' || t.type === 'rune' || t.type === 'newline') continue;
    if (t.type !== 'ident') { if (EXPR_OPS.has(t.value)) continue; return null; }
    if (i + 1 < b && tokens[i + 1].value === '(') return null; // a call or a conversion
    const n = names.get(t.value);
    if (n) { if (n.opaque) return null; for (const d of n.deps) deps.add(d); }
    else if (!CONSTS.has(t.value)) return null;
  }
  return b > a ? deps : null;
}

function lhsStart(tokens, op, start, pairs) {
  let k = op - 1;
  while (k >= start && !ends(tokens[k])) k = (tokens[k].value === ')' || tokens[k].value === ']') && pairs[k] >= start ? pairs[k] - 1 : k - 1;
  return k + 1;
}

function newModel(fn) {
  const names = new Map();
  fn.params.forEach((p, k) => { if (p && p !== '_') names.set(p, { opaque: !VALUE_TYPES.has(fn.types[k]), deps: new Set([k]), rhs: [], param: k }); });
  return { names, firstAt: new Map() };
}

function markOpaque(m, name) {
  const n = m.names.get(name);
  if (n) n.opaque = true; else m.names.set(name, { opaque: true, deps: new Set(), rhs: [] });
}

// One assignment target: `declares` is true only for a declaration directly in the function body.
function assignName(m, name, range, declares) {
  const n = m.names.get(name);
  if (n) { n.rhs.push(range); n.assigned = true; return; }
  m.names.set(name, { opaque: !declares, deps: new Set(), rhs: [range], assigned: true });
}

function readAssign(tokens, op, fn, pairs, h, m, depth) {
  let s = lhsStart(tokens, op, fn.start, pairs);
  let header = false;
  while (s < op && tokens[s].type === 'ident' && HEADER_WORDS.has(tokens[s].value)) { s += 1; header = true; }
  const lhs = h.splitTopLevel(tokens, s, op, pairs, ',');
  const rEnd = exprEnd(tokens, op + 1, fn.end, pairs);
  const rhs = lhs.length > 1 ? h.splitTopLevel(tokens, op + 1, rEnd, pairs, ',') : [[op + 1, rEnd]];
  lhs.forEach(([a, b], k) => {
    const [la, lb] = h.trimRange(tokens, a, b);
    if (lb - la !== 1 || tokens[la].type !== 'ident') { for (let i = la; i < lb; i += 1) if (tokens[i].type === 'ident') markOpaque(m, tokens[i].value); return; }
    const name = tokens[la].value;
    if (rhs.length !== lhs.length) { markOpaque(m, name); return; }
    assignName(m, name, rhs[k], tokens[op].value === ':=' && depth === 0 && !header && m.firstAt.get(name) >= s);
  });
}

// `var x T`, `var x = e`, `var x T = e`. Returns the index to continue from, or -1 for any other form.
function readVar(tokens, i, fn, pairs, m, depth) {
  const name = tokens[i + 1];
  if (!name || name.type !== 'ident' || m.firstAt.has(name.value)) return -1;
  const typed = tokens[i + 2] && tokens[i + 2].type === 'ident' && VALUE_TYPES.has(tokens[i + 2].value);
  const at = typed ? i + 3 : i + 2;
  const t = tokens[at];
  if (!t || !(t.value === '=' || (typed && ends(t)))) return -1;
  m.firstAt.set(name.value, i + 1);
  const range = t.value === '=' ? [at + 1, exprEnd(tokens, at + 1, fn.end, pairs)] : null;
  if (!m.names.has(name.value)) m.names.set(name.value, { opaque: depth !== 0, deps: new Set(), rhs: range ? [range] : [], assigned: true });
  else assignName(m, name.value, range || [at, at], false);
  return at;
}

// Every way the body can change a name; null when the body is outside the model.
function readBody(tokens, fn, pairs, h) {
  const m = newModel(fn);
  const returns = [];
  let depth = 0;
  for (let i = fn.start; i < fn.end; i += 1) {
    const t = tokens[i];
    if (isLit(t)) { if (BRACKETS.has(t.value)) return null; continue; } // a bracket literal unbalances the pair map
    if (t.value === '{') depth += 1;
    else if (t.value === '}') depth -= 1;
    else if (t.value === '&' && t.type === 'punct') {
      let k = i + 1;
      while (k < fn.end && tokens[k].value === '(') k += 1;
      if (k < fn.end && tokens[k].type === 'ident') { if (!m.firstAt.has(tokens[k].value)) m.firstAt.set(tokens[k].value, k); markOpaque(m, tokens[k].value); }
    } else if (t.type === 'op' || t.type === 'punct') {
      if (ASSIGN_OPS.has(t.value)) readAssign(tokens, i, fn, pairs, h, m, depth);
    }
    if (t.type !== 'ident') continue;
    if (UNMODELLED.has(t.value) || (t.value === 'type' && tokens[i + 1].type === 'ident')) return null;
    if (t.value === 'return') { returns.push(i); continue; }
    if (t.value === 'var') {
      const next = readVar(tokens, i, fn, pairs, m, depth);
      if (next < 0) return null;
      i = next - 1 + (tokens[next].value === '=' ? 1 : 0);
      continue;
    }
    if (!m.firstAt.has(t.value) && !(i > 0 && tokens[i - 1].value === '.')) m.firstAt.set(t.value, i);
  }
  return { m, returns };
}

// Least fixed point of name dependencies; a name with an unmodelled right-hand side is opaque.
function solve(tokens, m) {
  for (let changed = true; changed;) {
    changed = false;
    for (const n of m.names.values()) {
      if (n.opaque) continue;
      const before = n.deps.size;
      for (const [a, b] of n.rhs) {
        const d = exprDeps(tokens, a, b, m.names);
        if (!d) { n.opaque = true; changed = true; break; }
        for (const x of d) n.deps.add(x);
      }
      if (n.deps.size !== before) changed = true;
    }
  }
}

// `return tag` inside `case "lit", ...:` of `switch tag { }` returns one of the literals.
function allowListed(tokens, at, name, fn, pairs, h, m) {
  const n = m.names.get(name);
  if (!n || n.param === undefined || fn.types[n.param] !== 'string' || n.assigned || n.opaque) return false;
  for (let s = fn.start; s < at; s += 1) {
    if (tokens[s].type !== 'ident' || tokens[s].value !== 'switch' || tokens[s + 1].value !== name || tokens[s + 2].value !== '{' || pairs[s + 2] < at) continue;
    let clause = -1;
    for (let i = s + 3; i < at; i += 1) {
      if ('([{'.includes(tokens[i].value) && tokens[i].type === 'punct' && pairs[i] > i) { if (pairs[i] > at) break; i = pairs[i]; continue; }
      if (tokens[i].type === 'ident' && (tokens[i].value === 'case' || tokens[i].value === 'default')) clause = i;
    }
    if (clause < 0 || tokens[clause].value !== 'case') continue;
    const colon = exprEnd(tokens, clause + 1, at, pairs);
    const lits = h.splitTopLevel(tokens, clause + 1, colon, pairs, ',');
    if (tokens[colon].value === ':' && lits.length > 0 && lits.every(([a, b]) => h.isPureStr(tokens, a, b))) return true;
  }
  return false;
}

/**
 * @returns {{arity: number, deps: Set<number>}|null} the parameters the function can return, or
 * null when that is not proven (the caller must then assume all of them).
 */
function proveReturns(tokens, pairs, fn, h) {
  if (fn.variadic || tokens[fn.end].type !== 'punct') return null;
  const body = readBody(tokens, fn, pairs, h);
  if (!body || body.returns.length === 0) return null;
  solve(tokens, body.m);
  const deps = new Set();
  for (const r of body.returns) {
    const end = exprEnd(tokens, r + 1, fn.end, pairs);
    if (end === r + 1) return null;
    if (tokens[end] && tokens[end].value === '{' && end < fn.end) return null;
    for (const [a, b] of h.splitTopLevel(tokens, r + 1, end, pairs, ',')) {
      const [ra, rb] = h.trimRange(tokens, a, b);
      if (rb - ra === 1 && tokens[ra].type === 'ident' && allowListed(tokens, r, tokens[ra].value, fn, pairs, h, body.m)) continue;
      const d = exprDeps(tokens, ra, rb, body.m.names);
      if (!d) return null;
      for (const x of d) deps.add(x);
    }
  }
  return { arity: fn.params.length, deps };
}

/**
 * Names of package functions that a file also uses other than by a direct call. `decl` means a local
 * declaration may shadow the function there; `ref` is any other mention. Neither may use a proof.
 */
function nonCallNames(tokens, pairs, fnNames) {
  const out = new Map();
  let sigEnd = -1;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== 'ident') continue;
    const prev = i > 0 ? tokens[i - 1].value : '';
    if (t.value === 'func') {
      let j = i + 1;
      while (j < tokens.length && tokens[j].value !== '{' && tokens[j].type !== 'newline') j = tokens[j].value === '(' && pairs[j] > j ? pairs[j] + 1 : j + 1;
      sigEnd = Math.max(sigEnd, j);
      continue;
    }
    if (prev === '.' || prev === 'func' || !fnNames(t.value)) continue;
    const next = tokens[i + 1] ? tokens[i + 1].value : '';
    if (prev === ')' && pairs[i - 1] > 0 && tokens[pairs[i - 1] - 1].value === 'func') continue; // a method of the same name
    if (next === ':=' || next === '=' || prev === 'var' || prev === 'type' || prev === 'const' || i < sigEnd) out.set(t.value, 'decl');
    else if ((next !== '(' || (tokens[i + 2] && tokens[i + 2].value === 'func')) && !out.has(t.value)) out.set(t.value, 'ref');
  }
  return out;
}

module.exports = { proveReturns, nonCallNames };
