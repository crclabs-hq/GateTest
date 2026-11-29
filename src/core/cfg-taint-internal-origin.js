'use strict';

/**
 * Internal-origin proof for the server-side `<a href>` XSS prover.
 *
 * The prover (cfg-taint-patterns.js) fires on a structural shape: an HTML
 * string with an open `<a href="` and a dynamic part. That shape is only an
 * XSS when the dynamic part is attacker-influenced. axios `examples/server.js`
 * builds its index page from `fs.readdirSync(__dirname)`: the names come from
 * the repo's own directory, and `req.url` never reaches the template. Reading
 * a local variable named `url` is not a request source.
 *
 * This module answers one question: can the value be traced, through literals,
 * local declarations, array methods and local helpers, to a filesystem listing
 * or a build-time constant, with no request source on the way? Anything it
 * cannot prove stays "not internal", so the prover keeps firing (an unknown
 * function parameter is still treated as untrusted, as before).
 */

const { memberPath, REQUEST_SOURCE_RE } = require('./cfg-taint-domain');

const FN_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const BUILD_CONSTANTS = new Set(['__dirname', '__filename']);
const FS_LISTING_CALLS = new Set(['readdirSync', 'readdir', 'scandirSync', 'globSync', 'glob']);
const ITERATION_METHODS = new Set(['map', 'forEach', 'filter', 'flatMap', 'find', 'some', 'every', 'reduce']);
const PURE_VALUE_METHODS = new Set([
  'map', 'filter', 'flatMap', 'slice', 'sort', 'reverse', 'concat', 'join', 'toString', 'trim',
  'toLowerCase', 'toUpperCase', 'replace', 'replaceAll', 'split', 'at', 'find', 'flat',
]);
const PATH_CALLS = new Set(['path.dirname', 'path.basename', 'path.join', 'path.resolve', 'path.normalize', 'path.relative', 'path.extname', 'url.fileURLToPath', 'process.cwd']);
const MAX_DEPTH = 12;

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (visit(node) === false) return;
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range') continue;
    const val = node[key];
    if (Array.isArray(val)) val.forEach((item) => walk(item, visit));
    else if (val && typeof val === 'object' && val.type) walk(val, visit);
  }
}

const parentCache = new WeakMap();

/** node -> parent for one program, built once. */
function parentsOf(program) {
  let map = parentCache.get(program);
  if (map) return map;
  map = new WeakMap();
  const link = (node) => {
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range') continue;
      const val = node[key];
      for (const child of Array.isArray(val) ? val : [val]) {
        if (child && typeof child === 'object' && child.type) { map.set(child, node); link(child); }
      }
    }
  };
  link(program);
  parentCache.set(program, map);
  return map;
}

/** Walk `scope` without entering nested functions, calling visit(node). */
function walkScope(scope, visit) {
  const go = (node, isRoot) => {
    if (!node || typeof node !== 'object') return;
    if (!isRoot && FN_TYPES.has(node.type)) { visit(node); return; }
    visit(node);
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range') continue;
      const val = node[key];
      if (Array.isArray(val)) val.forEach((c) => go(c, false));
      else if (val && typeof val === 'object' && val.type) go(val, false);
    }
  };
  go(scope.type === 'Program' ? scope : scope.body, true);
}

/** Nearest enclosing function-or-program scope that declares `name`: { scope, param, inits }. */
function resolveDeclaration(identNode, program) {
  const parents = parentsOf(program);
  for (let scope = parents.get(identNode); scope; scope = parents.get(scope)) {
    if (!FN_TYPES.has(scope.type) && scope.type !== 'Program') continue;
    const name = identNode.name;
    const isParam = (scope.params || []).some((p) => p.type === 'Identifier' && p.name === name);
    const inits = []; let declared = false;
    walkScope(scope, (n) => {
      if (n.type === 'VariableDeclarator' && n.id && n.id.type === 'Identifier' && n.id.name === name) { declared = true; if (n.init) inits.push(n.init); }
      if (n.type === 'FunctionDeclaration' && n.id && n.id.name === name && n !== scope) declared = true;
    });
    if (!isParam && !declared) continue;
    walk(program, (n) => { // reassignments anywhere: `dirs = listDirs(...)`
      if (n.type === 'AssignmentExpression' && n.operator === '=' && n.left.type === 'Identifier' && n.left.name === name) inits.push(n.right);
      return true;
    });
    return { scope, isParam, declared, inits };
  }
  return null;
}

function findFunction(program, name) {
  let found = null;
  walk(program, (n) => {
    if (found) return false;
    if (n.type === 'FunctionDeclaration' && n.id && n.id.name === name) found = n;
    else if (n.type === 'VariableDeclarator' && n.id && n.id.name === name && n.init && FN_TYPES.has(n.init.type)) found = n.init;
    return !found;
  });
  return found;
}

function bodyEvidence(fnNode) {
  const ev = { listsFs: false, request: false };
  walk(fnNode.body, (n) => {
    if (n.type === 'CallExpression') {
      const prop = n.callee && n.callee.type === 'MemberExpression' && n.callee.property && n.callee.property.name;
      const bare = n.callee && n.callee.type === 'Identifier' && n.callee.name;
      if (FS_LISTING_CALLS.has(prop) || FS_LISTING_CALLS.has(bare)) ev.listsFs = true;
    }
    if (n.type === 'MemberExpression' && REQUEST_SOURCE_RE.test(memberPath(n) || '')) ev.request = true;
    return true;
  });
  return ev;
}

/** The callback parameter of `recv.map(function (name) {...})` is internal when `recv` is. */
function iterationParamIsInternal(fnScope, program, depth) {
  const call = parentsOf(program).get(fnScope);
  if (!call || call.type !== 'CallExpression' || !(call.arguments || []).includes(fnScope)) return false;
  if (!call.callee || call.callee.type !== 'MemberExpression') return false;
  if (!ITERATION_METHODS.has(call.callee.property && call.callee.property.name)) return false;
  return isInternalOrigin(call.callee.object, program, depth + 1);
}

function callIsInternal(expr, program, depth) {
  const callee = expr.callee;
  if (!callee) return false; // a non-ESTree call node (TypeScript adapter): not provable, stays untrusted
  if (callee.type === 'MemberExpression') {
    const prop = callee.property && callee.property.name;
    if (FS_LISTING_CALLS.has(prop)) return true;
    if (PATH_CALLS.has(memberPath(callee))) return (expr.arguments || []).every((a) => isInternalOrigin(a, program, depth + 1));
    if (!PURE_VALUE_METHODS.has(prop) || !isInternalOrigin(callee.object, program, depth + 1)) return false;
    return (expr.arguments || []).every((a) => FN_TYPES.has(a.type) || isInternalOrigin(a, program, depth + 1));
  }
  if (callee.type !== 'Identifier') return false;
  if (FS_LISTING_CALLS.has(callee.name)) return true;
  const fn = findFunction(program, callee.name);
  if (!fn || !(expr.arguments || []).every((a) => isInternalOrigin(a, program, depth + 1))) return false;
  const ev = bodyEvidence(fn);
  return ev.listsFs && !ev.request;
}

function identifierIsInternal(node, program, depth) {
  const decl = resolveDeclaration(node, program);
  if (!decl) return BUILD_CONSTANTS.has(node.name);
  if (decl.isParam) return iterationParamIsInternal(decl.scope, program, depth);
  return decl.inits.length > 0 && decl.inits.every((init) => isInternalOrigin(init, program, depth + 1));
}

function isInternalOrigin(expr, program, depth = 0) {
  if (!expr || depth > MAX_DEPTH) return false;
  switch (expr.type) {
    case 'Literal': return true;
    case 'TemplateLiteral': return (expr.expressions || []).every((e) => isInternalOrigin(e, program, depth + 1));
    case 'BinaryExpression': return isInternalOrigin(expr.left, program, depth + 1) && isInternalOrigin(expr.right, program, depth + 1);
    case 'LogicalExpression': return isInternalOrigin(expr.left, program, depth + 1) && isInternalOrigin(expr.right, program, depth + 1);
    case 'ConditionalExpression':
      return isInternalOrigin(expr.consequent, program, depth + 1) && isInternalOrigin(expr.alternate, program, depth + 1);
    case 'Identifier': return identifierIsInternal(expr, program, depth);
    case 'MetaProperty': return true; // import.meta
    case 'MemberExpression':
      if (REQUEST_SOURCE_RE.test(memberPath(expr) || '')) return false;
      return isInternalOrigin(expr.object, program, depth + 1);
    case 'CallExpression': return callIsInternal(expr, program, depth);
    default: return false;
  }
}

const RESPONSE_WRITERS_RE = /(?:^|\.)(?:send|end|write|html)$/;

/** The values spliced into an HTML string: `+` operands, template holes, response-writer arguments. */
function operandsOf(expr) {
  if (!expr) return [];
  if (expr.type === 'Literal') return [];
  if (expr.type === 'BinaryExpression' && expr.operator === '+') return [...operandsOf(expr.left), ...operandsOf(expr.right)];
  if (expr.type === 'TemplateLiteral') return (expr.expressions || []).flatMap((e) => operandsOf(e));
  if (expr.type === 'CallExpression' && RESPONSE_WRITERS_RE.test(memberPath(expr.callee) || '')) {
    return (expr.arguments || []).flatMap((a) => operandsOf(a));
  }
  return [expr];
}

/** True only when every value spliced into the markup is proven internal; unknown stays false. */
function allOperandsInternal(expr, program) {
  if (!program) return false;
  return operandsOf(expr).every((operand) => isInternalOrigin(operand, program));
}

/** True when `expr` traces, through locals and value methods, to a request source (`req.query.x`, `req.body`...). */
function isRequestOrigin(expr, program, depth = 0) {
  if (!expr || depth > MAX_DEPTH) return false;
  switch (expr.type) {
    case 'MemberExpression':
      return REQUEST_SOURCE_RE.test(memberPath(expr) || '') || isRequestOrigin(expr.object, program, depth + 1);
    case 'Identifier': {
      const decl = resolveDeclaration(expr, program);
      return Boolean(decl) && decl.inits.some((init) => isRequestOrigin(init, program, depth + 1));
    }
    case 'TemplateLiteral': return (expr.expressions || []).some((e) => isRequestOrigin(e, program, depth + 1));
    case 'BinaryExpression': case 'LogicalExpression': return isRequestOrigin(expr.left, program, depth + 1) || isRequestOrigin(expr.right, program, depth + 1);
    case 'ConditionalExpression': return isRequestOrigin(expr.consequent, program, depth + 1) || isRequestOrigin(expr.alternate, program, depth + 1);
    case 'CallExpression': {
      const c = expr.callee;
      const prop = c && c.type === 'MemberExpression' && c.property && c.property.name;
      if (prop && PURE_VALUE_METHODS.has(prop) && isRequestOrigin(c.object, program, depth + 1)) return true;
      return (expr.arguments || []).some((a) => isRequestOrigin(a, program, depth + 1));
    }
    default: return false;
  }
}

function anyOperandFromRequest(expr, program) {
  return Boolean(program) && operandsOf(expr).some((operand) => isRequestOrigin(operand, program));
}

module.exports = { isInternalOrigin, allOperandsInternal, anyOperandFromRequest };
