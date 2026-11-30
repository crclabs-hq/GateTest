'use strict';

/**
 * Loop and `switch` handling for the AST SSRF prover (`ast-ssrf.js`).
 *
 * Taint state is a map of tainted names, so the join of two states is the union
 * of their keys. A loop body may run zero or many times: it is walked on a copy
 * of the incoming state, re-walked with whatever it added (taint assigned in
 * iteration 1 is live in iteration 2) until
 * the state stops growing, then joined back. The state only grows and the names
 * are finite, so it terminates: the pass bound is the number of distinct names in
 * the loop plus one. If a hard cap is hit while the state still changes (never
 * expected), every name the loop assigns becomes tainted, the conservative
 * answer, never a silent pass. A validation inside the body only clears the copy,
 * so a guard inside the loop quietens the sink after it and nothing else.
 * Each `switch` case is a branch; a case that falls through inherits the
 * previous case's state; all case states are joined back.
 */

const HARD_CAP = 256;
const CONTROL_FLOW_TYPES = new Set([
  'ForStatement', 'ForOfStatement', 'ForInStatement', 'WhileStatement',
  'DoWhileStatement', 'SwitchStatement', 'LabeledStatement',
]);
const JUMPS = new Set(['BreakStatement', 'ContinueStatement', 'ReturnStatement', 'ThrowStatement']);

function union(into, from) {
  let grew = false;
  for (const [k, v] of from) {
    if (!into.has(k)) { into.set(k, v); grew = true; }
  }
  return grew;
}

/** Distinct identifier names in a loop and the subset it assigns to. */
function loopNames(root) {
  const all = new Set();
  const assigned = new Set();
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    if (!n || typeof n !== 'object') continue;
    if (Array.isArray(n)) { for (const c of n) stack.push(c); continue; }
    if (n.type === 'Identifier' && n.name) all.add(n.name);
    if (n.type === 'AssignmentExpression' && n.left && n.left.type === 'Identifier') assigned.add(n.left.name);
    if (n.type === 'VariableDeclarator' && n.id && n.id.type === 'Identifier') assigned.add(n.id.name);
    for (const k of Object.keys(n)) if (k !== 'loc') stack.push(n[k]);
  }
  return { count: all.size, assigned };
}

function createControlFlow({ runStmts, evalExpr, bindPatternNames, branchStmts }) {
  function exprStmt(expression) {
    return expression ? [{ type: 'ExpressionStatement', expression }] : [];
  }

  function runHead(node, env, derived, onSink, onReturn) {
    if (!node) return;
    if (node.type === 'VariableDeclaration') runStmts([node], env, derived, onSink, onReturn);
    else runStmts(exprStmt(node), env, derived, onSink, onReturn);
  }

  function bindElement(left, taint, env) {
    const pattern = left && left.type === 'VariableDeclaration' ? left.declarations[0] && left.declarations[0].id : left;
    for (const name of bindPatternNames(pattern)) {
      if (taint) env.set(name, taint); else env.delete(name);
    }
  }

  /** One walk of the loop on a copy of `state`; true when it added a name to `state`. */
  function walkPass(s, state, each, elementTaint, derived, onSink, onReturn) {
    const passEnv = new Map(state);
    const passDerived = new Map(derived);
    if (each) bindElement(s.left, elementTaint, passEnv);
    if (s.type !== 'DoWhileStatement' && s.test) evalExpr(s.test, passEnv, passDerived, onSink);
    runStmts(branchStmts(s.body), passEnv, passDerived, onSink, onReturn);
    if (s.type === 'DoWhileStatement' && s.test) evalExpr(s.test, passEnv, passDerived, onSink);
    if (s.type === 'ForStatement') runHead(s.update, passEnv, passDerived, onSink, onReturn);
    return union(state, passEnv);
  }

  /** Taint every assigned name; true when there was a taint to spread. */
  function taintAssigned(state, assigned) {
    const first = [...state.values()][0];
    if (!first) return false;
    for (const name of assigned) if (!state.has(name)) state.set(name, first);
    return true;
  }

  function runLoop(s, env, derived, onSink, onReturn) {
    const each = s.type === 'ForOfStatement' || s.type === 'ForInStatement';
    let elementTaint = null;
    if (each) elementTaint = evalExpr(s.right, env, derived, onSink);
    else if (s.type === 'ForStatement') runHead(s.init, env, derived, onSink, onReturn);
    const state = new Map(env);
    const names = loopNames(s);
    const cap = Math.min(HARD_CAP, names.count + 1);
    let settled = false;
    for (let pass = 0; pass < cap; pass += 1) {
      if (walkPass(s, state, each, elementTaint, derived, onSink, onReturn)) continue;
      settled = true;
      break;
    }
    if (!settled && taintAssigned(state, names.assigned)) {
      // Sinks inside the body must see the conservative state too.
      walkPass(s, state, each, elementTaint, derived, onSink, onReturn);
    }
    union(env, state);
  }

  function runSwitch(s, env, derived, onSink, onReturn) {
    evalExpr(s.discriminant, env, derived, onSink);
    const joined = new Map();
    let carry = null;
    for (const c of s.cases || []) {
      const caseEnv = new Map(env);
      if (carry) union(caseEnv, carry);
      if (c.test) evalExpr(c.test, caseEnv, derived, onSink);
      runStmts(c.consequent, caseEnv, new Map(derived), onSink, onReturn);
      const last = (c.consequent || [])[(c.consequent || []).length - 1];
      carry = last && JUMPS.has(last.type) ? null : caseEnv;
      union(joined, caseEnv);
    }
    union(env, joined);
  }

  function run(s, env, derived, onSink, onReturn) {
    if (s.type === 'SwitchStatement') runSwitch(s, env, derived, onSink, onReturn);
    else if (s.type === 'LabeledStatement') runStmts(branchStmts(s.body), env, derived, onSink, onReturn);
    else runLoop(s, env, derived, onSink, onReturn);
  }

  return { run };
}

module.exports = { createControlFlow, CONTROL_FLOW_TYPES };
