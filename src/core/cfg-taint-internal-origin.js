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

function declarationsOf(program, name) {
  const inits = [];
  walk(program, (n) => {
    if (n.type === 'VariableDeclarator' && n.id && n.id.type === 'Identifier' && n.id.name === name) inits.push(n.init);
    return true;
  });
  return inits;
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

/** The callback parameter `name` of `recv.map(function (name) {...})` is internal when `recv` is. */
function iterationParamIsInternal(program, name, depth) {
  let result = false;
  walk(program, (n) => {
    if (result) return false;
    if (n.type !== 'CallExpression' || !n.callee || n.callee.type !== 'MemberExpression') return true;
    if (!ITERATION_METHODS.has(n.callee.property && n.callee.property.name)) return true;
    const cb = (n.arguments || []).find((a) => FN_TYPES.has(a.type)
      && (a.params || []).some((p) => p.type === 'Identifier' && p.name === name));
    if (cb && isInternalOrigin(n.callee.object, program, depth + 1)) result = true;
    return !result;
  });
  return result;
}

function callIsInternal(expr, program, depth) {
  const callee = expr.callee;
  if (callee.type === 'MemberExpression') {
    const prop = callee.property && callee.property.name;
    if (FS_LISTING_CALLS.has(prop)) return true;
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

function identifierIsInternal(name, program, depth) {
  if (BUILD_CONSTANTS.has(name)) return true;
  const inits = declarationsOf(program, name);
  if (inits.length > 0) return inits.every((init) => init && isInternalOrigin(init, program, depth + 1));
  return iterationParamIsInternal(program, name, depth);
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
    case 'Identifier': return identifierIsInternal(expr.name, program, depth);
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

module.exports = { isInternalOrigin, allOperandsInternal };
