'use strict';

/** What a JS call means to the origin prover: listings, path helpers, value-preserving methods. */

const { memberPath } = require('./cfg-taint-domain');

const BUILD_CONSTANTS = new Set(['__dirname', '__filename', 'undefined']);
const LISTING_CALLS = new Set(['readdirSync', 'readdir', 'scandirSync', 'globSync', 'glob']);
const LISTING_MODULE_RE = /^(?:node:)?fs(?:\/promises)?$|^(?:fs-extra|graceful-fs|glob|fast-glob|globby|tinyglobby)$/;
const PATH_CALLS = new Set(['path.dirname', 'path.basename', 'path.join', 'path.resolve', 'path.normalize', 'path.relative', 'path.extname', 'url.fileURLToPath', 'process.cwd']);
const ITERATION_METHODS = new Set(['map', 'forEach', 'filter', 'flatMap', 'find', 'some', 'every', 'reduce']);
const PURE_VALUE_METHODS = new Set([
  'map', 'filter', 'flatMap', 'slice', 'sort', 'reverse', 'concat', 'join', 'toString', 'trim',
  'toLowerCase', 'toUpperCase', 'replace', 'replaceAll', 'split', 'at', 'find', 'flat',
]);
/** Methods whose result is built from what the callback returns. */
const RESULT_METHODS = new Set(['map', 'flatMap', 'replace', 'replaceAll']);
const READ_METHODS = new Set([
  'includes', 'indexOf', 'lastIndexOf', 'startsWith', 'endsWith', 'has', 'keys', 'values', 'entries', 'charAt', 'charCodeAt',
  'substring', 'substr', 'match', 'matchAll', 'test', 'padStart', 'padEnd', 'pop', 'shift', 'isDirectory', 'isFile', 'localeCompare',
]);

function methodName(callee) {
  return callee && callee.type === 'MemberExpression' && !callee.computed && callee.property ? callee.property.name : null;
}

function rootIdentifier(node) {
  let cur = node;
  while (cur && cur.type === 'MemberExpression') cur = cur.object;
  return cur && cur.type === 'Identifier' ? cur : null;
}

function requiredModule(expr) {
  let e = expr;
  while (e && e.type === 'MemberExpression') e = e.object;
  if (!e || e.type !== 'CallExpression' || memberPath(e.callee) !== 'require') return null;
  const arg = e.arguments && e.arguments[0];
  return arg && arg.type === 'Literal' ? String(arg.value) : null;
}

/** The module a binding holds (import, require, destructured require), when that is its only value. */
function moduleOf(b) {
  if (!b) return null;
  if (b.kind === 'import') return b.from;
  const w = b.writes.length === 1 && b.writes[0];
  return w && w.expr && !w.each ? requiredModule(w.expr) : null;
}

/** `path.join`: the root is that module, or a name nothing in this file declares or writes. */
function moduleRootIs(callee, index, names) {
  const root = rootIdentifier(callee);
  const b = root && index.refOf.get(root);
  if (!b) return false;
  if (b.kind === 'global') return b.writes.length === 0 && names.includes(b.name);
  const mod = moduleOf(b);
  return Boolean(mod) && names.includes(mod.replace(/^node:/, ''));
}

/** A directory listing from the filesystem module, never a same-named method of something else. */
function isListingCall(call, index) {
  const { callee } = call;
  if (!callee) return false;
  if (callee.type === 'Identifier') {
    const b = index.refOf.get(callee);
    const imported = b && (b.kind === 'import' ? b.imported || b.name : (b.writes[0] && (b.writes[0].path || []).slice(-1)[0]) || b.name);
    return LISTING_MODULE_RE.test(moduleOf(b) || '') && LISTING_CALLS.has(imported);
  }
  if (!LISTING_CALLS.has(methodName(callee))) return false;
  const root = rootIdentifier(callee);
  const b = root && index.refOf.get(root);
  if (!b) return requiredModule(callee) !== null && LISTING_MODULE_RE.test(requiredModule(callee));
  if (b.kind === 'global') return b.writes.length === 0 && b.name === 'fs';
  return LISTING_MODULE_RE.test(moduleOf(b) || '');
}

/** The local functions an identifier can be, when ALL its values are known local functions. */
function calleesOf(ident, index) {
  const b = index.refOf.get(ident);
  if (!b || b.kind === 'global' || b.writes.length === 0) return null;
  const fns = b.writes.map((w) => (w.expr && !w.each && !(w.path && w.path.length) && index.fns.has(w.expr) ? w.expr : null));
  return fns.every(Boolean) ? fns : null;
}

module.exports = {
  BUILD_CONSTANTS, PATH_CALLS, ITERATION_METHODS, PURE_VALUE_METHODS, RESULT_METHODS, READ_METHODS,
  isListingCall, moduleRootIs, methodName, rootIdentifier, calleesOf,
};
