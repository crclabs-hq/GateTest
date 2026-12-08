'use strict';
/**
 * AST separator-termination, truthiness-guard, prefix-strip, relative-path
 * classification, and same-file private-helper call-site proof helpers for GT-F.144.
 */

const CHAIN_WRAPPER_METHODS = new Set(['split', 'join', 'replace', 'replaceAll', 'toLowerCase', 'toUpperCase', 'trim']);
const FN_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const LOOP_TYPES = new Set(['WhileStatement', 'DoWhileStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement']);

function isNullishOrEmptyLiteral(n) {
  return Boolean(n && ((n.type === 'Literal' && (n.value === null || n.value === '' || n.value === false))
    || (n.type === 'Identifier' && n.name === 'undefined') || (n.type === 'UnaryExpression' && n.operator === 'void')));
}
function isSepExpr(node, scope, helpers) {
  if (!node) return false;
  if (node.type === 'Literal' && (node.value === '/' || node.value === '\\')) return true;
  const mp = helpers.memberPath(node);
  return Boolean(mp && (['path.sep', 'path.posix.sep', 'path.win32.sep', 'sep'].includes(mp) || (scope && helpers.hasInScope(scope, 'sepVars', mp))));
}
function endsWithSepTarget(test, scope, helpers) {
  if (!test) return null;
  if (test.type === 'UnaryExpression' && test.operator === '!') {
    const inner = endsWithSepTarget(test.argument, scope, helpers);
    return inner && !inner.negated ? { target: inner.target, negated: true } : null;
  }
  if (test.type === 'CallExpression' && test.callee.type === 'MemberExpression' && !test.callee.computed
    && test.callee.property.name === 'endsWith' && test.arguments.length === 1 && isSepExpr(test.arguments[0], scope, helpers)) {
    const mp = helpers.memberPath(test.callee.object);
    return mp ? { target: mp, negated: false } : null;
  }
  if (test.type === 'LogicalExpression' && test.operator === '||') {
    const l = endsWithSepTarget(test.left, scope, helpers); const r = endsWithSepTarget(test.right, scope, helpers);
    if (l && r && !l.negated && !r.negated && l.target === r.target) return l;
  }
  return null;
}
function isSepTerminatedExpr(node, scope, helpers) {
  if (!node) return false;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value.endsWith('/') || node.value.endsWith('\\');
  if (node.type === 'Identifier') return Boolean(scope && helpers.hasInScope(scope, 'sepTerminated', node.name));
  if (node.type === 'BinaryExpression' && node.operator === '+') return isSepExpr(node.right, scope, helpers) || isSepTerminatedExpr(node.right, scope, helpers);
  if (node.type === 'TemplateLiteral') {
    const cooked = (node.quasis[node.quasis.length - 1] && node.quasis[node.quasis.length - 1].value.cooked) || '';
    if (cooked.endsWith('/') || cooked.endsWith('\\')) return true;
    const lastExpr = node.expressions.length > 0 ? node.expressions[node.expressions.length - 1] : null;
    return Boolean(cooked === '' && lastExpr && (isSepExpr(lastExpr, scope, helpers) || isSepTerminatedExpr(lastExpr, scope, helpers)));
  }
  if (node.type === 'ConditionalExpression') {
    const ew = endsWithSepTarget(node.test, scope, helpers);
    if (ew && (helpers.memberPath(ew.negated ? node.alternate : node.consequent) === ew.target || isSepTerminatedExpr(ew.negated ? node.alternate : node.consequent, scope, helpers))
      && isSepTerminatedExpr(ew.negated ? node.consequent : node.alternate, scope, helpers)) return true;
    return isSepTerminatedExpr(node.consequent, scope, helpers) && isSepTerminatedExpr(node.alternate, scope, helpers);
  }
  if (node.type === 'CallExpression' && node.arguments.length > 0) {
    const mp = helpers.memberPath(node.callee); const lastArg = node.arguments[node.arguments.length - 1];
    if (mp === 'path.join' || mp === 'path.posix.join' || mp === 'path.win32.join' || (mp && scope && helpers.hasInScope(scope, 'joinFns', mp))) return isSepExpr(lastArg, scope, helpers) || isSepTerminatedExpr(lastArg, scope, helpers);
  }
  return false;
}
function isNullableSepTerminatedExpr(node, scope, helpers) {
  if (!node) return false;
  if (node.type === 'Identifier') return Boolean(scope && helpers.hasInScope(scope, 'nullableSepTerminated', node.name));
  if (node.type === 'ConditionalExpression') {
    if (isNullishOrEmptyLiteral(node.alternate)) return isSepTerminatedExpr(node.consequent, scope, helpers) || isNullableSepTerminatedExpr(node.consequent, scope, helpers);
    if (isNullishOrEmptyLiteral(node.consequent)) return isSepTerminatedExpr(node.alternate, scope, helpers) || isNullableSepTerminatedExpr(node.alternate, scope, helpers);
    return false;
  }
  return node.type === 'LogicalExpression' && node.operator === '&&'
    && (isSepTerminatedExpr(node.right, scope, helpers) || isNullableSepTerminatedExpr(node.right, scope, helpers));
}
function isDirLikeExpr(node, scope, helpers) {
  if (!node) return false;
  const nm = helpers.idOrProp(node);
  if ((nm && helpers.isDirLikeName(nm)) || (node.type === 'Identifier' && scope && helpers.hasInScope(scope, 'dirVars', node.name))) return true;
  if (isSepTerminatedExpr(node, scope, helpers) || isNullableSepTerminatedExpr(node, scope, helpers) || helpers.isNormalizationExpr(node, scope)) return true;
  if (node.type === 'BinaryExpression' && node.operator === '+') return isDirLikeExpr(node.left, scope, helpers) || (node.right.type === 'Literal' && typeof node.right.value === 'string' && /^[/\\]/.test(node.right.value));
  if (node.type === 'TemplateLiteral') return node.expressions.some((e) => isDirLikeExpr(e, scope, helpers)) || node.quasis.some((q) => typeof (q.value && q.value.cooked) === 'string' && /[/\\]/.test(q.value.cooked));
  return node.type === 'ConditionalExpression' && (isDirLikeExpr(node.consequent, scope, helpers) || isDirLikeExpr(node.alternate, scope, helpers));
}
function ifGuardsSepTermination(ifNode, scope, helpers) {
  if (!ifNode || ifNode.alternate) return null;
  const ew = endsWithSepTarget(ifNode.test, scope, helpers);
  if (!ew || !ew.negated || ew.target.includes('.')) return null;
  const stmts = ifNode.consequent && ifNode.consequent.type === 'BlockStatement' ? ifNode.consequent.body : [ifNode.consequent];
  const expr = stmts.length === 1 && stmts[0] && stmts[0].type === 'ExpressionStatement' ? stmts[0].expression : null;
  if (!expr || expr.type !== 'AssignmentExpression' || expr.left.type !== 'Identifier' || expr.left.name !== ew.target) return null;
  if (expr.operator === '+=') return (isSepExpr(expr.right, scope, helpers) || isSepTerminatedExpr(expr.right, scope, helpers)) ? ew.target : null;
  return expr.operator === '=' && isSepTerminatedExpr(expr.right, scope, helpers) ? ew.target : null;
}
function assertsTruthiness(testNode, targetPath, wantTruthy, helpers) {
  if (!testNode || !targetPath) return false;
  if (helpers.memberPath(testNode) === targetPath) return wantTruthy;
  if (testNode.type === 'UnaryExpression' && testNode.operator === '!') return assertsTruthiness(testNode.argument, targetPath, !wantTruthy, helpers);
  if (testNode.type === 'LogicalExpression' && ((wantTruthy && testNode.operator === '&&') || (!wantTruthy && testNode.operator === '||'))) {
    return assertsTruthiness(testNode.left, targetPath, wantTruthy, helpers) || assertsTruthiness(testNode.right, targetPath, wantTruthy, helpers);
  }
  return Boolean(wantTruthy && testNode.type === 'CallExpression' && helpers.memberPath(testNode.callee) === 'Boolean'
    && testNode.arguments.length === 1 && helpers.memberPath(testNode.arguments[0]) === targetPath);
}
function extractBranchTruthiness(testNode, wantTruthy, out = []) {
  if (!testNode) return out;
  if (wantTruthy) {
    if (testNode.type === 'Identifier') out.push(testNode.name);
    else if (testNode.type === 'LogicalExpression' && testNode.operator === '&&') { extractBranchTruthiness(testNode.left, true, out); extractBranchTruthiness(testNode.right, true, out); }
    else if (testNode.type === 'CallExpression' && testNode.callee.type === 'Identifier' && testNode.callee.name === 'Boolean' && testNode.arguments.length === 1 && testNode.arguments[0].type === 'Identifier') out.push(testNode.arguments[0].name);
  } else if (testNode.type === 'UnaryExpression' && testNode.operator === '!' && testNode.argument.type === 'Identifier') out.push(testNode.argument.name);
  else if (testNode.type === 'LogicalExpression' && testNode.operator === '||') { extractBranchTruthiness(testNode.left, false, out); extractBranchTruthiness(testNode.right, false, out); }
  return out;
}
function walkAstChildren(node, fn) {
  for (const k of Object.keys(node)) if (k !== 'loc' && k !== 'start' && k !== 'end' && k !== 'range' && node[k] && typeof node[k] === 'object') fn(node[k]);
}
function hasAssignTo(node, name) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((x) => hasAssignTo(x, name));
  if (node.type === 'AssignmentExpression' && node.left && node.left.type === 'Identifier' && node.left.name === name) return true;
  if (FN_TYPES.has(node.type)) return false;
  let found = false; walkAstChildren(node, (c) => { if (!found && hasAssignTo(c, name)) found = true; });
  return found;
}
function isTruthinessGuarded(argNode, callNode, ancestors, scope, helpers) {
  const targetPath = helpers.memberPath(argNode);
  if (!targetPath) return false;
  if (!targetPath.includes('.') && scope && helpers.hasInScope(scope, 'truthyVars', targetPath)) return true;
  let cur = callNode;
  for (let i = (ancestors ? ancestors.length : 0) - 1; i >= 0; i -= 1) {
    const anc = ancestors[i];
    if (FN_TYPES.has(anc.type) || anc.type === 'IfStatement' || anc.type === 'ConditionalExpression') break;
    if (anc.type === 'LogicalExpression' && anc.right === cur && !hasAssignTo(anc.right, targetPath)
      && ((anc.operator === '&&' && assertsTruthiness(anc.left, targetPath, true, helpers)) || (anc.operator === '||' && assertsTruthiness(anc.left, targetPath, false, helpers)))) return true;
    cur = anc;
  }
  return false;
}
function isPrependAlternate(alt, arg, recvName, helpers) {
  if (!alt || !recvName) return false;
  if (alt.type === 'BinaryExpression' && alt.operator === '+') return helpers.samePrefixExpr(alt.left, arg) && alt.right.type === 'Identifier' && alt.right.name === recvName;
  if (alt.type === 'TemplateLiteral' && alt.expressions.length >= 1) {
    const last = alt.expressions[alt.expressions.length - 1]; const tail = (alt.quasis[alt.quasis.length - 1] && alt.quasis[alt.quasis.length - 1].value.cooked) || '';
    if (last.type !== 'Identifier' || last.name !== recvName || tail !== '') return false;
    if (alt.expressions.length === 1 && arg.type === 'Literal') return (alt.quasis[0] && alt.quasis[0].value.cooked) === arg.value;
    if (alt.expressions.length === 2 && !(alt.quasis[0].value.cooked || '') && !(alt.quasis[1].value.cooked || '')) return helpers.samePrefixExpr(alt.expressions[0], arg);
  }
  return false;
}
function stripTrailingSlashExpr(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string' && node.value.endsWith('/') && node.value.length >= 2) return { kind: 'lit', value: node.value.slice(0, -1) };
  if (node.type === 'BinaryExpression' && node.operator === '+' && node.right.type === 'Literal' && node.right.value === '/') return { kind: 'node', node: node.left };
  if (node.type === 'TemplateLiteral' && node.expressions.length === 1 && node.quasis[1] && node.quasis[1].value.cooked === '/') {
    const head = (node.quasis[0] && node.quasis[0].value.cooked) || '';
    return head === '' ? { kind: 'node', node: node.expressions[0] } : { kind: 'tpl', head, expr: node.expressions[0] };
  }
  return null;
}
function matchesBasePrefix(other, base, helpers) {
  if (!other || !base) return false;
  if (base.kind === 'lit') return other.type === 'Literal' && other.value === base.value;
  if (base.kind === 'node') return helpers.samePrefixExpr(other, base.node);
  return other.type === 'TemplateLiteral' && other.expressions.length === 1 && ((other.quasis[0] && other.quasis[0].value.cooked) || '') === base.head
    && ((other.quasis[1] && other.quasis[1].value.cooked) || '') === '' && helpers.samePrefixExpr(other.expressions[0], base.expr);
}
function hasExactPrefixSibling(callNode, ancestors, recv, arg, helpers) {
  const base = stripTrailingSlashExpr(arg);
  if (!base || !ancestors || ancestors.length === 0) return false;
  let cur = callNode; let negated = false;
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const anc = ancestors[i];
    if (anc.type === 'ChainExpression') { cur = anc; continue; }
    if (anc.type === 'UnaryExpression' && anc.operator === '!' && anc.argument === cur) { negated = !negated; cur = anc; continue; }
    if (anc.type === 'LogicalExpression' && ((negated && anc.operator === '&&') || (!negated && anc.operator === '||'))) {
      const targetOp = negated ? ['!==', '!='] : ['===', '==']; const queue = [anc.left === cur ? anc.right : anc.left];
      while (queue.length > 0) {
        const part = queue.pop(); if (!part) continue;
        if (part.type === 'LogicalExpression' && part.operator === anc.operator) { queue.push(part.left, part.right); continue; }
        if (part.type === 'BinaryExpression' && targetOp.includes(part.operator)
          && ((helpers.samePrefixExpr(part.left, recv) && matchesBasePrefix(part.right, base, helpers))
            || (helpers.samePrefixExpr(part.right, recv) && matchesBasePrefix(part.left, base, helpers)))) return true;
      }
      cur = anc; continue;
    }
    break;
  }
  return false;
}
function matchesSliceOfPrefix(expr, recv, arg, helpers) {
  if (!expr || expr.type !== 'CallExpression' || expr.callee.type !== 'MemberExpression' || expr.callee.computed
    || expr.callee.property.name !== 'slice' || expr.arguments.length !== 1 || !helpers.samePrefixExpr(expr.callee.object, recv)) return false;
  const lenArg = expr.arguments[0];
  return (lenArg.type === 'MemberExpression' && !lenArg.computed && lenArg.property.name === 'length' && helpers.samePrefixExpr(lenArg.object, arg))
    || Boolean(arg.type === 'Literal' && typeof arg.value === 'string' && lenArg.type === 'Literal' && lenArg.value === arg.value.length);
}
function isPrefixStripIdiom(callNode, ancestors, recv, arg, sepSafe, helpers) {
  if (!sepSafe || !ancestors || ancestors.length === 0) return false;
  let cur = callNode;
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const anc = ancestors[i];
    if (anc.type === 'LogicalExpression' && anc.operator === '&&' && anc.right === cur) { cur = anc; continue; }
    if (anc.type === 'ConditionalExpression' && anc.test === cur) return matchesSliceOfPrefix(anc.consequent, recv, arg, helpers) && helpers.samePrefixExpr(anc.alternate, recv);
    if (anc.type === 'IfStatement' && anc.test === cur && !anc.alternate) {
      const stmts = anc.consequent && anc.consequent.type === 'BlockStatement' ? anc.consequent.body : [anc.consequent];
      const e = stmts.length === 1 && stmts[0] && stmts[0].type === 'ExpressionStatement' ? stmts[0].expression : null;
      return Boolean(e && e.type === 'AssignmentExpression' && e.operator === '=' && helpers.samePrefixExpr(e.left, recv) && matchesSliceOfPrefix(e.right, recv, arg, helpers));
    }
    break;
  }
  return false;
}
function isSafeRelPathClassification(callNode, ancestors, recv, recvName, arg, litCls, scope, helpers) {
  if (!recvName || (scope.fnMeta && scope.fnMeta.hasFsSink) || !/^(?:rel|relpath|relativepath)$/i.test(recvName)) return false;
  if (arg.type === 'Literal' && typeof arg.value === 'string') return litCls === 'path-sep' && !/^[/\\@.]/.test(arg.value);
  return hasExactPrefixSibling(callNode, ancestors, recv, arg, helpers);
}
function isPureChainOnParam(expr, p) {
  if (!expr) return false;
  if (expr.type === 'Identifier') return expr.name === p;
  if (expr.type === 'CallExpression') {
    if (expr.callee.type === 'Identifier' && expr.callee.name === 'String' && expr.arguments.length === 1) return isPureChainOnParam(expr.arguments[0], p);
    if (expr.callee.type === 'MemberExpression' && !expr.callee.computed && CHAIN_WRAPPER_METHODS.has(expr.callee.property.name)) return isPureChainOnParam(expr.callee.object, p);
  }
  return expr.type === 'LogicalExpression' && (expr.operator === '||' || expr.operator === '??') && isPureChainOnParam(expr.left, p) && expr.right.type === 'Literal' && expr.right.value === '';
}
function isNormWrapperFn(fnNode) {
  if (!fnNode || !Array.isArray(fnNode.params) || fnNode.params.length !== 1 || fnNode.params[0].type !== 'Identifier') return false;
  const ret = fnNode.body && fnNode.body.type !== 'BlockStatement' ? fnNode.body
    : (fnNode.body && fnNode.body.body.length === 1 && fnNode.body.body[0].type === 'ReturnStatement' ? fnNode.body.body[0].argument : null);
  return Boolean(ret && isPureChainOnParam(ret, fnNode.params[0].name));
}
const paramNameOf = (p) => (!p ? null : (p.type === 'Identifier' ? p.name : (p.type === 'AssignmentPattern' && p.left.type === 'Identifier' ? p.left.name : null)));
function collectPatternIds(pat, out) {
  if (!pat || typeof pat !== 'object') return;
  if (pat.type === 'Identifier') out.add(pat.name);
  else if (pat.type === 'AssignmentPattern') collectPatternIds(pat.left, out);
  else if (pat.type === 'RestElement') collectPatternIds(pat.argument, out);
  else if (pat.type === 'ArrayPattern') for (const el of pat.elements || []) collectPatternIds(el, out);
  else if (pat.type === 'ObjectPattern') for (const pr of pat.properties || []) collectPatternIds(pr.type === 'RestElement' ? pr.argument : pr.value, out);
}
function addBlockDecls(stmts, out) {
  for (const s of stmts || []) {
    if (s && s.type === 'FunctionDeclaration' && s.id) out.add(s.id.name);
    else if (s && s.type === 'VariableDeclaration') for (const d of s.declarations || []) collectPatternIds(d.id, out);
  }
}
function walkScopedCfg(root, initScope, helpers, hooks) {
  const mkSh = (sh, stmts) => { if (!sh) return null; const nxt = new Set(sh); if (stmts) addBlockDecls(stmts, nxt); return nxt; };
  const visit = (n, parent, scope, inCond, shadowed, depth) => {
    if ((hooks.stop && hooks.stop()) || !n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) visit(x, parent, scope, inCond, shadowed, depth); return; }
    if (hooks.pre && hooks.pre(n, parent, scope, inCond, shadowed, depth) === false) return;
    if (n.type === 'VariableDeclarator') { visit(n.init, n, scope, inCond, shadowed, depth + 1); helpers.recordBinding(n.id, n.init, scope, false, null, inCond); if (n.id && n.id.type !== 'Identifier') visit(n.id, n, scope, inCond, shadowed, depth + 1); return; }
    if (n.type === 'AssignmentExpression') { visit(n.right, n, scope, inCond, shadowed, depth + 1); helpers.recordBinding(n.left, n.right, scope, true, n.operator, inCond); if (n.left && n.left.type !== 'Identifier') visit(n.left, n, scope, inCond, shadowed, depth + 1); return; }
    if (n.type === 'TryStatement') {
      visit(n.block.body, n.block, helpers.createScope(scope, undefined, false, !n.handler || helpers.stmtAlwaysExits(n.handler.body)), false, mkSh(shadowed, n.block.body), depth + 1);
      if (n.handler) visit(n.handler, n, helpers.createScope(scope), false, shadowed, depth + 1);
      if (n.finalizer) visit(n.finalizer, n, helpers.createScope(scope), false, shadowed, depth + 1); return;
    }
    if (n.type === 'SwitchCase') { if (n.test) visit(n.test, n, scope, true, shadowed, depth + 1); visit(n.consequent, n, helpers.createScope(scope), false, mkSh(shadowed, n.consequent), depth + 1); return; }
    if (n.type === 'LogicalExpression') { visit(n.left, n, scope, inCond, shadowed, depth + 1); visit(n.right, n, scope, true, shadowed, depth + 1); return; }
    if (n.type === 'ConditionalExpression') { visit(n.test, n, scope, inCond, shadowed, depth + 1); visit(n.consequent, n, helpers.createScope(scope), true, shadowed, depth + 1); visit(n.alternate, n, helpers.createScope(scope), true, shadowed, depth + 1); return; }
    if (LOOP_TYPES.has(n.type)) {
      const lSh = mkSh(shadowed);
      for (const k of ['init', 'test', 'update', 'left', 'right']) { if (!n[k]) continue; if (lSh && n[k].type === 'VariableDeclaration') addBlockDecls([n[k]], lSh); visit(n[k], n, scope, k === 'update' ? true : inCond, lSh, depth + 1); }
      visit(n.body, n, helpers.createScope(scope), false, lSh, depth + 1); return;
    }
    if (n.type === 'IfStatement') {
      visit(n.test, n, scope, inCond, shadowed, depth + 1); visit(n.consequent, n, helpers.createScope(scope), false, shadowed, depth + 1);
      if (n.alternate) visit(n.alternate, n, helpers.createScope(scope), false, shadowed, depth + 1);
      const sepTarget = hooks.trackIfSep ? ifGuardsSepTermination(n, scope, helpers) : null;
      if (sepTarget) { const { owner, canProp } = helpers.findOwnerScope(scope, sepTarget, inCond); scope.sepTerminated.set(sepTarget, true); if (canProp) { owner.sepTerminated.set(sepTarget, true); owner.sepTainted.set(sepTarget, false); } }
      return;
    }
    const isFn = FN_TYPES.has(n.type); const isBlk = depth > 0 && n.type === 'BlockStatement';
    const nextScope = (isFn || isBlk) ? helpers.createScope(scope, undefined, isFn, false) : scope;
    const nextSh = (isFn || isBlk) ? mkSh(shadowed, isBlk ? n.body : null) : shadowed;
    if (isFn && Array.isArray(n.params)) for (const p of n.params) { const pn = paramNameOf(p); if (pn) { nextScope.declared.add(pn); helpers.clearVarState(nextScope, pn, true); if (nextSh) nextSh.add(pn); } }
    walkAstChildren(n, (c) => visit(c, n, nextScope, isFn ? false : inCond, nextSh, depth + 1));
  };
  visit(root, null, initScope, false, hooks.shadowed || null, 0);
}
function collectExportedNames(ast) {
  const exported = new Set();
  const addIds = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) addIds(x); return; }
    if (n.type === 'Identifier') { exported.add(n.name); return; }
    if (n.type === 'ObjectExpression') { for (const p of n.properties || []) addIds(p.type === 'Property' ? p.value : p.argument); return; }
    walkAstChildren(n, addIds);
  };
  const scan = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) scan(x); return; }
    if (n.type === 'ExportNamedDeclaration') {
      if (n.declaration && n.declaration.id) exported.add(n.declaration.id.name);
      for (const d of (n.declaration && n.declaration.declarations) || []) if (d.id && d.id.type === 'Identifier') exported.add(d.id.name);
      for (const s of n.specifiers || []) if (s.local && s.local.type === 'Identifier') exported.add(s.local.name);
    } else if (n.type === 'ExportDefaultDeclaration' && n.declaration) {
      const id = n.declaration.type === 'Identifier' ? n.declaration.name : (n.declaration.id && n.declaration.id.name);
      if (id) exported.add(id);
    } else if (n.type === 'AssignmentExpression' && n.left.type === 'MemberExpression' && !n.left.computed) {
      const mp = n.left.object.type === 'Identifier' ? `${n.left.object.name}.${n.left.property.name}` : (n.left.object.type === 'MemberExpression' && n.left.object.object.type === 'Identifier' ? `${n.left.object.object.name}.${n.left.object.property.name}` : '');
      if (mp === 'module.exports' || mp.startsWith('exports.')) addIds(n.right);
    }
    walkAstChildren(n, scan);
  };
  scan(ast); return exported;
}
function collectReturnedNormProps(fnNode, baseScope, helpers) {
  const propOk = new Map(); const propSeen = new Set(); let bailed = false;
  const probeScope = helpers.createScope(baseScope, undefined, true, false);
  for (const p of fnNode.params || []) { const pn = paramNameOf(p); if (pn) { probeScope.declared.add(pn); helpers.clearVarState(probeScope, pn, true); } }
  const collectObjs = (e, out) => (e && e.type === 'ObjectExpression' ? (out.push(e), true) : (e && e.type === 'ConditionalExpression' ? collectObjs(e.consequent, out) && collectObjs(e.alternate, out) : false));
  const inspectReturn = (arg, curScope) => {
    const objs = []; if (!collectObjs(arg, objs)) { bailed = true; return; }
    for (const obj of objs) for (const p of obj.properties || []) {
      if (p.type !== 'Property' || p.computed || p.key.type !== 'Identifier') { bailed = true; return; }
      if (isNullishOrEmptyLiteral(p.value)) continue;
      const ok = helpers.isNormalizationExpr(p.value, curScope);
      propSeen.add(p.key.name); propOk.set(p.key.name, propOk.has(p.key.name) ? (propOk.get(p.key.name) && ok) : ok);
    }
  };
  if (fnNode.body && fnNode.body.type !== 'BlockStatement') inspectReturn(fnNode.body, probeScope);
  else walkScopedCfg(fnNode.body, probeScope, helpers, { stop: () => bailed, pre: (n, _p, s, _c, _sh, d) => { if (d > 0 && FN_TYPES.has(n.type)) return false; if (n.type === 'ReturnStatement') { if (n.argument) inspectReturn(n.argument, s); else bailed = true; return false; } return true; } });
  const out = new Set(); if (!bailed) for (const k of propSeen) if (propOk.get(k) === true) out.add(k);
  return out;
}
function collectModuleHelperProofs(ast, rootScope, helpers) {
  const exported = collectExportedNames(ast); const privateFns = new Map(); const fnDeclIds = new Set();
  const registerFn = (name, idNode, fnNode) => {
    fnDeclIds.add(idNode);
    if (isNormWrapperFn(fnNode)) rootScope.normWrappers.add(name);
    const rProps = collectReturnedNormProps(fnNode, rootScope, helpers);
    if (rProps.size > 0) rootScope.fnReturnedNormProps.set(name, rProps);
    if (exported.has(name)) return;
    const rawParams = fnNode.params || []; const params = rawParams.map(paramNameOf);
    const defInfo = rawParams.map((p) => (!p || p.type !== 'AssignmentPattern' ? { hasDef: false }
      : { hasDef: true, defNorm: helpers.isNormalizationExpr(p.right, rootScope), defSep: isSepTerminatedExpr(p.right, rootScope, helpers), defNullish: isNullishOrEmptyLiteral(p.right) }));
    privateFns.set(name, { node: fnNode, params, defInfo, escaped: false, callCount: 0, allNorm: params.map(() => true), allSep: params.map(() => true), allNullableSep: params.map(() => true), hasSomeSep: params.map(() => false) });
  };
  for (const stmt of (ast.body || [])) {
    if (stmt.type === 'FunctionDeclaration' && stmt.id) registerFn(stmt.id.name, stmt.id, stmt);
    else if (stmt.type === 'VariableDeclaration') for (const d of stmt.declarations || []) if (d.id && d.id.type === 'Identifier' && d.init && FN_TYPES.has(d.init.type)) registerFn(d.id.name, d.id, d.init);
  }
  if (privateFns.size === 0) return { helperProofs: new Map() };
  walkScopedCfg(ast, helpers.createScope(rootScope), helpers, {
    shadowed: new Set(), trackIfSep: true,
    pre: (n, parent, scope, _c, shadowed) => {
      if (n.type === 'Identifier' && privateFns.has(n.name) && !fnDeclIds.has(n) && !shadowed.has(n.name)) {
        const okRef = parent && ((parent.type === 'CallExpression' && parent.callee === n) || (parent.type === 'Property' && !parent.computed && parent.key === n) || (parent.type === 'MemberExpression' && !parent.computed && parent.property === n));
        if (!okRef) privateFns.get(n.name).escaped = true;
      }
      if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && privateFns.has(n.callee.name) && !shadowed.has(n.callee.name)) {
        const fnInfo = privateFns.get(n.callee.name); const args = n.arguments || [];
        if (args.some((a) => a && a.type === 'SpreadElement')) { fnInfo.escaped = true; return true; }
        fnInfo.callCount += 1;
        for (let i = 0; i < fnInfo.params.length; i += 1) {
          const a = i < args.length ? args[i] : null;
          fnInfo.allNorm[i] = fnInfo.allNorm[i] && Boolean(a && helpers.isNormalizationExpr(a, scope));
          const isSep = Boolean(a && isSepTerminatedExpr(a, scope, helpers)); const isNulSep = Boolean(a && isNullableSepTerminatedExpr(a, scope, helpers));
          fnInfo.allSep[i] = fnInfo.allSep[i] && isSep;
          fnInfo.allNullableSep[i] = fnInfo.allNullableSep[i] && (!a || isNullishOrEmptyLiteral(a) || isSep || isNulSep);
          if (isSep || isNulSep) fnInfo.hasSomeSep[i] = true;
        }
      }
      return true;
    },
  });
  const helperProofs = new Map();
  for (const info of privateFns.values()) {
    if (info.escaped || info.callCount === 0) continue;
    const normParams = new Set(); const sepParams = new Set(); const nullableSepParams = new Set();
    info.params.forEach((p, i) => {
      if (!p) return; const d = info.defInfo[i];
      if (info.allNorm[i] && (!d.hasDef || d.defNorm)) normParams.add(i);
      if (info.allSep[i] && (!d.hasDef || d.defSep)) sepParams.add(i);
      else if (info.allNullableSep[i] && info.hasSomeSep[i] && (!d.hasDef || d.defNullish || d.defSep)) nullableSepParams.add(i);
    });
    if (normParams.size || sepParams.size || nullableSepParams.size) helperProofs.set(info.node, { normParams, sepParams, nullableSepParams });
  }
  return { helperProofs };
}

module.exports = {
  isNullishOrEmptyLiteral, isSepExpr, endsWithSepTarget, isSepTerminatedExpr,
  isNullableSepTerminatedExpr, isDirLikeExpr, ifGuardsSepTermination, extractBranchTruthiness,
  isTruthinessGuarded, isPrependAlternate, hasExactPrefixSibling,
  isPrefixStripIdiom, isSafeRelPathClassification, paramNameOf, collectModuleHelperProofs,
};
