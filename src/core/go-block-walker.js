'use strict';

/**
 * Go block discovery for the Go prover (`src/core/go-ast-prover.js`).
 *
 * The prover analyses a function body statement by statement and only
 * descended into statements that open with a block keyword. Every other way a
 * Go block can appear was never analysed with the sequential taint scope: a
 * bare `{ }` block, a labeled statement, a `func(){}` literal used as an
 * assignment value, call argument or immediate call, and the body of a
 * three-clause `for` (whose header `;` split the statement apart). This module
 * is the one place that decides where the nested statement lists are.
 */

const BLOCK_KW = new Set(['if', 'else', 'for', 'switch', 'select', 'func', 'defer', 'go']);
const HEADER_KW = new Set(['if', 'for', 'switch']);

const CONT_OPS = new Set(['+', '-', '*', '/', '%', '&', '|', '^', '&&', '||', '==', '!=', '<', '>', '<=', '>=', '=', ':=', '+=', '-=', ',', '.', '(', '[', '{', ':', '?', '<-']);

const isOpen = (v) => v === '(' || v === '[' || v === '{';

function findAssign(tokens, start, end, pairs) {
  for (let i = start; i < end; i += 1) {
    const v = tokens[i].value;
    if (isOpen(v) && pairs[i] > i && pairs[i] < end) { i = pairs[i]; continue; }
    if (v === ':=' || v === '=' || v === '+=') return { idx: i, op: v };
  }
  return null;
}

function trim(tokens, s, e) {
  let a = s; let b = e;
  while (a < b && tokens[a].type === 'newline') a += 1;
  while (b > a && tokens[b - 1].type === 'newline') b -= 1;
  return [a, b];
}

// Does an if/for/switch header open at i: first word of a statement, after `else`, or after a label?
function opensHeader(tokens, i, stmtStart) {
  if (tokens[i].type !== 'ident' || !HEADER_KW.has(tokens[i].value)) return false;
  let p = i - 1;
  while (p > stmtStart && tokens[p].type === 'newline') p -= 1;
  return i === stmtStart || tokens[p].value === 'else' || (p === stmtStart + 1 && tokens[p].value === ':');
}

/** Statements of [start, end) as `[start, end, header]`; `header` is the open if/for/switch a `;` split this piece from, or -1. */
function splitStatements(tokens, start, end, pairs) {
  const stmts = []; let cur = start; let header = -1; let of = -1; // `of`: the open header this piece belongs to
  for (let i = start; i < end; i += 1) {
    const t = tokens[i];
    if (opensHeader(tokens, i, cur)) header = i;
    if ((t.value === '(' || t.value === '[' || t.value === '{') && pairs[i] > i && pairs[i] < end) { if (t.value === '{') header = -1; i = pairs[i]; continue; }
    if (t.value === ':' && i > cur && tokens[cur].type === 'ident' && (tokens[cur].value === 'case' || tokens[cur].value === 'default')) { stmts.push([cur, i + 1]); cur = i + 1; continue; }
    if (t.value === ';' || t.type === 'newline') {
      if (t.type === 'newline' && i > cur && CONT_OPS.has(tokens[i - 1].value)) continue;
      const [s, e] = trim(tokens, cur, i);
      if (e > s) stmts.push([s, e, of]);
      cur = i + 1; if (t.value !== ';') header = -1; of = header;
    }
  }
  const [s, e] = trim(tokens, cur, end);
  if (e > s) stmts.push([s, e, of]);
  return stmts;
}

// Names declared by the header that opens at `from`: the identifiers before its `:=`.
function headerNames(tokens, from, to) {
  const at = tokens.slice(from, to).findIndex((t) => t.value === ':=');
  return at < 0 ? [] : tokens.slice(from, from + at).filter((t) => t.type === 'ident').map((t) => t.value);
}

// The value side of that `:=`, up to its `;`.
function initRange(tokens, from, to) {
  const at = from + tokens.slice(from, to).findIndex((t) => t.value === ':=');
  const semi = at < from ? -1 : tokens.slice(at, to).findIndex((t) => t.value === ';');
  return semi < 0 ? null : [at + 1, at + semi];
}

// Every identifier of a func literal's signature (parameters and named results) belongs to the literal.
function literalNames(tokens, from, to) {
  return tokens.slice(from + 1, to).filter((t) => t.type === 'ident').map((t) => t.value);
}

// `var a, b T` declares in the current block, like `:=` does.
function varNames(tokens, s, e) {
  const names = [];
  if (tokens[s].type !== 'ident' || tokens[s].value !== 'var') return names;
  for (let i = s + 1; i < e && tokens[i].type === 'ident'; i += 2) {
    names.push(tokens[i].value);
    if (!tokens[i + 1] || tokens[i + 1].value !== ',') break;
  }
  return names;
}

// `L:` prefix of a labeled statement (not `case x:`, not `:=`).
function labelEnd(tokens, s, e) {
  const t = tokens[s];
  if (t.type !== 'ident' || BLOCK_KW.has(t.value) || t.value === 'case' || t.value === 'default') return s;
  return s + 1 < e && tokens[s + 1].value === ':' ? s + 2 : s;
}

function skipNewlines(tokens, i, e) {
  let j = i;
  while (j < e && tokens[j].type === 'newline') j += 1;
  return j;
}

// Body brace of the function literal whose `func` token is at i, or -1.
function funcLiteralBody(tokens, i, end, pairs) {
  if (tokens[i].value !== 'func' || i + 1 >= end || tokens[i + 1].value !== '(' || pairs[i + 1] <= i + 1) return -1;
  let j = pairs[i + 1] + 1;
  while (j < end) {
    const v = tokens[j].value;
    if (v === '{') return pairs[j] > j ? j : -1;
    if (v === '(' || v === '[') { if (pairs[j] <= j) return -1; j = pairs[j] + 1; continue; }
    if (tokens[j].type === 'ident' || v === '.' || v === '*') { j += 1; continue; }
    return -1;
  }
  return -1;
}

function topLevelBraces(tokens, start, end, pairs) {
  const out = new Set();
  for (let i = start; i < end; i += 1) {
    if (!isOpen(tokens[i].value) || pairs[i] <= i || pairs[i] >= end) continue;
    if (tokens[i].value === '{') out.add(i);
    i = pairs[i];
  }
  return out;
}

/**
 * Statement-list bodies in [start, end) that the prover's keyword recursion does
 * not already reach, as `[open, close, names, init]` in source order; `names` are the variables the
 * body's own header or signature declares, `init` the header's value for them. `header` is the token index of an if/for/switch whose
 * `;` split this statement off (its body is then a top-level brace here), or -1.
 */
function nestedBodies(tokens, start, end, pairs, header = -1) {
  const first = labelEnd(tokens, start, end);
  const head = skipNewlines(tokens, first, end);
  const kwStmt = tokens[head] && tokens[head].type === 'ident' && BLOCK_KW.has(tokens[head].value);
  const top = topLevelBraces(tokens, start, end, pairs);
  const bodies = [];
  // Bare block, or a labeled keyword statement whose own recursion the label hid.
  if (header >= 0) for (const b of top) bodies.push([b, pairs[b], headerNames(tokens, header, b), initRange(tokens, header, b)]);
  else if (tokens[head] && tokens[head].value === '{' && pairs[head] > head) bodies.push([head, pairs[head], []]);
  else if (kwStmt && first > start) for (const b of top) bodies.push([b, pairs[b], headerNames(tokens, head, b)]);
  // The caller's keyword recursion walks every outermost brace of a keyword statement, parenthesised
  // func literals included; naming one here too would walk it twice per level (2^depth).
  if (kwStmt && first === start) return bodies;
  const listed = new Set(bodies.map(([o]) => o));
  for (let i = start; i < end; i += 1) {
    if (listed.has(i)) { i = pairs[i]; continue; } // its own walk reaches what it holds
    const b = funcLiteralBody(tokens, i, end, pairs);
    if (b < 0 || listed.has(b)) continue;
    bodies.push([b, pairs[b], literalNames(tokens, i, b)]);
    i = pairs[b];
  }
  return bodies.sort((a, b) => a[0] - b[0]);
}

const SCOPE_MAPS = ['tainted', 'ptainted', 'bools', 'weakHashes'];

// First `:=` of a name in the current block: keep what the outer variable held until then.
function declareName(scope, name) {
  if (scope.declared && !scope.declared.has(name)) scope.declared.set(name, SCOPE_MAPS.map((k) => [scope[k].has(name), scope[k].get(name)]));
}

// Give every name the current block declared the state it had outside, and forget the declarations. In a block the
// prover always walked in sequence (`seq`) a name that was clean outside keeps what the block left, as it always has.
function endScope(scope, seq) {
  for (const [name, saved] of scope.declared || []) SCOPE_MAPS.forEach((k, n) => { if (saved[n][0]) scope[k].set(name, saved[n][1]); else if (!seq) scope[k].delete(name); });
  if (scope.declared) scope.declared.clear();
}

/**
 * Run `walk` as a nested block scope: a name declared with `:=` inside it shadows the outer
 * variable, whose state at that declaration returns at the closing brace. Plain assignment
 * (`=`, `+=`) to an outer name, also one before the `:=`, keeps its effect.
 */
function withBlockScope(scope, seq, walk) {
  const outerDeclared = scope.declared;
  scope.declared = new Map();
  try { walk(); } finally {
    endScope(scope, seq);
    scope.declared = outerDeclared;
  }
}

function snapshot(scope) {
  return SCOPE_MAPS.map((k) => new Map(scope[k]));
}

/** Give back everything `before` held that the scope has lost since: the body may not have run, or may run later. */
function keepOuter(scope, before) {
  const [tainted, ptainted, bools, weakHashes] = before;
  for (const [n, v] of tainted) if (!scope.tainted.has(n)) scope.tainted.set(n, v);
  for (const [n, v] of ptainted) if (!scope.ptainted.has(n) || (v.built && !scope.ptainted.get(n).built)) scope.ptainted.set(n, v);
  for (const [n, v] of bools) if (v) scope.bools.set(n, true);
  for (const [n, v] of weakHashes) if (!scope.weakHashes.has(n)) scope.weakHashes.set(n, v);
}

// Nested walks per analysis: a deeper body is read flat, without its own scope, and reported not checked.
const MAX_DEPTH = 300;

/**
 * Walk one nested body. A body the sequential pass never reached (`may`) can only ADD to the state
 * around it: whatever it overwrites comes back at its end, and the same holds for every block inside it.
 */
function walkNested(ctx, names, may, walk) {
  const outerMay = ctx.mayRun;
  const before = may || outerMay ? snapshot(ctx.scope) : null;
  ctx.mayRun = Boolean(before);
  ctx.depth += 1;
  withBlockScope(ctx.scope, !before, () => {
    for (const n of names) declareName(ctx.scope, n);
    walk();
  });
  ctx.depth -= 1;
  ctx.mayRun = outerMay;
  if (before) keepOuter(ctx.scope, before);
}

/** A `case` is its own block: its declarations end at the next label, and in a body that may not run another case proves nothing. */
function enterCase(scope, entry) {
  endScope(scope, !entry);
  if (entry) keepOuter(scope, entry);
}

const isCaseLabel = (tokens, s, e) => tokens[s].type === 'ident' && (tokens[s].value === 'case' || tokens[s].value === 'default') && tokens[e - 1].value === ':';

module.exports = { BLOCK_KW, MAX_DEPTH, findAssign, splitStatements, nestedBodies, varNames, declareName, snapshot, walkNested, enterCase, isCaseLabel };
