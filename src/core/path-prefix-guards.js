'use strict';
/**
 * AST separator-termination, truthiness-guard, prefix-strip, relative-path
 * classification, and same-file private-helper call-site proof helpers for GT-F.144.
 */

const CHAIN_WRAPPER_METHODS = new Set(['split', 'join', 'replace', 'replaceAll', 'toLowerCase', 'toUpperCase', 'trim']);
const FN_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const LOOP_TYPES = new Set(['WhileStatement', 'DoWhileStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement']);

function isNullishOrEmptyLiteral(node) {
  if (!node) return false;
  if (node.type === 'Literal') return node.value === null || node.value === '' || node.value === false;
  return (node.type === 'Identifier' && node.name === 'undefined') || (node.type === 'UnaryExpression' && node.operator === 'void');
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
    && test.callee.property.name === 'endsWith' && isSepExpr(test.arguments[0], scope, helpers)) {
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
    if (ew) {
      const keep = ew.negated ? node.alternate : node.consequent;
      const append = ew.negated ? node.consequent : node.alternate;
      if ((helpers.memberPath(keep) === ew.target || isSepTerminatedExpr(keep, scope, helpers)) && isSepTerminatedExpr(append, scope, helpers)) return true;
    }
    return isSepTerminatedExpr(node.consequent, scope, helpers) && isSepTerminatedExpr(node.alternate, scope, helpers);
  }
  if (node.type === 'CallExpression' && node.arguments.length > 0) {
    const mp = helpers.memberPath(node.callee);
    if (mp === 'path.join' || mp === 'path.posix.join' || mp === 'path.win32.join' || (mp && scope && helpers.hasInScope(scope, 'joinFns', mp))) {
      const lastArg = node.arguments[node.arguments.length - 1];
      return isSepExpr(lastArg, scope, helpers) || isSepTerminatedExpr(lastArg, scope, helpers);
    }
  }
  return false;
}
function isNullableSepTerminatedExpr(node, scope, helpers) {
  if (!node) return false;
  if (node.type === 'Identifier') return Boolean(scope && helpers.hasInScope(scope, 'nullableSepTerminated', node.name));
  if (node.type === 'ConditionalExpression') {
    const cSep = isSepTerminatedExpr(node.consequent, scope, helpers) || isNullableSepTerminatedExpr(node.consequent, scope, helpers);
    const aSep = isSepTerminatedExpr(node.alternate, scope, helpers) || isNullableSepTerminatedExpr(node.alternate, scope, helpers);
    return (cSep && isNullishOrEmptyLiteral(node.alternate)) || (aSep && isNullishOrEmptyLiteral(node.consequent));
  }
  if (node.type === 'LogicalExpression' && node.operator === '&&') return isSepTerminatedExpr(node.right, scope, helpers) || isNullableSepTerminatedExpr(node.right, scope, helpers);
  return false;
}
function isDirLikeExpr(node, scope, helpers) {
  if (!node) return false;
  const nm = helpers.idOrProp(node);
  if (nm && helpers.isDirLikeName(nm)) return true;
  if (node.type === 'Identifier' && scope && helpers.hasInScope(scope, 'dirVars', node.name)) return true;
  if (isSepTerminatedExpr(node, scope, helpers) || isNullableSepTerminatedExpr(node, scope, helpers) || helpers.isNormalizationExpr(node, scope)) return true;
  if (node.type === 'BinaryExpression' && node.operator === '+') return isDirLikeExpr(node.left, scope, helpers) || (node.right.type === 'Literal' && typeof node.right.value === 'string' && /^[/\\]/.test(node.right.value));
  if (node.type === 'TemplateLiteral') return node.expressions.some((e) => isDirLikeExpr(e, scope, helpers)) || node.quasis.some((q) => typeof (q.value && q.value.cooked) === 'string' && /[/\\]/.test(q.value.cooked));
  if (node.type === 'ConditionalExpression') return isDirLikeExpr(node.consequent, scope, helpers) || isDirLikeExpr(node.alternate, scope, helpers);
  return false;
}
function ifGuardsSepTermination(ifNode, scope, helpers) {
  if (!ifNode || ifNode.alternate) return null;
  const ew = endsWithSepTarget(ifNode.test, scope, helpers);
  if (!ew || !ew.negated || ew.target.includes('.')) return null;
  const stmts = ifNode.consequent && ifNode.consequent.type === 'BlockStatement' ? ifNode.consequent.body : [ifNode.consequent];
  if (stmts.length !== 1 || !stmts[0] || stmts[0].type !== 'ExpressionStatement') return null;
  const expr = stmts[0].expression;
  if (!expr || expr.type !== 'AssignmentExpression' || expr.left.type !== 'Identifier' || expr.left.name !== ew.target) return null;
  if (expr.operator === '+=') return (isSepExpr(expr.right, scope, helpers) || isSepTerminatedExpr(expr.right, scope, helpers)) ? ew.target : null;
  return expr.operator === '=' && isSepTerminatedExpr(expr.right, scope, helpers) ? ew.target : null;
}
function assertsTruthiness(testNode, targetPath, wantTruthy, helpers) {
  if (!testNode || !targetPath) return false;
  if (helpers.memberPath(testNode) === targetPath) return wantTruthy;
  if (testNode.type === 'UnaryExpression' && testNode.operator === '!') return assertsTruthiness(testNode.argument, targetPath, !wantTruthy, helpers);
  if (testNode.type === 'LogicalExpression') {
    if (wantTruthy && testNode.operator === '&&') return assertsTruthiness(testNode.left, targetPath, true, helpers) || assertsTruthiness(testNode.right, targetPath, true, helpers);
    if (!wantTruthy && testNode.operator === '||') return assertsTruthiness(testNode.left, targetPath, false, helpers) || assertsTruthiness(testNode.right, targetPath, false, helpers);
  }
  if (testNode.type === 'BinaryExpression') {
    const match = (a, b) => helpers.memberPath(a) === targetPath && isNullishOrEmptyLiteral(b);
    if (wantTruthy && (testNode.operator === '!==' || testNode.operator === '!=')) return match(testNode.left, testNode.right) || match(testNode.right, testNode.left);
    if (!wantTruthy && (testNode.operator === '===' || testNode.operator === '==')) return match(testNode.left, testNode.right) || match(testNode.right, testNode.left);
  }
  return Boolean(wantTruthy && testNode.type === 'CallExpression' && helpers.memberPath(testNode.callee) === 'Boolean'
    && testNode.arguments.length === 1 && helpers.memberPath(testNode.arguments[0]) === targetPath);
}
function extractFalsyGuards(testNode, out = []) {
  if (!testNode) return out;
  if (testNode.type === 'UnaryExpression' && testNode.operator === '!' && testNode.argument.type === 'Identifier') out.push(testNode.argument.name);
  else if (testNode.type === 'LogicalExpression' && testNode.operator === '||') { extractFalsyGuards(testNode.left, out); extractFalsyGuards(testNode.right, out); }
  else if (testNode.type === 'BinaryExpression' && (testNode.operator === '===' || testNode.operator === '==')) {
    if (testNode.left.type === 'Identifier' && isNullishOrEmptyLiteral(testNode.right)) out.push(testNode.left.name);
    else if (testNode.right.type === 'Identifier' && isNullishOrEmptyLiteral(testNode.left)) out.push(testNode.right.name);
  }
  return out;
}
function isTruthinessGuarded(argNode, callNode, ancestors, scope, helpers) {
  const targetPath = helpers.memberPath(argNode);
  if (!targetPath) return false;
  if (!targetPath.includes('.') && scope && helpers.hasInScope(scope, 'truthyVars', targetPath)) return true;
  let cur = callNode;
  for (let i = (ancestors ? ancestors.length : 0) - 1; i >= 0; i -= 1) {
    const anc = ancestors[i];
    if (FN_TYPES.has(anc.type)) break;
    if (anc.type === 'LogicalExpression') {
      if (anc.operator === '&&' && anc.right === cur && assertsTruthiness(anc.left, targetPath, true, helpers)) return true;
      if (anc.operator === '||' && anc.right === cur && assertsTruthiness(anc.left, targetPath, false, helpers)) return true;
    } else if (anc.type === 'ConditionalExpression' || anc.type === 'IfStatement') {
      if (anc.consequent === cur && assertsTruthiness(anc.test, targetPath, true, helpers)) return true;
      if (anc.alternate === cur && assertsTruthiness(anc.test, targetPath, false, helpers)) return true;
    }
    cur = anc;
  }
  return false;
}
function isPrependAlternate(alt, arg, recvName, helpers) {
  if (!alt || !recvName) return false;
  if (alt.type === 'BinaryExpression' && alt.operator === '+') return helpers.samePrefixExpr(alt.left, arg) && alt.right.type === 'Identifier' && alt.right.name === recvName;
  if (alt.type === 'TemplateLiteral' && alt.expressions.length >= 1) {
    const last = alt.expressions[alt.expressions.length - 1];
    const tail = (alt.quasis[alt.quasis.length - 1] && alt.quasis[alt.quasis.length - 1].value.cooked) || '';
    if (last.type !== 'Identifier' || last.name !== recvName || tail !== '') return false;
    if (alt.expressions.length === 1 && arg.type === 'Literal') return (alt.quasis[0] && alt.quasis[0].value.cooked) === arg.value;
    if (alt.expressions.length === 2 && (alt.quasis[0].value.cooked || '') === '' && (alt.quasis[1].value.cooked || '') === '') return helpers.samePrefixExpr(alt.expressions[0], arg);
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
      const targetOp = negated ? ['!==', '!='] : ['===', '=='];
      const queue = [anc.left === cur ? anc.right : anc.left];
      while (queue.length > 0) {
        const part = queue.pop();
        if (!part) continue;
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
  if (lenArg.type === 'MemberExpression' && !lenArg.computed && lenArg.property.name === 'length' && helpers.samePrefixExpr(lenArg.object, arg)) return true;
  return Boolean(arg.type === 'Literal' && typeof arg.value === 'string' && lenArg.type === 'Literal' && lenArg.value === arg.value.length);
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
      if (stmts.length !== 1 || !stmts[0] || stmts[0].type !== 'ExpressionStatement') return false;
      const e = stmts[0].expression;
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
function isPureChainOnParam(expr, paramName) {
  if (!expr) return false;
  if (expr.type === 'Identifier') return expr.name === paramName;
  if (expr.type === 'CallExpression') {
    if (expr.callee.type === 'Identifier' && expr.callee.name === 'String' && expr.arguments.length === 1) return isPureChainOnParam(expr.arguments[0], paramName);
    if (expr.callee.type === 'MemberExpression' && !expr.callee.computed && CHAIN_WRAPPER_METHODS.has(expr.callee.property.name)) return isPureChainOnParam(expr.callee.object, paramName);
  }
  return expr.type === 'LogicalExpression' && (expr.operator === '||' || expr.operator === '??') && isPureChainOnParam(expr.left, paramName) && expr.right.type === 'Literal' && expr.right.value === '';
}
function isNormWrapperFn(fnNode) {
  if (!fnNode || !Array.isArray(fnNode.params) || fnNode.params.length !== 1 || fnNode.params[0].type !== 'Identifier') return false;
  const ret = fnNode.body && fnNode.body.type !== 'BlockStatement' ? fnNode.body
    : (fnNode.body && fnNode.body.body.length === 1 && fnNode.body.body[0].type === 'ReturnStatement' ? fnNode.body.body[0].argument : null);
  return Boolean(ret && isPureChainOnParam(ret, fnNode.params[0].name));
}
const paramNameOf = (p) => (!p ? null : (p.type === 'Identifier' ? p.name : (p.type === 'AssignmentPattern' && p.left.type === 'Identifier' ? p.left.name : null)));
function walkAstChildren(node, fn) {
  for (const k of Object.keys(node)) if (k !== 'loc' && k !== 'start' && k !== 'end' && k !== 'range' && node[k] && typeof node[k] === 'object') fn(node[k]);
}
function collectExportedNames(ast) {
  const exported = new Set();
  const addIds = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) addIds(x); return; }
    if (n.type === 'Identifier') { exported.add(n.name); return; }
    if (n.type === 'ObjectExpression') { for (const p of n.properties || []) if (p.type === 'Property') addIds(p.value); else if (p.type === 'SpreadElement') addIds(p.argument); return; }
    walkAstChildren(n, addIds);
  };
  const scan = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) scan(x); return; }
    if (n.type === 'ExportNamedDeclaration') {
      if (n.declaration && n.declaration.type === 'FunctionDeclaration' && n.declaration.id) exported.add(n.declaration.id.name);
      if (n.declaration && n.declaration.type === 'VariableDeclaration') for (const d of n.declaration.declarations || []) if (d.id && d.id.type === 'Identifier') exported.add(d.id.name);
      for (const s of n.specifiers || []) if (s.local && s.local.type === 'Identifier') exported.add(s.local.name);
    } else if (n.type === 'ExportDefaultDeclaration') {
      if (n.declaration && n.declaration.type === 'Identifier') exported.add(n.declaration.name);
      else if (n.declaration && n.declaration.type === 'FunctionDeclaration' && n.declaration.id) exported.add(n.declaration.id.name);
    } else if (n.type === 'AssignmentExpression' && n.left.type === 'MemberExpression' && !n.left.computed) {
      const obj = n.left.object; const prop = n.left.property;
      if ((obj.type === 'Identifier' && (obj.name === 'exports' || (obj.name === 'module' && prop.name === 'exports')))
        || (obj.type === 'MemberExpression' && obj.object.type === 'Identifier' && obj.object.name === 'module' && obj.property.name === 'exports')) addIds(n.right);
    }
    walkAstChildren(n, scan);
  };
  scan(ast);
  return exported;
}
function collectReturnedNormProps(fnNode, baseScope, helpers) {
  const localNorm = new Set(); const propOk = new Map(); const propSeen = new Set();
  const probeScope = helpers.createScope(baseScope, undefined, true, false);
  const collectObjs = (e, out) => {
    if (!e) return;
    if (e.type === 'ObjectExpression') out.push(e);
    else if (e.type === 'ConditionalExpression') { collectObjs(e.consequent, out); collectObjs(e.alternate, out); }
  };
  const scanBody = (n, depth) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) scanBody(x, depth); return; }
    if (depth > 0 && FN_TYPES.has(n.type)) return;
    if (n.type === 'VariableDeclarator' && n.id && n.id.type === 'Identifier' && n.init && helpers.isNormalizationExpr(n.init, probeScope)) { probeScope.normalized.set(n.id.name, true); localNorm.add(n.id.name); }
    else if (n.type === 'AssignmentExpression' && n.left && n.left.type === 'Identifier' && n.operator === '=') {
      const ok = helpers.isNormalizationExpr(n.right, probeScope);
      probeScope.normalized.set(n.left.name, ok);
      if (ok) localNorm.add(n.left.name); else localNorm.delete(n.left.name);
    } else if (n.type === 'ReturnStatement' && n.argument) {
      const objs = []; collectObjs(n.argument, objs);
      for (const obj of objs) for (const p of obj.properties || []) {
        if (p.type !== 'Property' || p.computed || p.key.type !== 'Identifier' || isNullishOrEmptyLiteral(p.value)) continue;
        const ok = helpers.isNormalizationExpr(p.value, probeScope) || (p.value.type === 'Identifier' && localNorm.has(p.value.name));
        propSeen.add(p.key.name);
        propOk.set(p.key.name, propOk.has(p.key.name) ? (propOk.get(p.key.name) && ok) : ok);
      }
    }
    walkAstChildren(n, (c) => scanBody(c, depth + 1));
  };
  scanBody(fnNode.body, 0);
  const out = new Set();
  for (const k of propSeen) if (propOk.get(k) === true) out.add(k);
  return out;
}
function collectModuleHelperProofs(ast, rootScope, helpers) {
  const exported = collectExportedNames(ast);
  const privateFns = new Map(); const fnDeclIds = new Set();
  const registerFn = (name, idNode, fnNode) => {
    fnDeclIds.add(idNode);
    if (isNormWrapperFn(fnNode)) rootScope.normWrappers.add(name);
    const rProps = collectReturnedNormProps(fnNode, rootScope, helpers);
    if (rProps.size > 0) rootScope.fnReturnedNormProps.set(name, rProps);
    if (!exported.has(name)) {
      const params = (fnNode.params || []).map(paramNameOf);
      privateFns.set(name, { node: fnNode, params, escaped: false, callCount: 0, allNorm: params.map(() => true), allSep: params.map(() => true), allNullableSep: params.map(() => true), hasSomeSep: params.map(() => false) });
    }
  };
  for (const stmt of (ast.body || [])) {
    if (stmt.type === 'FunctionDeclaration' && stmt.id) registerFn(stmt.id.name, stmt.id, stmt);
    else if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations || []) if (d.id && d.id.type === 'Identifier' && d.init && FN_TYPES.has(d.init.type)) registerFn(d.id.name, d.id, d.init);
    }
  }
  if (privateFns.size === 0) return { helperProofs: new Map() };
  const recordCall = (fnInfo, args, scope) => {
    if (args.some((a) => a && a.type === 'SpreadElement')) { fnInfo.escaped = true; return; }
    fnInfo.callCount += 1;
    for (let i = 0; i < fnInfo.params.length; i += 1) {
      const a = i < args.length ? args[i] : null;
      fnInfo.allNorm[i] = fnInfo.allNorm[i] && Boolean(a && helpers.isNormalizationExpr(a, scope));
      const isSep = Boolean(a && isSepTerminatedExpr(a, scope, helpers));
      const isNulSep = Boolean(a && isNullableSepTerminatedExpr(a, scope, helpers));
      fnInfo.allSep[i] = fnInfo.allSep[i] && isSep;
      fnInfo.allNullableSep[i] = fnInfo.allNullableSep[i] && (!a || isNullishOrEmptyLiteral(a) || isSep || isNulSep);
      if (isSep || isNulSep) fnInfo.hasSomeSep[i] = true;
    }
  };
  const scanCalls = (n, parent, scope, inCond, shadowed) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) scanCalls(x, parent, scope, inCond, shadowed); return; }
    if (n.type === 'Identifier' && privateFns.has(n.name) && !fnDeclIds.has(n) && !shadowed.has(n.name)) {
      const okRef = (parent && parent.type === 'CallExpression' && parent.callee === n)
        || (parent && parent.type === 'Property' && !parent.computed && parent.key === n)
        || (parent && parent.type === 'MemberExpression' && !parent.computed && parent.property === n);
      if (!okRef) privateFns.get(n.name).escaped = true;
    }
    if (n.type === 'VariableDeclarator') { scanCalls(n.init, n, scope, inCond, shadowed); helpers.recordBinding(n.id, n.init, scope, false, null, inCond); if (n.id && n.id.type !== 'Identifier') scanCalls(n.id, n, scope, inCond, shadowed); return; }
    if (n.type === 'AssignmentExpression') { scanCalls(n.right, n, scope, inCond, shadowed); helpers.recordBinding(n.left, n.right, scope, true, n.operator, inCond); if (n.left && n.left.type !== 'Identifier') scanCalls(n.left, n, scope, inCond, shadowed); return; }
    if (n.type === 'TryStatement') {
      scanCalls(n.block.body, n.block, helpers.createScope(scope, undefined, false, !n.handler || helpers.stmtAlwaysExits(n.handler.body)), false, shadowed);
      if (n.handler) scanCalls(n.handler, n, scope, false, shadowed);
      if (n.finalizer) scanCalls(n.finalizer, n, scope, false, shadowed);
      return;
    }
    if (n.type === 'SwitchCase') { if (n.test) scanCalls(n.test, n, scope, true, shadowed); scanCalls(n.consequent, n, helpers.createScope(scope), false, shadowed); return; }
    if (n.type === 'LogicalExpression') { scanCalls(n.left, n, scope, inCond, shadowed); scanCalls(n.right, n, scope, true, shadowed); return; }
    if (n.type === 'ConditionalExpression') { scanCalls(n.test, n, scope, inCond, shadowed); scanCalls(n.consequent, n, helpers.createScope(scope), true, shadowed); scanCalls(n.alternate, n, helpers.createScope(scope), true, shadowed); return; }
    if (LOOP_TYPES.has(n.type)) { for (const k of ['init', 'test', 'update', 'left', 'right']) if (n[k]) scanCalls(n[k], n, scope, k === 'update' ? true : inCond, shadowed); scanCalls(n.body, n, helpers.createScope(scope), false, shadowed); return; }
    if (n.type === 'IfStatement') {
      scanCalls(n.test, n, scope, inCond, shadowed); scanCalls(n.consequent, n, helpers.createScope(scope), false, shadowed);
      if (n.alternate) scanCalls(n.alternate, n, helpers.createScope(scope), false, shadowed);
      const sepTarget = ifGuardsSepTermination(n, scope, helpers);
      if (sepTarget) {
        const { owner, canProp } = helpers.findOwnerScope(scope, sepTarget, inCond);
        scope.sepTerminated.set(sepTarget, true);
        if (canProp) { owner.sepTerminated.set(sepTarget, true); owner.sepTainted.set(sepTarget, false); }
      }
      return;
    }
    if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && privateFns.has(n.callee.name) && !shadowed.has(n.callee.name)) recordCall(privateFns.get(n.callee.name), n.arguments || [], scope);
    const isFn = FN_TYPES.has(n.type);
    const nextScope = (isFn || n.type === 'BlockStatement') ? helpers.createScope(scope, undefined, isFn, false) : scope;
    const nextShadow = isFn ? new Set(shadowed) : shadowed;
    if (isFn && Array.isArray(n.params)) for (const p of n.params) { const pn = paramNameOf(p); if (pn) { helpers.clearVarState(nextScope, pn, true); nextShadow.add(pn); } }
    walkAstChildren(n, (c) => scanCalls(c, n, nextScope, isFn ? false : inCond, nextShadow));
  };
  scanCalls(ast, null, helpers.createScope(rootScope), false, new Set());
  const helperProofs = new Map();
  for (const info of privateFns.values()) {
    if (info.escaped || info.callCount === 0) continue;
    const normParams = new Set(); const sepParams = new Set(); const nullableSepParams = new Set();
    for (let i = 0; i < info.params.length; i += 1) {
      if (!info.params[i]) continue;
      if (info.allNorm[i]) normParams.add(i);
      if (info.allSep[i]) sepParams.add(i);
      else if (info.allNullableSep[i] && info.hasSomeSep[i]) nullableSepParams.add(i);
    }
    if (normParams.size || sepParams.size || nullableSepParams.size) helperProofs.set(info.node, { normParams, sepParams, nullableSepParams });
  }
  return { helperProofs };
}

module.exports = {
  isNullishOrEmptyLiteral, isSepExpr, endsWithSepTarget, isSepTerminatedExpr,
  isNullableSepTerminatedExpr, isDirLikeExpr, ifGuardsSepTermination, extractFalsyGuards,
  isTruthinessGuarded, isPrependAlternate, hasExactPrefixSibling,
  isPrefixStripIdiom, isSafeRelPathClassification, paramNameOf, collectModuleHelperProofs,
};
