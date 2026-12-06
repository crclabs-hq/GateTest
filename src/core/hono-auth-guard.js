'use strict';

/**
 * AST-backed router middleware and Hono sub-app mount auth analysis (#28925, #28852, #28743).
 *
 * Recognises Hono `app.route(prefix, sub)` as protected when:
 *   (a) an earlier unconditional `app.use("*" | "<prefix>/*", mw)` on the same app instance
 *       resolves (locally or across imports) to real auth enforcement; or
 *   (b) the mounted sub-app registers an unconditional `.use("*", auth)` before its routes,
 *       with the resolved guard (including parameter defaults) verified non-noop.
 */

const { parseEstreeWithRanges, isFunctionNode } = require('./ast-auth-exports');

const ROUTE_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'route']);
const CONDITIONAL_TYPES = new Set(['IfStatement', 'SwitchStatement', 'ConditionalExpression', 'LogicalExpression', 'CatchClause']);
const SKIP_KEYS = new Set(['loc', 'range', 'start', 'end', 'parent']);

const nodeRange = (n) => (n && Array.isArray(n.range) && n.range.length === 2
  ? n.range : (n && typeof n.start === 'number' && typeof n.end === 'number' ? [n.start, n.end] : null));
const sliceNode = (src, n) => { const r = nodeRange(n); return r ? src.slice(r[0], r[1]) : ''; };
const normalizePrefix = (raw) => { const c = String(raw || '').trim().replace(/\/?\*.*$/, '').replace(/\/+$/, ''); return c && c !== '/' ? c : ''; };

function forEachChild(node, fn) {
  for (const key of Object.keys(node)) {
    if (!SKIP_KEYS.has(key) && node[key] && typeof node[key] === 'object') fn(node[key]);
  }
}

function walkNode(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) walkNode(item, visit); return; }
  if (typeof node.type !== 'string' || visit(node) === false) return;
  forEachChild(node, (child) => walkNode(child, visit));
}

function stringValue(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && (!node.expressions || node.expressions.length === 0)) {
    const q = node.quasis && node.quasis[0];
    return q && q.value ? (typeof q.value.cooked === 'string' ? q.value.cooked : q.value.raw) : '';
  }
  return null;
}

function memberCall(node) {
  const c = node && node.type === 'CallExpression' ? node.callee : null;
  if (!c || c.type !== 'MemberExpression' || c.computed) return null;
  if (!c.object || c.object.type !== 'Identifier' || !c.property || c.property.type !== 'Identifier') return null;
  return { receiver: c.object.name, method: c.property.name };
}

function extractParams(fnNode) {
  const map = new Map();
  for (let i = 0; fnNode && Array.isArray(fnNode.params) && i < fnNode.params.length; i += 1) {
    const p = fnNode.params[i];
    if (p && p.type === 'Identifier') map.set(p.name, { index: i, defaultNode: null });
    else if (p && p.type === 'AssignmentPattern' && p.left && p.left.type === 'Identifier') {
      map.set(p.left.name, { index: i, defaultNode: p.right || null });
    }
  }
  return map;
}

function findNamedFunction(ast, fnName) {
  let found = null;
  walkNode(ast, (n) => {
    if (found) return false;
    if (fnName === 'default' && n.type === 'ExportDefaultDeclaration' && isFunctionNode(n.declaration)) { found = n.declaration; return false; }
    if (n.type === 'FunctionDeclaration' && n.id && n.id.name === fnName) { found = n; return false; }
    if (n.type === 'VariableDeclarator' && n.id && n.id.type === 'Identifier' && n.id.name === fnName && isFunctionNode(n.init)) {
      found = n.init; return false;
    }
    return undefined;
  });
  return found;
}

function findDefaultExportIdent(ast) {
  let found = null;
  walkNode(ast, (n) => {
    if (found || n.type !== 'ExportDefaultDeclaration' || !n.declaration) return found ? false : undefined;
    if (n.declaration.type === 'Identifier') found = n.declaration.name;
    else if (n.declaration.type === 'FunctionDeclaration' && n.declaration.id) found = n.declaration.id.name;
    return false;
  });
  return found;
}

function definitionEnforcesAuth(def, helpers, depth, seen) {
  if (!def || depth > 3) return false;
  const key = `${def.file}#${def.name}`;
  if (seen.has(key)) return false;
  seen.add(key);

  const { kindOf, kindOfFor, hasAuth, withoutInertGuards, stripComments, getAst } = helpers;
  if (typeof kindOf.provesGateFrom === 'function' && kindOf.provesGateFrom(def.file, def.text, def.name)) return true;
  const defKindOf = typeof kindOfFor === 'function' ? kindOfFor(def.file, def.text) : kindOf;
  if (hasAuth(withoutInertGuards(stripComments(def.body || ''), defKindOf))) return true;

  const defAst = getAst(def.file, def.text);
  const fnNode = defAst ? findNamedFunction(defAst, def.name) : null;
  if (fnNode && typeof kindOf.definitionIn === 'function') {
    const names = [];
    walkNode(fnNode.body, (n) => {
      if (n.type === 'CallExpression' && n.callee && n.callee.type === 'Identifier') names.push(n.callee.name);
    });
    for (const calleeName of names) {
      if (calleeName === def.name) continue;
      const subDef = kindOf.definitionIn(def.file, def.text, calleeName);
      if (subDef && definitionEnforcesAuth(subDef, helpers, depth + 1, seen)) return true;
    }
  }
  return false;
}

function unwrapTarget(expr) {
  if (!expr) return { kind: 'other', name: null };
  if (expr.type === 'TSAsExpression' || expr.type === 'TSTypeAssertion') return unwrapTarget(expr.expression);
  if (isFunctionNode(expr)) return { kind: 'inline', name: null };
  if (expr.type === 'Identifier') return { kind: 'ident', name: expr.name };
  if (expr.type === 'CallExpression' && expr.callee && expr.callee.type === 'Identifier') return { kind: 'call', name: expr.callee.name };
  return { kind: 'other', name: null };
}

function isRealAuthMiddlewareExpr(expr, ctx, helpers, callerBinding = null) {
  if (!expr) return false;
  const { kindOf, kindOfFor, hasAuth, withoutInertGuards, stripComments } = helpers;
  const localKindOf = typeof kindOfFor === 'function' ? kindOfFor(ctx.file, ctx.content) : kindOf;
  const target = unwrapTarget(expr);

  if (target.kind === 'inline') return hasAuth(withoutInertGuards(stripComments(sliceNode(ctx.content, expr)), localKindOf));

  if ((target.kind === 'ident' || target.kind === 'call') && target.name) {
    const paramInfo = ctx.paramMap ? ctx.paramMap.get(target.name) : null;
    if (paramInfo) {
      if (callerBinding) {
        const passed = callerBinding.args[paramInfo.index];
        if (passed && !(passed.type === 'Identifier' && passed.name === 'undefined')) {
          return isRealAuthMiddlewareExpr(passed, callerBinding.ctx, helpers, null);
        }
        return paramInfo.defaultNode ? isRealAuthMiddlewareExpr(paramInfo.defaultNode, ctx, helpers, null) : false;
      }
      if (paramInfo.defaultNode) return isRealAuthMiddlewareExpr(paramInfo.defaultNode, ctx, helpers, null);
      return hasAuth(withoutInertGuards(stripComments(target.name), localKindOf));
    }
    if (typeof kindOf.definitionIn === 'function') {
      const def = kindOf.definitionIn(ctx.file, ctx.content, target.name);
      if (def) return definitionEnforcesAuth(def, helpers, 0, new Set());
    }
  }

  return hasAuth(withoutInertGuards(stripComments(sliceNode(ctx.content, expr)), localKindOf));
}

function regexRouterAuthRules(content, hasAuth, balancedArgs) {
  const rules = [];
  const re = /\b([A-Za-z_$][\w$]*)\s*\.\s*use\s*\(/g;
  let m;
  while ((m = re.exec(content)) !== null) {
    const args = balancedArgs(content, re.lastIndex - 1);
    if (!hasAuth(args)) continue;
    const pm = /^\s*['"`]([^'"`]*)['"`]\s*,/.exec(args);
    rules.push({ receiver: m[1], prefix: pm ? normalizePrefix(pm[1]) : '', index: m.index, scopeStart: null, scopeEnd: null });
  }
  return rules;
}

function makeAstCache(parseIndex) {
  const cache = new Map();
  return (filePath, text) => {
    const key = `${filePath}:${text.length}`;
    if (!cache.has(key)) {
      const parsed = parseEstreeWithRanges(filePath, text, parseIndex);
      cache.set(key, parsed && parsed.ast ? parsed.ast : null);
    }
    return cache.get(key);
  };
}

function walkScope(node, scopeRange, paramMap, conditional, onUseCall) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) walkScope(item, scopeRange, paramMap, conditional, onUseCall); return; }
  if (typeof node.type !== 'string') return;
  if (isFunctionNode(node)) {
    const merged = new Map(paramMap);
    for (const [k, v] of extractParams(node)) merged.set(k, v);
    walkScope(node.body, nodeRange(node) || scopeRange, merged, false, onUseCall);
    return;
  }
  const call = memberCall(node);
  if (!conditional && call && call.method === 'use' && Array.isArray(node.arguments) && node.arguments.length > 0) {
    onUseCall(node, call, scopeRange, paramMap);
  }
  const nextCond = conditional || CONDITIONAL_TYPES.has(node.type);
  forEachChild(node, (child) => walkScope(child, scopeRange, paramMap, nextCond, onUseCall));
}

function collectRouterAuthRules({
  file, content, kindOf, kindOfFor, hasAuth, withoutInertGuards, stripComments, balancedArgs, parseIndex,
}) {
  const getAst = makeAstCache(parseIndex);
  const ast = getAst(file, content);
  if (!ast) return { ast: null, getAst, rules: regexRouterAuthRules(content, hasAuth, balancedArgs) };

  const helpers = { kindOf, kindOfFor, hasAuth, withoutInertGuards, stripComments, getAst };
  const rules = [];
  walkScope(ast, null, new Map(), false, (node, call, scopeRange, paramMap) => {
    const firstStr = stringValue(node.arguments[0]);
    const prefix = firstStr !== null ? normalizePrefix(firstStr) : '';
    const mwArgs = firstStr !== null ? node.arguments.slice(1) : node.arguments;
    if (mwArgs.some((arg) => isRealAuthMiddlewareExpr(arg, { file, content, paramMap }, helpers, null))) {
      const r = nodeRange(node);
      rules.push({
        receiver: call.receiver, prefix, index: r ? r[0] : 0,
        scopeStart: scopeRange ? scopeRange[0] : null, scopeEnd: scopeRange ? scopeRange[1] : null,
      });
    }
  });
  return { ast, getAst, rules };
}

function isRouterAuthGuarded(rules, receiver, routePath, matchIdx) {
  for (const rule of rules) {
    if (matchIdx <= rule.index || rule.receiver !== receiver) continue;
    if (rule.scopeEnd != null && (matchIdx < rule.scopeStart || matchIdx > rule.scopeEnd)) continue;
    if (!rule.prefix || routePath === rule.prefix || routePath.startsWith(`${rule.prefix}/`)) return true;
  }
  return false;
}

function subAppSelfGuarded(rootNode, appIdent, ctx, helpers, callerBinding) {
  let earliestUse = Infinity;
  let earliestRoute = Infinity;
  function scan(node, conditional) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const x of node) scan(x, conditional); return; }
    if (typeof node.type !== 'string' || (node !== rootNode && isFunctionNode(node))) return;
    const call = memberCall(node);
    if (call && call.receiver === appIdent) {
      const start = (nodeRange(node) || [0])[0];
      if (!conditional && call.method === 'use' && Array.isArray(node.arguments) && node.arguments.length > 0) {
        const firstStr = stringValue(node.arguments[0]);
        if ((firstStr !== null ? normalizePrefix(firstStr) : '') === '') {
          const mwArgs = firstStr !== null ? node.arguments.slice(1) : node.arguments;
          if (mwArgs.some((arg) => isRealAuthMiddlewareExpr(arg, ctx, helpers, callerBinding)) && start < earliestUse) earliestUse = start;
        }
      } else if (ROUTE_METHODS.has(call.method) && start < earliestRoute) {
        earliestRoute = start;
      }
    }
    forEachChild(node, (child) => scan(child, conditional || CONDITIONAL_TYPES.has(node.type)));
  }
  scan(rootNode, false);
  return earliestUse !== Infinity && earliestUse < earliestRoute;
}

function returnedIdentOf(fnBody) {
  const returned = new Set();
  function scan(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const x of node) scan(x); return; }
    if (typeof node.type !== 'string' || isFunctionNode(node)) return;
    if (node.type === 'ReturnStatement') {
      returned.add(node.argument && node.argument.type === 'Identifier' ? node.argument.name : null);
      return;
    }
    forEachChild(node, scan);
  }
  scan(fnBody);
  if (returned.size !== 1) return null;
  const [only] = returned;
  return typeof only === 'string' ? only : null;
}

function isMountedSubAppSelfGuarded({
  file, content, ast, getAst, receiver, matchIdx, kindOf, kindOfFor, hasAuth, withoutInertGuards, stripComments,
}) {
  if (!ast || !kindOf) return false;
  let callNode = null;
  walkNode(ast, (n) => {
    if (callNode) return false;
    const c = memberCall(n);
    const r = c && c.receiver === receiver && c.method === 'route' ? nodeRange(n) : null;
    if (r && Math.abs(r[0] - matchIdx) <= 2) { callNode = n; return false; }
    return undefined;
  });
  if (!callNode || !Array.isArray(callNode.arguments) || callNode.arguments.length < 2) return false;

  const subArg = callNode.arguments[1];
  const helpers = { kindOf, kindOfFor, hasAuth, withoutInertGuards, stripComments, getAst };

  if (subArg && subArg.type === 'CallExpression' && subArg.callee && subArg.callee.type === 'Identifier') {
    if (typeof kindOf.definitionIn !== 'function') return false;
    const def = kindOf.definitionIn(file, content, subArg.callee.name);
    const defAst = def ? getAst(def.file, def.text) : null;
    const fnNode = defAst ? findNamedFunction(defAst, def.name) : null;
    const appIdent = fnNode && fnNode.body ? returnedIdentOf(fnNode.body) : null;
    if (!appIdent) return false;
    return subAppSelfGuarded(
      fnNode.body, appIdent, { file: def.file, content: def.text, paramMap: extractParams(fnNode) },
      helpers, { args: subArg.arguments || [], ctx: { file, content, paramMap: new Map() } },
    );
  }

  if (subArg && subArg.type === 'Identifier') {
    const imp = typeof kindOf.resolveImport === 'function' ? kindOf.resolveImport(file, content, subArg.name) : null;
    const targetFile = imp && imp.text != null ? imp.file : file;
    const targetText = imp && imp.text != null ? imp.text : content;
    let targetIdent = imp && imp.text != null ? imp.name : subArg.name;
    const targetAst = getAst(targetFile, targetText);
    if (!targetAst) return false;
    if (targetIdent === 'default') targetIdent = findDefaultExportIdent(targetAst);
    if (!targetIdent) return false;
    return subAppSelfGuarded(targetAst, targetIdent, { file: targetFile, content: targetText, paramMap: new Map() }, helpers, null);
  }
  return false;
}

module.exports = { collectRouterAuthRules, isRouterAuthGuarded, isMountedSubAppSelfGuarded };
