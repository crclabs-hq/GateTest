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

const isOpen = (v) => v === '(' || v === '[' || v === '{';

function findAssign(tokens, start, end, pairs) {
  for (let i = start; i < end; i += 1) {
    const v = tokens[i].value;
    if (isOpen(v) && pairs[i] > i && pairs[i] < end) { i = pairs[i]; continue; }
    if (v === ':=' || v === '=' || v === '+=') return { idx: i, op: v };
  }
  return null;
}

// A statement opening with if/for/switch keeps its header `;` (init; cond; post).
function opensHeader(tokens, start) {
  return tokens[start].type === 'ident' && HEADER_KW.has(tokens[start].value);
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
 * not already reach, as `[open, close]` brace indexes in source order.
 */
function nestedBodies(tokens, start, end, pairs) {
  const first = labelEnd(tokens, start, end);
  const head = skipNewlines(tokens, first, end);
  const kwStmt = tokens[head] && tokens[head].type === 'ident' && BLOCK_KW.has(tokens[head].value);
  const top = topLevelBraces(tokens, start, end, pairs);
  const bodies = [];
  // Bare block, or a labeled keyword statement whose own recursion the label hid.
  if (tokens[head] && tokens[head].value === '{' && pairs[head] > head) bodies.push([head, pairs[head]]);
  else if (kwStmt && first > start) for (const b of top) bodies.push([b, pairs[b]]);
  // The caller's keyword recursion walks every outermost brace of a keyword statement, parenthesised
  // func literals included; naming one here too would walk it twice per level (2^depth).
  if (kwStmt && first === start) return bodies;
  const listed = new Set(bodies.map(([o]) => o));
  for (let i = start; i < end; i += 1) {
    if (listed.has(i)) { i = pairs[i]; continue; } // its own walk reaches what it holds
    const b = funcLiteralBody(tokens, i, end, pairs);
    if (b < 0 || listed.has(b)) continue;
    bodies.push([b, pairs[b]]);
    i = pairs[b];
  }
  return bodies.sort((a, b) => a[0] - b[0]);
}

const SCOPE_MAPS = ['tainted', 'ptainted', 'bools', 'weakHashes'];

// First `:=` of a name in the current block: keep what the outer variable held until then.
function declareName(scope, name) {
  if (scope.declared && !scope.declared.has(name)) scope.declared.set(name, SCOPE_MAPS.map((k) => [scope[k].has(name), scope[k].get(name)]));
}

/**
 * Run `walk` as a nested block scope: a name declared with `:=` inside it shadows the outer
 * variable, whose state at that declaration returns at the closing brace. Plain assignment
 * (`=`, `+=`) to an outer name, also one before the `:=`, keeps its effect.
 */
function withBlockScope(scope, walk) {
  const outerDeclared = scope.declared;
  const mine = new Map();
  scope.declared = mine;
  try { walk(); } finally {
    for (const [name, saved] of mine) SCOPE_MAPS.forEach((k, n) => { if (saved[n][0]) scope[k].set(name, saved[n][1]); else scope[k].delete(name); });
    scope.declared = outerDeclared;
  }
}

module.exports = { BLOCK_KW, findAssign, opensHeader, nestedBodies, declareName, withBlockScope };
