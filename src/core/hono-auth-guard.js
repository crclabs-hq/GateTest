'use strict';

/**
 * AST-backed router middleware and Hono sub-app mount auth analysis (#28925, #28852, #28743).
 *
 * Recognises Hono `app.route(prefix, sub)` as protected when:
 *   (a) an earlier unconditional `app.use("*" | "/*" | "<prefix>/*", mw)` on the same app
 *       instance resolves (locally or across imports) to real auth enforcement; or
 *   (b) the mounted sub-app registers an unconditional `.use("*", auth)` (or omitted path /
 *       `"/*"`) before its routes, with the resolved guard (including parameter defaults)
 *       verified non-noop.
 */

const { parseEstreeWithRanges, isFunctionNode } = require('./ast-auth-exports');

const ROUTE_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'route', 'on', 'mount', 'options', 'head']);
const CONDITIONAL_TYPES = new Set([
  'IfStatement', 'SwitchStatement', 'ConditionalExpression', 'LogicalExpression', 'CatchClause',
  'ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement', 'LoopStatement', 'TryStatement',
]);
const SKIP_KEYS = new Set(['loc', 'range', 'start', 'end', 'parent']);
const WRAP_TYPES = new Set(['TSAsExpression', 'TSTypeAssertion', 'TSSatisfiesExpression', 'ParenthesizedExpression']);

const nodeRange = (n) => (n && Array.isArray(n.range) && n.range.length === 2
  ? n.range : (n && typeof n.start === 'number' && typeof n.end === 'number' ? [n.start, n.end] : null));

// Parse a static path passed to `.use(path, mw)`.
// Only strips a single trailing wildcard (`/\/?\*$/`); rejects any path that
// still contains `*` (e.g. `/*/admin`, `/v1/*/admin`, `/**`) by returning null.
function parseUsePath(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  const wildcard = /\/?\*$/.test(trimmed);
  const stripped = wildcard ? trimmed.replace(/\/?\*$/, '') : trimmed;
  if (stripped.includes('*')) return null;
  const normalized = stripped.replace(/\/+$/, '');
  const prefix = normalized && normalized !== '/' ? normalized : '';
  return { prefix, wildcard, isAllWildcard: wildcard && prefix === '' };
}

function isNonStaticPathArg(node) {
  const n = unwrapParens(node);
  if (!n || typeof n !== 'object') return false;
  return (n.type === 'TemplateLiteral' && Boolean(n.expressions && n.expressions.length))
    || n.type === 'BinaryExpression'
    || (n.type === 'Literal' && (Boolean(n.regex) || typeof n.value !== 'string'));
}

function forEachChild(node, fn) {
  for (const key of Object.keys(node)) if (!SKIP_KEYS.has(key) && node[key] && typeof node[key] === 'object') fn(node[key]);
}

function walkNode(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) walkNode(item, visit); return; }
  if (typeof node.type !== 'string' || visit(node) === false) return;
  forEachChild(node, (child) => walkNode(child, visit));
}

function unwrapParens(node) {
  let cur = node;
  while (cur && WRAP_TYPES.has(cur.type)) cur = cur.expression;
  return cur;
}

function stringValue(node) {
  const n = unwrapParens(node);
  if (!n || typeof n !== 'object') return null;
  if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
  if (n.type === 'TemplateLiteral' && (!n.expressions || n.expressions.length === 0)) {
    const q = n.quasis && n.quasis[0];
    return q && q.value ? (typeof q.value.cooked === 'string' ? q.value.cooked : q.value.raw) : '';
  }
  return null;
}

function memberCall(node) {
  const c = node && node.type === 'CallExpression' ? node.callee : null;
  if (!c || c.type !== 'MemberExpression' || c.computed) return null;
  if (!c.object || c.object.type !== 'Identifier' || !c.property || c.property.type !== 'Identifier') return null;
  return { receiver: c.object.name, method: c.property.name, propertyNode: c.property };
}

function chainRootIdent(node) {
  let cur = unwrapParens(node);
  while (cur && cur.type === 'CallExpression' && cur.callee && cur.callee.type === 'MemberExpression' && !cur.callee.computed) {
    cur = unwrapParens(cur.callee.object);
  }
  return cur && cur.type === 'Identifier' ? cur.name : null;
}

function memberChainName(node) {
  const n = unwrapParens(node);
  if (!n || typeof n !== 'object') return null;
  if (n.type === 'Identifier') return n.name;
  if (n.type === 'MemberExpression' && !n.computed && n.property && n.property.type === 'Identifier') {
    const left = memberChainName(n.object);
    return left ? `${left}.${n.property.name}` : null;
  }
  return null;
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

function staticTruthiness(node) {
  const n = unwrapParens(node);
  if (!n || typeof n !== 'object') return null;
  if (n.type === 'Literal') return Boolean(n.value);
  if (n.type === 'Identifier' && n.name === 'undefined') return false;
  if (n.type === 'UnaryExpression' && n.operator === '!') {
    const inner = staticTruthiness(n.argument);
    return inner === null ? null : !inner;
  }
  return null;
}

function stripDeadBranchesFromNode(src, fnNode) {
  const bodyRange = nodeRange(fnNode && fnNode.body);
  if (!bodyRange) return '';
  const chars = src.slice(bodyRange[0], bodyRange[1]).split('');
  const blankRange = (r) => {
    if (!r) return;
    for (let i = Math.max(0, r[0] - bodyRange[0]), to = Math.min(chars.length, r[1] - bodyRange[0]); i < to; i += 1) {
      if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
    }
  };
  const blankNode = (n) => {
    if (!n || typeof n !== 'object') return;
    const r = nodeRange(n);
    if (r) blankRange(r); else forEachChild(n, blankNode);
  };
  function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) walk(x); return; }
    if (typeof n.type !== 'string') return;
    if (isFunctionNode(n)) {
      if (n.id) blankNode(n.id);
      if (Array.isArray(n.params)) n.params.forEach(blankNode);
      walk(n.body); return;
    }
    if (n.type === 'IfStatement') {
      const truth = staticTruthiness(n.test);
      if (truth === false) { blankNode(n.consequent); if (n.alternate) walk(n.alternate); return; }
      if (truth === true) { if (n.alternate) blankNode(n.alternate); walk(n.consequent); return; }
    }
    if (n.type === 'BlockStatement' && Array.isArray(n.body)) {
      let dead = false;
      for (const stmt of n.body) {
        if (dead) { blankNode(stmt); continue; }
        walk(stmt);
        if (stmt && (stmt.type === 'ReturnStatement' || stmt.type === 'ThrowStatement')) dead = true;
      }
      return;
    }
    forEachChild(n, walk);
  }
  walk(fnNode.body);
  return chars.join('');
}

function collectUnconditionalCallees(node, out, allowFn = false) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectUnconditionalCallees(item, out, false);
      if (item && (item.type === 'ReturnStatement' || item.type === 'ThrowStatement')) break;
    }
    return;
  }
  if (typeof node.type !== 'string' || CONDITIONAL_TYPES.has(node.type)) return;
  if (isFunctionNode(node)) { if (allowFn) collectUnconditionalCallees(node.body, out, true); return; }
  if (node.type === 'CallExpression' && node.callee && node.callee.type === 'Identifier') out.push(node.callee.name);
  if (node.type === 'ReturnStatement') { collectUnconditionalCallees(node.argument, out, true); return; }
  if (node.type === 'BlockStatement' && Array.isArray(node.body)) { collectUnconditionalCallees(node.body, out, false); return; }
  forEachChild(node, (child) => collectUnconditionalCallees(child, out, false));
}

function definitionEnforcesAuth(def, helpers, depth, seen) {
  if (!def || depth > 3) return false;
  const key = `${def.file}#${def.name}`;
  if (seen.has(key)) return false;
  seen.add(key);

  const { kindOf, kindOfFor, hasAuth, withoutInertGuards, stripComments, getAst } = helpers;
  const defAst = getAst(def.file, def.text);
  if (!defAst) return false;
  const fnNode = findNamedFunction(defAst, def.name);
  const defKindOf = typeof kindOfFor === 'function' ? kindOfFor(def.file, def.text) : kindOf;
  if (fnNode) {
    const liveBody = stripDeadBranchesFromNode(def.text, fnNode);
    if (liveBody && hasAuth(withoutInertGuards(stripComments(liveBody), defKindOf))) return true;
  } else {
    if (typeof kindOf.provesGateFrom === 'function' && kindOf.provesGateFrom(def.file, def.text, def.name)) return true;
    if (hasAuth(withoutInertGuards(stripComments(def.body || ''), defKindOf))) return true;
  }

  if (fnNode && typeof kindOf.definitionIn === 'function') {
    const names = [];
    collectUnconditionalCallees(fnNode.body, names, true);
    for (const calleeName of names) {
      if (calleeName === def.name) continue;
      const subDef = kindOf.definitionIn(def.file, def.text, calleeName);
      if (subDef && definitionEnforcesAuth(subDef, helpers, depth + 1, seen)) return true;
    }
  }
  return false;
}

function unwrapTarget(expr) {
  const n = unwrapParens(expr);
  if (!n) return { kind: 'other', name: null, expr: null };
  if (isFunctionNode(n)) return { kind: 'inline', name: null, expr: n };
  if (n.type === 'Identifier') return { kind: 'ident', name: n.name, expr: n };
  if (n.type === 'MemberExpression') {
    const name = memberChainName(n);
    return name ? { kind: 'member', name, expr: n } : { kind: 'other', name: null, expr: n };
  }
  if (n.type === 'CallExpression' && n.callee) {
    const callee = unwrapParens(n.callee);
    if (callee && callee.type === 'Identifier') return { kind: 'call', name: callee.name, expr: n };
    const name = memberChainName(callee);
    if (name) return { kind: 'memberCall', name, expr: n };
  }
  return { kind: 'other', name: null, expr: n };
}

function isRealAuthMiddlewareExpr(expr, ctx, helpers, callerBinding = null) {
  if (!expr) return false;
  const { kindOf, kindOfFor, hasAuth, withoutInertGuards, stripComments } = helpers;
  const localKindOf = typeof kindOfFor === 'function' ? kindOfFor(ctx.file, ctx.content) : kindOf;
  const target = unwrapTarget(expr);

  if (target.kind === 'inline') {
    const liveBody = stripDeadBranchesFromNode(ctx.content, target.expr);
    return Boolean(liveBody) && hasAuth(withoutInertGuards(stripComments(liveBody), localKindOf));
  }

  if ((target.kind === 'ident' || target.kind === 'call') && target.name) {
    const paramInfo = ctx.paramMap ? ctx.paramMap.get(target.name) : null;
    if (paramInfo) {
      if (callerBinding) {
        for (let i = 0; i <= paramInfo.index && i < callerBinding.args.length; i += 1) {
          if (callerBinding.args[i] && callerBinding.args[i].type === 'SpreadElement') return false;
        }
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
    // Unresolved external call/ident: check ONLY callee/identifier name, never arguments.
    return hasAuth(withoutInertGuards(stripComments(target.name), localKindOf));
  }

  if ((target.kind === 'member' || target.kind === 'memberCall') && target.name) {
    return hasAuth(withoutInertGuards(stripComments(target.name), localKindOf));
  }
  return false;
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
    const fnRange = nodeRange(node);
    if (!fnRange) return; // fail closed: never fall back to outer/null scopeRange
    const merged = new Map(paramMap);
    for (const [k, v] of extractParams(node)) merged.set(k, v);
    walkScope(node.body, fnRange, merged, false, onUseCall);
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
  file, content, kindOf, kindOfFor, hasAuth, withoutInertGuards, stripComments, parseIndex,
}) {
  const getAst = makeAstCache(parseIndex);
  const ast = getAst(file, content);
  if (!ast) return { ast: null, getAst, rules: [] };

  const helpers = { kindOf, kindOfFor, hasAuth, withoutInertGuards, stripComments, getAst };
  const rules = [];
  walkScope(ast, null, new Map(), false, (node, call, scopeRange, paramMap) => {
    const r = nodeRange(node);
    if (!r) return; // fail closed: never default index to 0
    const firstArg = node.arguments[0];
    const firstStr = stringValue(firstArg);
    let prefix = ''; let wildcard = true; let mwArgs = node.arguments;
    if (firstStr !== null) {
      const parsedPath = parseUsePath(firstStr);
      if (!parsedPath) return;
      ({ prefix, wildcard } = parsedPath);
      mwArgs = node.arguments.slice(1);
    } else if (isNonStaticPathArg(firstArg)) return;
    if (mwArgs.length > 0 && mwArgs.some((arg) => isRealAuthMiddlewareExpr(arg, { file, content, paramMap }, helpers, null))) {
      rules.push({
        receiver: call.receiver, prefix, wildcard, index: r[0],
        scopeStart: scopeRange ? scopeRange[0] : null, scopeEnd: scopeRange ? scopeRange[1] : null,
      });
    }
  });
  return { ast, getAst, rules };
}

function isRouterAuthGuarded(rules, receiver, routePath, matchIdx, method = '') {
  const cleanRoute = String(routePath || '').trim().replace(/\/+$/, '') || '/';
  for (const rule of rules) {
    if (matchIdx <= rule.index || rule.receiver !== receiver) continue;
    if (rule.scopeEnd != null && (matchIdx < rule.scopeStart || matchIdx > rule.scopeEnd)) continue;
    if (method === 'route' && !rule.wildcard) continue;
    if (!rule.prefix || cleanRoute === rule.prefix || cleanRoute.startsWith(`${rule.prefix}/`)) return true;
  }
  return false;
}

function subAppSelfGuarded(rootNode, appIdent, ctx, helpers, callerBinding) {
  let earliestUse = Infinity;
  let earliestRoute = Infinity;
  let rangeFailed = false;

  function recordCallOnApp(callNode, method, propNode, conditional) {
    const propRange = nodeRange(propNode);
    const callRange = nodeRange(callNode);
    if (!propRange || !callRange) { if (ROUTE_METHODS.has(method)) rangeFailed = true; return; }
    const pos = propRange[0];
    if (!conditional && method === 'use' && Array.isArray(callNode.arguments) && callNode.arguments.length > 0) {
      const firstArg = callNode.arguments[0];
      const firstStr = stringValue(firstArg);
      let mwArgs = null;
      if (firstStr === null) {
        if (!isNonStaticPathArg(firstArg)) mwArgs = callNode.arguments;
      } else {
        const parsedPath = parseUsePath(firstStr);
        if (parsedPath && parsedPath.isAllWildcard) mwArgs = callNode.arguments.slice(1);
      }
      if (mwArgs && mwArgs.length > 0 && mwArgs.some((arg) => isRealAuthMiddlewareExpr(arg, ctx, helpers, callerBinding))) {
        if (pos < earliestUse) earliestUse = pos;
      }
    } else if (ROUTE_METHODS.has(method) && pos < earliestRoute) {
      earliestRoute = pos;
    }
  }

  function scanInitChain(expr, conditional) {
    let cur = unwrapParens(expr);
    while (cur && cur.type === 'CallExpression' && cur.callee && cur.callee.type === 'MemberExpression' && !cur.callee.computed) {
      const prop = cur.callee.property;
      if (prop && prop.type === 'Identifier') recordCallOnApp(cur, prop.name, prop, conditional);
      cur = unwrapParens(cur.callee.object);
    }
  }

  function scan(node, conditional) {
    if (!node || typeof node !== 'object' || rangeFailed) return;
    if (Array.isArray(node)) { for (const x of node) scan(x, conditional); return; }
    if (typeof node.type !== 'string' || (node !== rootNode && isFunctionNode(node))) return;
    if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'Identifier' && node.id.name === appIdent && node.init) {
      scanInitChain(node.init, conditional);
    } else if (node.type === 'AssignmentExpression' && node.left && node.left.type === 'Identifier' && node.left.name === appIdent && node.right) {
      scanInitChain(node.right, conditional);
    }
    if (node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression' && !node.callee.computed) {
      const prop = node.callee.property;
      if (prop && prop.type === 'Identifier' && chainRootIdent(node.callee.object) === appIdent) {
        recordCallOnApp(node, prop.name, prop, conditional);
      }
    }
    forEachChild(node, (child) => scan(child, conditional || CONDITIONAL_TYPES.has(node.type)));
  }

  scan(rootNode, false);
  return !rangeFailed && earliestUse !== Infinity && earliestUse < earliestRoute;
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

module.exports = { collectRouterAuthRules, isRouterAuthGuarded, isMountedSubAppSelfGuarded, parseUsePath };
