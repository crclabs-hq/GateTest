'use strict';

/**
 * Loop and `switch` handling for the AST SSRF prover (`ast-ssrf.js`).
 *
 * Taint state is a map of tainted names, so the join of two states is the union
 * of their keys. A loop body may run zero or many times: it is walked on a copy
 * of the incoming state, re-walked with whatever it added (taint assigned in
 * iteration 1 is live in iteration 2) until no name is added or MAX_PASSES is
 * reached, then joined back. A validation inside the body only clears the copy,
 * so a guard inside the loop quietens the sink after it and nothing else.
 * Each `switch` case is a branch; a case that falls through inherits the
 * previous case's state; all case states are joined back.
 */

const MAX_PASSES = 4;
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

  function runLoop(s, env, derived, onSink, onReturn) {
    const each = s.type === 'ForOfStatement' || s.type === 'ForInStatement';
    let elementTaint = null;
    if (each) elementTaint = evalExpr(s.right, env, derived, onSink);
    else if (s.type === 'ForStatement') runHead(s.init, env, derived, onSink, onReturn);
    const state = new Map(env);
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      const passEnv = new Map(state);
      const passDerived = new Map(derived);
      if (each) bindElement(s.left, elementTaint, passEnv);
      if (s.type !== 'DoWhileStatement' && s.test) evalExpr(s.test, passEnv, passDerived, onSink);
      runStmts(branchStmts(s.body), passEnv, passDerived, onSink, onReturn);
      if (s.type === 'DoWhileStatement' && s.test) evalExpr(s.test, passEnv, passDerived, onSink);
      if (s.type === 'ForStatement') runHead(s.update, passEnv, passDerived, onSink, onReturn);
      if (!union(state, passEnv)) break;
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
