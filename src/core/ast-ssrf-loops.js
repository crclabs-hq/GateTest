'use strict';

/**
 * Loop and `switch` handling for the AST SSRF prover (`ast-ssrf.js`).
 *
 * Taint state is a map of tainted names, so the join of two states is the union
 * of their keys. A loop body may run zero or many times: it is walked on a copy
 * of the incoming state, re-walked with whatever it added (taint assigned in
 * iteration 1 is live in iteration 2) until
 * the state stops growing, then joined back. The state only grows, and only by
 * keys the loop assigns, so it settles within (assigned keys + 1) passes. A loop
 * that would need more than HARD_CAP passes is answered conservatively: every
 * key it assigns is tainted and the body is walked once more, never a silent
 * pass. A validation inside the body only clears the copy,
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

/**
 * Every key the loop can add to the taint state, in the spelling `runStmts`
 * stores it under: assigned names, member paths (`o.url`), declared names,
 * pattern bindings and the `cfg.url` keys of an object-literal initialiser.
 */
function loopTargets(root, { memberPath, bindPatternNames }) {
  const keys = new Set();
  const addDeclarator = (d) => {
    for (const name of bindPatternNames(d.id)) keys.add(name);
    if (!d.id || d.id.type !== 'Identifier' || !d.init || d.init.type !== 'ObjectExpression') return;
    for (const p of d.init.properties || []) {
      const k = p.key && (p.key.type === 'Identifier' ? p.key.name : p.key.value);
      if (k !== undefined && k !== null) keys.add(`${d.id.name}.${k}`);
    }
  };
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    if (!n || typeof n !== 'object') continue;
    if (Array.isArray(n)) { for (const c of n) stack.push(c); continue; }
    if (n.type === 'AssignmentExpression') {
      const target = memberPath(n.left);
      if (target) keys.add(target);
    } else if (n.type === 'VariableDeclarator') addDeclarator(n);
    else if (n.type === 'ForOfStatement' || n.type === 'ForInStatement') {
      for (const name of bindPatternNames(n.left)) keys.add(name);
    }
    for (const k of Object.keys(n)) if (k !== 'loc') stack.push(n[k]);
  }
  return keys;
}

function createControlFlow({ runStmts, evalExpr, bindPatternNames, branchStmts, memberPath }) {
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
  function walkPass(s, state, { each, elementTaint, derived, onSink, onReturn }) {
    const passEnv = new Map(state);
    const passDerived = new Map(derived);
    if (each) bindElement(s.left, elementTaint, passEnv);
    if (s.type !== 'DoWhileStatement' && s.test) evalExpr(s.test, passEnv, passDerived, onSink);
    runStmts(branchStmts(s.body), passEnv, passDerived, onSink, onReturn);
    if (s.type === 'DoWhileStatement' && s.test) evalExpr(s.test, passEnv, passDerived, onSink);
    if (s.type === 'ForStatement') runHead(s.update, passEnv, passDerived, onSink, onReturn);
    return union(state, passEnv);
  }

  /**
   * The cap was hit while the state still grew: once per distinct live source,
   * taint every target the loop assigns and walk the body again, so sinks inside
   * the body and code after the loop both see the conservative state.
   */
  function runConservative(s, state, targets, ctx) {
    const sources = new Map([...state.values()].map((t) => [t.source, t]));
    const incoming = new Map(state);
    for (const taint of sources.values()) {
      const tainted = new Map(incoming);
      for (const key of targets) if (!tainted.has(key)) tainted.set(key, taint);
      walkPass(s, tainted, ctx);
      union(state, tainted);
    }
  }

  function runLoop(s, env, derived, onSink, onReturn) {
    const each = s.type === 'ForOfStatement' || s.type === 'ForInStatement';
    let elementTaint = null;
    if (each) elementTaint = evalExpr(s.right, env, derived, onSink);
    else if (s.type === 'ForStatement') runHead(s.init, env, derived, onSink, onReturn);
    const state = new Map(env);
    const ctx = { each, elementTaint, derived, onSink, onReturn };
    const targets = loopTargets(s, { memberPath, bindPatternNames });
    const cap = Math.min(HARD_CAP, targets.size + 1);
    let settled = false;
    for (let pass = 0; pass < cap && !settled; pass += 1) settled = !walkPass(s, state, ctx);
    if (!settled) runConservative(s, state, targets, ctx);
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
