'use strict';

/**
 * Does a source file run text through `vm`? Judged on the AST (the repo's own acorn loader), never on a regex, so
 * the one idiom that cannot run scanned text is told apart from every shape that can.
 *
 * Quiet only when every `.runIn*()` receiver is a `const` identifier bound exactly once, never assigned, from
 * `new vm.Script('<one bare zero-argument call of a plain identifier, e.g. job()>')`, the vm binding is used for nothing but `vm.Script` and
 * `vm.createContext`, and no other vm route (compileFunction, SourceTextModule, SyntheticModule, cachedData,
 * importModuleDynamically) appears. Anything not resolvable, or a file acorn cannot parse that mentions a vm route, is flagged.
 */

const { loadAcorn } = require('../../src/core/js-parser-loader');

const VM_NAMES = new Set(['vm', 'node:vm']);
const OTHER_ROUTES = /\b(?:compileFunction|SourceTextModule|SyntheticModule|importModuleDynamically|cachedData)\b/;
const MENTIONS = /runIn\w*|compileFunction|SourceTextModule|SyntheticModule|importModuleDynamically|cachedData|\bvm\b/;
const ROUTE_NAME = /^(?:runIn\w+|compileFunction|SourceTextModule|SyntheticModule)$/;

function parse(source) {
  const acorn = loadAcorn();
  if (!acorn) return null;
  for (const sourceType of ['module', 'script']) {
    try { return acorn.parse(source, { ecmaVersion: 'latest', sourceType, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true }); } catch { /* error-ok: try the other source type */ }
  }
  return null;
}

/** Every node with its parent, iteratively (a deep file cannot overflow the stack). */
function nodesOf(root) {
  const out = [];
  const stack = [[root, null]];
  while (stack.length) {
    const [node, parent] = stack.pop();
    out.push({ node, parent });
    for (const key of Object.keys(node)) {
      const v = node[key];
      for (const c of Array.isArray(v) ? v : [v]) if (c && typeof c.type === 'string') stack.push([c, node]);
    }
  }
  return out;
}

function patternNames(p, into) {
  if (!p) return;
  if (p.type === 'Identifier') into.push(p.name);
  else if (p.type === 'ObjectPattern') for (const q of p.properties) patternNames(q.type === 'RestElement' ? q.argument : q.value, into);
  else if (p.type === 'ArrayPattern') for (const q of p.elements) patternNames(q, into);
  else if (p.type === 'AssignmentPattern') patternNames(p.left, into);
  else if (p.type === 'RestElement') patternNames(p.argument, into);
}

/** Every name bound anywhere in the file, with how often. */
function bindingCounts(all) {
  const names = [];
  for (const { node: n } of all) {
    if (n.type === 'VariableDeclarator') patternNames(n.id, names);
    else if (/^Function/.test(n.type) || n.type === 'ArrowFunctionExpression') { patternNames(n.id, names); for (const p of n.params) patternNames(p, names); }
    else if (n.type === 'ClassDeclaration' || n.type === 'ClassExpression') patternNames(n.id, names);
    else if (n.type === 'CatchClause') patternNames(n.param, names);
    else if (n.type === 'ImportSpecifier' || n.type === 'ImportDefaultSpecifier' || n.type === 'ImportNamespaceSpecifier') names.push(n.local.name);
  }
  const counts = new Map();
  for (const x of names) counts.set(x, (counts.get(x) || 0) + 1);
  return counts;
}

const VM_LOADERS = new Set(['require', 'getBuiltinModule']);
const isStringLiteral = (n) => Boolean(n && n.type === 'Literal' && typeof n.value === 'string');
const isVmString = (n) => Boolean(n && (
  (isStringLiteral(n) && VM_NAMES.has(n.value))
  || (n.type === 'TemplateLiteral' && n.expressions.length === 0 && n.quasis.length === 1 && VM_NAMES.has(n.quasis[0].value.cooked))
));
const isRequireVm = (n) => Boolean(n && n.type === 'CallExpression' && n.arguments.length === 1 && isVmString(n.arguments[0]) && (
  (n.callee.type === 'Identifier' && n.callee.name === 'require')
  || (n.callee.type === 'MemberExpression' && (
    n.callee.computed
      ? (isStringLiteral(n.callee.property) && VM_LOADERS.has(n.callee.property.value))
      : (n.callee.property.type === 'Identifier' && VM_LOADERS.has(n.callee.property.name))
  ))
));

// The one trusted script text: a bare zero-argument call of one plain identifier (the shipped idiom is `job()`).
// An allow-list, never a deny-list of bad text; the names below are evaluators or loaders, refused even then.
const BARE_CALL = /^[ \t]*([A-Za-z_$][\w$]*)[ \t]*\([ \t]*\)[ \t]*;?[ \t]*$/;
const EVALUATORS = new Set(['eval', 'Function', 'AsyncFunction', 'GeneratorFunction', 'AsyncGeneratorFunction', 'require', 'import', 'process',
  'constructor', 'globalThis', 'global', 'self', 'window', 'Reflect', 'Object', 'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'WebAssembly', '__proto__', 'prototype']);
function isTrustedScriptText(n) {
  if (!isStringLiteral(n)) return false;
  const m = BARE_CALL.exec(n.value);
  return Boolean(m) && !EVALUATORS.has(m[1]);
}

/** The names bound to the vm module; `null` when the module is reached any way this judge cannot follow. */
function vmBindings(all) {
  const names = new Set();
  for (const { node: n, parent } of all) {
    if (isRequireVm(n)) {
      if (parent && parent.type === 'VariableDeclarator' && parent.init === n && parent.id.type === 'Identifier') names.add(parent.id.name);
      else if (!(parent && parent.type === 'MemberExpression' && parent.object === n && !parent.computed && ['Script', 'createContext'].includes(parent.property.name))) return null;
    } else if (n.type === 'ImportExpression') return null;
    else if (n.type === 'ImportDeclaration' && VM_NAMES.has(n.source.value)) {
      if (n.specifiers.some((s) => s.type === 'ImportSpecifier')) return null;
      for (const s of n.specifiers) names.add(s.local.name);
    }
  }
  return names;
}

const isAssigned = (all, name) => all.some(({ node: n }) => {
  if (n.type === 'AssignmentExpression' || n.type === 'ForInStatement' || n.type === 'ForOfStatement') { const t = []; patternNames(n.left, t); return t.includes(name); }
  return n.type === 'UpdateExpression' && n.argument.type === 'Identifier' && n.argument.name === name;
});

/** Is `name` a const bound once from `new vm.Script('<bare identifier call>')`? */
function isFixedScript(all, counts, vms, name) {
  if (counts.get(name) !== 1 || isAssigned(all, name)) return false;
  const decl = all.find(({ node: n, parent }) => n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.id.name === name && parent && parent.kind === 'const');
  const init = decl && decl.node.init;
  return Boolean(init && init.type === 'NewExpression' && init.arguments.length === 1 && isTrustedScriptText(init.arguments[0])
    && init.callee.type === 'MemberExpression' && !init.callee.computed && init.callee.object.type === 'Identifier'
    && vms.has(init.callee.object.name) && init.callee.property.name === 'Script');
}

/** True when `source` can run text through vm, or when that cannot be ruled out. */
function vmRunsCode(source) {
  if (!MENTIONS.test(source)) return false;
  try { JSON.parse(source); return false; } catch { /* error-ok: not JSON, so it is judged as code */ }
  const program = parse(source);
  if (!program) return true;
  const all = nodesOf(program);
  const vms = vmBindings(all);
  if (!vms) return true;
  const counts = bindingCounts(all);
  const isVmRef = (o) => Boolean((o && o.type === 'Identifier' && vms.has(o.name)) || isRequireVm(o));
  const isVmScriptMember = (m) => Boolean(m && m.type === 'MemberExpression' && !m.computed && isVmRef(m.object) && m.property.name === 'Script');
  const fixedScripts = new Set();
  for (const { node: n } of all) {
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && isFixedScript(all, counts, vms, n.id.name)) fixedScripts.add(n.id.name);
  }
  for (const { node: n, parent } of all) {
    if (n.type === 'Identifier' && OTHER_ROUTES.test(n.name)) return true;
    if (n.type === 'MemberExpression' && n.computed && ((isStringLiteral(n.property) && ROUTE_NAME.test(n.property.value)) || (n.property.type === 'TemplateLiteral' && n.property.quasis.some((q) => ROUTE_NAME.test(q.value.cooked || ''))))) return true;
    if (n.type === 'Identifier' && vms.has(n.name) && parent) {
      const declared = parent.type === 'VariableDeclarator' && parent.id === n;
      const used = parent.type === 'MemberExpression' && parent.object === n && !parent.computed && ['Script', 'createContext'].includes(parent.property.name);
      if (!declared && !used && !(parent.type === 'ImportDefaultSpecifier' || parent.type === 'ImportNamespaceSpecifier')) return true;
    }
    if (n.type === 'Identifier' && fixedScripts.has(n.name) && parent) {
      const isPropKey = (parent.type === 'MemberExpression' && parent.property === n && !parent.computed)
        || (parent.type === 'Property' && parent.key === n && !parent.computed && !parent.shorthand);
      const declared = parent.type === 'VariableDeclarator' && parent.id === n;
      const runMember = parent.type === 'MemberExpression' && parent.object === n && !parent.computed
        && parent.property.type === 'Identifier' && /^runIn/.test(parent.property.name);
      if (!isPropKey && !declared && !runMember) return true;
    }
    if (n.type === 'MemberExpression' && n.computed && isVmRef(n.object)) return true;
    if (isVmScriptMember(n) && !(parent && parent.type === 'NewExpression' && parent.callee === n)) return true;
    if (n.type === 'NewExpression' && isVmScriptMember(n.callee)) {
      const discarded = parent && parent.type === 'ExpressionStatement' && parent.expression === n;
      const fixedBinding = parent && parent.type === 'VariableDeclarator' && parent.init === n && parent.id.type === 'Identifier' && fixedScripts.has(parent.id.name);
      if (!discarded && !fixedBinding) return true;
    }
    if (n.type === 'MemberExpression' && !n.computed && /^runIn/.test(n.property.name)) {
      if (n.object.type !== 'Identifier' || !fixedScripts.has(n.object.name)) return true;
      // Only a direct call keeps its receiver: `.call(other)`, `.apply`, `.bind`, `Reflect.apply(s.runInContext, ...)` and a bare reference rebind `this`.
      if (!(parent && parent.type === 'CallExpression' && parent.callee === n)) return true;
    }
    if (n.type === 'ObjectPattern' && n.properties.some((p) => p.type === 'Property' && (p.computed || /^runIn/.test(p.key.name || String(p.key.value))))) return true;
    if (n.type === 'MemberExpression' && n.computed && n.object.type === 'Identifier' && fixedScripts.has(n.object.name)) return true;
  }
  return false;
}

module.exports = { vmRunsCode };
