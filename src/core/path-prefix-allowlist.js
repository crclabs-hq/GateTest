'use strict';

/**
 * AST-backed analyzer for path-prefix allow-list bypasses (GT-F.144).
 * Flags `.startsWith(...)` checks on path/specifier inputs lacking prior
 * normalization/validation or missing a trailing path separator.
 */

const path = require('path');

const RULE_ID = 'security:path-prefix-allowlist';
const TS_EXTS = new Set(['.ts', '.mts', '.cts']);
const JSX_EXTS = new Set(['.tsx', '.jsx']);
const NORM_METHODS = new Set([
  'path.resolve', 'path.normalize', 'path.relative', 'path.posix.resolve', 'path.posix.normalize',
  'path.posix.relative', 'path.win32.resolve', 'path.win32.normalize', 'path.win32.relative',
  'fs.realpathSync', 'fs.realpathSync.native', 'fs.promises.realpath', 'realpathSync', 'realpath',
]);
const ABS_METHODS = new Set(['path.isAbsolute', 'path.posix.isAbsolute', 'path.win32.isAbsolute', 'isAbsolute']);
const ITER_METHODS = new Set(['some', 'every', 'filter', 'find']);
const CHAIN_METHODS = new Set(['split', 'join', 'replace', 'replaceAll', 'toLowerCase', 'toUpperCase', 'trim']);
const EXCLUDED_PREFIXES = new Set([
  '', '/', '\\', '//', '/*', '.', '..', '../', '..\\', './', '@', '#', '-', '--', '...', '{', '[', '(', '"', "'",
  '^', '?#', '?<!', 'Bearer ', 'Basic ', 'http://', 'https://', 'ws://', 'wss://', 'file:', 'file://', 'data:', 'pkg:', 'node:',
]);

let _acorn;
let _stripTs;
function loadAcorn() {
  if (_acorn === undefined) { try { _acorn = require('acorn'); } catch { _acorn = null; } }
  return _acorn;
}
function loadStripTs() {
  if (_stripTs === undefined) {
    try { const m = require('module'); _stripTs = typeof m.stripTypeScriptTypes === 'function' ? m.stripTypeScriptTypes : null; }
    catch { _stripTs = null; }
  }
  return _stripTs;
}
function tryAcorn(code, ext, acorn) {
  const opts = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true };
  try { return { ok: true, ast: acorn.parse(code, { ...opts, sourceType: ext === '.cjs' ? 'script' : 'module' }) }; }
  catch (firstErr) {
    try { return { ok: true, ast: acorn.parse(code, { ...opts, sourceType: 'script' }) }; }
    catch { return { ok: false, reason: 'parse_error', error: firstErr.message }; }
  }
}

function parseSourceAst(source, options) {
  if (typeof source !== 'string') return { ok: false, reason: 'invalid_source', error: 'source must be a string' };
  const acorn = options.acorn || loadAcorn();
  if (!acorn) return { ok: false, reason: 'parser_unavailable', error: 'acorn not available' };
  const ext = path.extname(String(options.filePath || options.filename || '')).toLowerCase();
  if (JSX_EXTS.has(ext)) return { ok: false, reason: 'parser_unavailable', error: `JSX/TSX parser unavailable for ${ext}` };
  const stripTs = options.stripTypeScriptTypes || loadStripTs();
  if (TS_EXTS.has(ext)) {
    if (!stripTs) return { ok: false, reason: 'parser_unavailable', error: 'stripTypeScriptTypes unavailable' };
    try { return tryAcorn(stripTs(source, { mode: 'strip' }), ext, acorn); }
    catch (err) { return { ok: false, reason: 'parse_error', error: err.message }; }
  }
  const res = tryAcorn(source, ext, acorn);
  if (res.ok || ext || !stripTs) return res;
  try { return tryAcorn(stripTs(source, { mode: 'strip' }), '.ts', acorn); }
  catch { return res; }
}

const createScope = (parent) => ({
  parent, normalized: new Set(), sepTerminated: new Set(), dotDotGuarded: new Set(),
  absGuarded: new Set(), allowlistIter: new Set(), allowlistArrays: new Set(), sepArrays: new Set(), splitAliases: new Map(),
});
function hasInScope(scope, bag, name) {
  for (let s = scope; s; s = s.parent) if (s[bag].has(name)) return true;
  return false;
}
function lookupSplitAlias(scope, name) {
  for (let s = scope; s; s = s.parent) if (s.splitAliases.has(name)) return s.splitAliases.get(name);
  return null;
}
function memberPath(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    const obj = memberPath(node.object);
    return obj ? `${obj}.${node.property.name}` : null;
  }
  return null;
}
const isSepExpr = (node) => Boolean(node && (
  (node.type === 'Literal' && (node.value === '/' || node.value === '\\'))
  || ['path.sep', 'path.posix.sep', 'path.win32.sep', 'sep'].includes(memberPath(node))
));

function isSepTerminatedExpr(node, scope) {
  if (!node) return false;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value.endsWith('/') || node.value.endsWith('\\');
  if (node.type === 'Identifier') return hasInScope(scope, 'sepTerminated', node.name);
  if (node.type === 'BinaryExpression' && node.operator === '+') return isSepExpr(node.right);
  if (node.type === 'TemplateLiteral') {
    const cooked = (node.quasis[node.quasis.length - 1] && node.quasis[node.quasis.length - 1].value.cooked) || '';
    return cooked.endsWith('/') || cooked.endsWith('\\') || (cooked === '' && node.expressions.length > 0 && isSepExpr(node.expressions[node.expressions.length - 1]));
  }
  if (node.type === 'ConditionalExpression') {
    const endsSep = node.test && node.test.type === 'CallExpression' && node.test.callee.type === 'MemberExpression'
      && node.test.callee.property.name === 'endsWith' && isSepExpr(node.test.arguments[0]);
    if (endsSep && (isSepTerminatedExpr(node.consequent, scope) || isSepTerminatedExpr(node.alternate, scope))) return true;
    return isSepTerminatedExpr(node.consequent, scope) && isSepTerminatedExpr(node.alternate, scope);
  }
  return false;
}

function isNormalizationExpr(node, scope) {
  const inner = node && node.type === 'AwaitExpression' ? node.argument : node;
  if (!inner) return false;
  if (inner.type === 'NewExpression' && memberPath(inner.callee) === 'URL') return true;
  if (inner.type === 'Identifier') return hasInScope(scope, 'normalized', inner.name);
  if (inner.type === 'MemberExpression' && inner.object.type === 'Identifier') return hasInScope(scope, 'normalized', inner.object.name);
  if (inner.type !== 'CallExpression') return false;
  const mp = memberPath(inner.callee);
  if ((mp && NORM_METHODS.has(mp)) || (mp === 'path.dirname' && isNormalizationExpr(inner.arguments[0], scope))) return true;
  if (inner.callee.type === 'MemberExpression' && !inner.callee.computed
    && CHAIN_METHODS.has(inner.callee.property.name) && isNormalizationExpr(inner.callee.object, scope)) return true;
  return /^(?:normalize|canonicalize|resolveSafe|parseSpecifier|parseImport|parsePath|cleanPath|sanitizePath)/i.test(mp ? mp.split('.').pop() : '');
}

const isPathLikeName = (n) => /^(?:path|pathname|file|filename|spec|specifier|resolved|real|target|dest|dir|subdir|importee|candidate|uri|mod|moduleid|pkg|pkgname|rel|relpath|abspath|fullpath|filepath|reqpath|urlpath|srcpath|outpath|destpath|targetpath|inputpath|userpath|importspec|importpath|modspec|modulespec|resolvedpath|realpath|realfile|realparent|realtarget)$/i.test(n) || /(?:Path|File|Spec|Specifier|Dir|Target|Resolved)$/.test(n);
const isDirLikeName = (n) => /^(?:base|root|dir|prefix|basedir|rootdir|basepath|rootpath|alloweddir|allowedroot|allowedbase|allowedpath|allowedprefix|safedir|saferoot|uploaddir|workdir|outdir|appdir|dirpath|rootprefix|pathprefix|dirprefix|realroot|realoutdir)$/i.test(n) || /(?:Dir|Root|Base|Prefix)$/.test(n);
const isAllowlistName = (n) => /(?:allow|permit|whitelist|safe_?prefix|valid_?prefix|trusted_?prefix)/i.test(n);
const idOrProp = (n) => (n && n.type === 'Identifier' ? n.name : (n && n.type === 'MemberExpression' && !n.computed && n.property.type === 'Identifier' ? n.property.name : null));

function classifyLiteralPrefix(val) {
  if (typeof val !== 'string' || EXCLUDED_PREFIXES.has(val)) return 'excluded';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(val) || /^[a-z][a-z0-9+.-]*:$/i.test(val)) return 'excluded';
  if (/^(?:@[\w.-]+\/|\/[A-Za-z0-9_.-]+\/|\.[\\/][A-Za-z0-9_.-]+\/|[A-Za-z]:[\\/])/.test(val)) {
    return val.endsWith('/') || val.endsWith('\\') ? 'strong-sep' : 'path-nosep';
  }
  if (/^(?:[./\\]|[\w.-]+\/)/.test(val) && /[A-Za-z0-9]/.test(val)) {
    if (val.endsWith('/') || val.endsWith('\\')) return 'path-sep';
    if (val.startsWith('/') || val.startsWith('./')) return 'path-nosep';
  }
  return 'other';
}

function arrayPrefixStats(arrNode) {
  if (!arrNode || arrNode.type !== 'ArrayExpression' || arrNode.elements.length === 0) return { hasPathPrefix: false, allSep: false };
  let hasPathPrefix = false;
  let allSep = true;
  for (const el of arrNode.elements) {
    const cls = el && el.type === 'Literal' ? classifyLiteralPrefix(el.value) : 'other';
    if (cls === 'path-sep' || cls === 'strong-sep') hasPathPrefix = true;
    else if (cls === 'path-nosep') { hasPathPrefix = true; allSep = false; }
    else allSep = false;
  }
  return { hasPathPrefix, allSep: hasPathPrefix && allSep };
}
function recordCallGuards(node, scope) {
  const mp = memberPath(node.callee);
  if (mp && ABS_METHODS.has(mp) && node.arguments[0] && node.arguments[0].type === 'Identifier') scope.absGuarded.add(node.arguments[0].name);
  if (node.callee.type !== 'MemberExpression' || node.callee.computed) return;
  const method = node.callee.property.name;
  const arg0 = node.arguments[0];
  const recv = node.callee.object;
  if (method === 'test' && recv.type === 'Literal' && recv.regex && arg0 && arg0.type === 'Identifier') {
    const pat = recv.regex.pattern || '';
    if (pat.includes('\\.\\.')) scope.dotDotGuarded.add(arg0.name);
    if (pat.includes('^/') || pat.includes('\\\\') || pat.includes(':\\/\\/') || pat.includes('\\0')) scope.absGuarded.add(arg0.name);
  }
  let target = recv.type === 'Identifier' ? recv.name : (recv.type === 'CallExpression' && recv.callee.type === 'MemberExpression' && recv.callee.property.name === 'split' && recv.callee.object.type === 'Identifier' ? recv.callee.object.name : null);
  target = target ? (lookupSplitAlias(scope, target) || target) : null;
  if (!target || !arg0 || arg0.type !== 'Literal' || typeof arg0.value !== 'string') return;
  if ((method === 'includes' || method === 'indexOf' || method === 'startsWith') && ['..', '../', '..\\'].includes(arg0.value)) scope.dotDotGuarded.add(target);
  if ((method === 'includes' || method === 'startsWith') && ['/', '\\', '\0', 'file:', 'file://', '://'].includes(arg0.value)) scope.absGuarded.add(target);
}
function recordBinding(idNode, initNode, scope) {
  if (!idNode || idNode.type !== 'Identifier' || !initNode) return;
  const name = idNode.name;
  if (isNormalizationExpr(initNode, scope)) scope.normalized.add(name);
  if (isSepTerminatedExpr(initNode, scope)) scope.sepTerminated.add(name);
  if (initNode.type === 'CallExpression' && initNode.callee.type === 'MemberExpression' && initNode.callee.property.name === 'split' && initNode.callee.object.type === 'Identifier') scope.splitAliases.set(name, initNode.callee.object.name);
  if (initNode.type === 'ArrayExpression') {
    const stats = arrayPrefixStats(initNode);
    if (stats.hasPathPrefix) scope.allowlistArrays.add(name);
    if (stats.allSep) scope.sepArrays.add(name);
  }
}

function checkStartsWith(node, parent, scope, findings) {
  if (node.arguments.length !== 1) return;
  const recv = node.callee.object;
  const arg = node.arguments[0];
  const recvName = idOrProp(recv);
  if (!recvName) return;
  if (parent && parent.type === 'ConditionalExpression' && parent.test === node && parent.consequent.type === 'Identifier' && parent.consequent.name === recvName) return;
  if (arg.type === 'BinaryExpression' && arg.left.type === 'Literal' && arg.left.value === '..') return;
  const litCls = arg.type === 'Literal' ? classifyLiteralPrefix(arg.value) : null;
  if (litCls === 'excluded') return;
  const isIterArg = arg.type === 'Identifier' && hasInScope(scope, 'allowlistIter', arg.name);
  const argName = idOrProp(arg);
  const isDirArg = Boolean((argName && isDirLikeName(argName)) || isSepTerminatedExpr(arg, scope));
  const candidate = litCls === 'strong-sep' || (isPathLikeName(recvName) && (litCls === 'path-sep' || litCls === 'path-nosep' || isIterArg || isDirArg));
  if (!candidate) return;
  const normalized = isNormalizationExpr(recv, scope);
  const guarded = hasInScope(scope, 'dotDotGuarded', recvName) && hasInScope(scope, 'absGuarded', recvName);
  const sepSafe = isSepTerminatedExpr(arg, scope) || litCls === 'path-sep' || litCls === 'strong-sep' || isIterArg;
  if ((normalized || guarded) && sepSafe) return;
  if (/^real(?:[A-Z]|$)/.test(recvName) && isSepTerminatedExpr(arg, scope) && parent && (parent.type === 'LogicalExpression' || parent.type === 'UnaryExpression')) return;
  const kind = normalized ? 'sibling-prefix-bypass' : 'unnormalized-path-prefix';
  const loc = (node.loc && node.loc.start) || { line: 1, column: 0 };
  const message = normalized
    ? `Path prefix check \`${recvName}.startsWith(...)\` lacks a trailing path separator; sibling paths (e.g. base-secret) bypass containment.`
    : `Unnormalized path/specifier \`${recvName}.startsWith(...)\` allows \`..\` traversal segments or absolute specifiers through.`;
  findings.push({ ruleId: RULE_ID, severity: 'warning', advisory: true, kind, line: loc.line, column: loc.column, message, receiver: recvName });
}

function bindIterVar(collectionNode, varName, parentScope) {
  const child = createScope(parentScope);
  if (!varName) return child;
  const objName = memberPath(collectionNode);
  const arrStats = arrayPrefixStats(collectionNode);
  if (arrStats.hasPathPrefix || (objName && (isAllowlistName(objName) || hasInScope(parentScope, 'allowlistArrays', objName)))) child.allowlistIter.add(varName);
  if (arrStats.allSep || (objName && hasInScope(parentScope, 'sepArrays', objName))) child.sepTerminated.add(varName);
  return child;
}
function collectAndGuards(node, scope) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'LogicalExpression' && node.operator === '&&') { collectAndGuards(node.left, scope); collectAndGuards(node.right, scope); }
  else if (node.type === 'UnaryExpression') collectAndGuards(node.argument, scope);
  else if (node.type === 'CallExpression') recordCallGuards(node, scope);
}
function walk(node, parent, scope, findings) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) walk(item, parent, scope, findings); return; }
  if (node.type === 'VariableDeclarator') recordBinding(node.id, node.init, scope);
  if (node.type === 'AssignmentExpression') recordBinding(node.left, node.right, scope);
  if (node.type === 'LogicalExpression' && node.operator === '&&') collectAndGuards(node, scope);
  if (node.type === 'ForOfStatement') {
    const id = node.left.type === 'VariableDeclaration' && node.left.declarations[0] && node.left.declarations[0].id.type === 'Identifier' ? node.left.declarations[0].id.name : idOrProp(node.left);
    walk(node.right, node, scope, findings);
    walk(node.body, node, bindIterVar(node.right, id, scope), findings);
    return;
  }
  if (node.type === 'CallExpression') {
    recordCallGuards(node, scope);
    if (node.callee.type === 'MemberExpression' && !node.callee.computed && node.callee.property.name === 'startsWith') checkStartsWith(node, parent, scope, findings);
    if (node.callee.type === 'MemberExpression' && !node.callee.computed && ITER_METHODS.has(node.callee.property.name)
      && node.arguments[0] && (node.arguments[0].type === 'ArrowFunctionExpression' || node.arguments[0].type === 'FunctionExpression')) {
      walk(node.callee, node, scope, findings);
      const p0 = node.arguments[0].params[0];
      walk(node.arguments[0].body, node.arguments[0], bindIterVar(node.callee.object, p0 && p0.type === 'Identifier' ? p0.name : null, scope), findings);
      for (let i = 1; i < node.arguments.length; i += 1) walk(node.arguments[i], node, scope, findings);
      return;
    }
  }
  const nextScope = ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'BlockStatement'].includes(node.type) ? createScope(scope) : scope;
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
    const child = node[key];
    if (child && typeof child === 'object') walk(child, node, nextScope, findings);
  }
}
function analyzePathPrefixAllowlist(source, options = {}) {
  const filePath = String(options.filePath || options.filename || '');
  const parsed = parseSourceAst(source, options);
  if (!parsed.ok) return { status: 'not_checked', checked: false, unparsed: true, reason: parsed.reason, error: parsed.error || null, filePath, findings: [] };
  const findings = [];
  walk(parsed.ast, null, createScope(null), findings);
  return { status: findings.length > 0 ? 'warning' : 'passed', checked: true, unparsed: false, filePath, findings };
}
module.exports = { RULE_ID, analyzePathPrefixAllowlist };
