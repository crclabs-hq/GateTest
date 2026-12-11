'use strict';

/**
 * AST-backed Auth Bypass & IDOR analyzer for JS/TS/JSX/TSX.
 *
 * Uses the shared `ParseIndex` (Acorn for JS, TypeScript compiler API adapted via
 * `ts-estree-adapter` for TS/JSX/TSX, with Node's built-in `stripTypeScriptTypes`
 * fallback when the optional `typescript` peer is absent) to close four gaps in
 * regex-based route and IDOR detection:
 *
 *   1. Function-scoped IDOR / session identity shadowing:
 *      Tracks `req.session`, `req.user`, and `session.user` identity reads strictly
 *      within each enclosing function scope — eliminating cross-handler false
 *      positives across sibling functions while catching aliased destructuring
 *      (`const { userId: uid } = req.session; uid = req.params.userId;`) and
 *      `req.user` overrides.
 *   2. Constant-path Express/Fastify/Hono/Koa routes:
 *      `const ADMIN_PATH = '/api/admin/delete'; router.delete(ADMIN_PATH, handler)`
 *   3. Chained Express `.route('/path').post(handler).delete(delHandler)` routes.
 *   4. Next.js App Router aliased/re-exported handlers:
 *      `export const POST = handlePost;` and `export { handleDelete as DELETE };`
 */

const {
  parseEstreeWithRanges,
  lineOf,
  isFunctionNode,
  sliceLineRange,
  collectSupplementalNextExportsFromAcorn,
  collectSupplementalNextExportsFromTs,
} = require('./ast-auth-exports');
const { findParamIdentityHandlers } = require('./ast-param-identity');

const ROUTE_RECEIVERS = new Set(['app', 'router', 'hono', 'fastify', 'server', 'api', 'route', 'routes', 'routers']);
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all']);

const CANDIDATE_RE = /\b(?:req|request|session|app|router|hono|fastify|server|api|route[rs]?|export)\b/;

function exprPath(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed) {
    const obj = exprPath(node.object);
    if (!obj || !node.property || node.property.type !== 'Identifier') return null;
    return `${obj}.${node.property.name}`;
  }
  return null;
}

function isSessionRoot(node) {
  const p = exprPath(node);
  return p === 'req.session' || p === 'request.session'
    || p === 'req.user' || p === 'request.user'
    || p === 'session.user' || p === 'session';
}

function isSessionMemberRead(node) {
  if (!node || node.type !== 'MemberExpression' || node.computed) return false;
  return isSessionRoot(node.object);
}

function isClientInputRoot(node) {
  const p = exprPath(node);
  return p === 'req.params' || p === 'req.query' || p === 'req.body'
    || p === 'request.params' || p === 'request.query' || p === 'request.body';
}

function isClientMemberRead(node) {
  if (!node || node.type !== 'MemberExpression' || node.computed) return false;
  return isClientInputRoot(node.object);
}

function extractPatternBindings(pattern, out = []) {
  if (!pattern) return out;
  if (pattern.type === 'Identifier') {
    out.push({ name: pattern.name, line: lineOf(pattern) });
  } else if (pattern.type === 'AssignmentPattern') {
    extractPatternBindings(pattern.left, out);
  } else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties || []) {
      if (!prop) continue;
      if (prop.type === 'Property') extractPatternBindings(prop.value, out);
      else if (prop.type === 'RestElement') extractPatternBindings(prop.argument, out);
    }
  } else if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements || []) {
      if (el) extractPatternBindings(el, out);
    }
  }
  return out;
}

/**
 * Walk statements inside ONE function scope (or top-level script) without crossing
 * into nested function bodies, tracking session identity reads and subsequent
 * client-controlled overrides of the same local identifier.
 */
function scanScopeShadowing(rootNode, findings) {
  const sessionReads = new Map(); // localName -> line

  function visitInScope(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visitInScope(item);
      return;
    }
    if (typeof node.type !== 'string') return;
    if (node !== rootNode && isFunctionNode(node)) {
      // Nested function gets its own independent scope!
      scanScopeShadowing(node, findings);
      return;
    }

    if (node.type === 'VariableDeclarator' && node.id && node.init) {
      // Session read: `const { userId } = req.session` / `const { userId: uid } = req.session` / `const uid = req.session.userId`
      if (node.id.type === 'ObjectPattern' && isSessionRoot(node.init)) {
        for (const b of extractPatternBindings(node.id)) {
          if (!sessionReads.has(b.name)) sessionReads.set(b.name, b.line);
        }
      } else if (node.id.type === 'Identifier' && isSessionMemberRead(node.init)) {
        if (!sessionReads.has(node.id.name)) sessionReads.set(node.id.name, lineOf(node.id));
      } else if (node.id.type === 'ObjectPattern' && isClientInputRoot(node.init)) {
        // Client override via destructuring: `const { uid } = req.params` / `const { id: uid } = req.body`
        for (const b of extractPatternBindings(node.id)) {
          if (sessionReads.has(b.name)) {
            findings.push({ name: b.name, sessionLine: sessionReads.get(b.name), overrideLine: b.line });
          }
        }
      } else if (node.id.type === 'Identifier' && isClientMemberRead(node.init)) {
        if (sessionReads.has(node.id.name)) {
          findings.push({ name: node.id.name, sessionLine: sessionReads.get(node.id.name), overrideLine: lineOf(node.id) });
        }
      }
    }

    if (
      node.type === 'AssignmentExpression'
      && node.operator === '='
      && node.left && node.left.type === 'Identifier'
      && isClientMemberRead(node.right)
    ) {
      const name = node.left.name;
      if (sessionReads.has(name)) {
        findings.push({ name, sessionLine: sessionReads.get(name), overrideLine: lineOf(node) });
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'parent') continue;
      const child = node[key];
      if (child && typeof child === 'object') visitInScope(child);
    }
  }

  visitInScope(rootNode);
}

function walkAll(node, fn) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAll(item, fn);
    return;
  }
  if (typeof node.type !== 'string') return;
  fn(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'parent') continue;
    const child = node[key];
    if (child && typeof child === 'object') walkAll(child, fn);
  }
}

function resolveRouteString(node, stringConsts) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string' && node.value.startsWith('/')) {
    return { value: node.value, viaConst: false };
  }
  if (node.type === 'Identifier' && stringConsts.has(node.name)) {
    const val = stringConsts.get(node.name);
    if (val.startsWith('/')) return { value: val, viaConst: true };
  }
  return null;
}

/**
 * Unwind chained Express `.route('/path').get(h1).post(h2)` calls to recover
 * `{ receiver, route }` when rooted at `<receiver>.route(path)`.
 */
function findChainedRouteRoot(calleeObj, stringConsts) {
  let cur = calleeObj;
  let hops = 0;
  while (cur && cur.type === 'CallExpression' && hops < 12) {
    hops += 1;
    const c = cur.callee;
    if (c && c.type === 'MemberExpression' && !c.computed && c.property && c.property.type === 'Identifier') {
      const prop = c.property.name;
      if (prop === 'route' && c.object && c.object.type === 'Identifier' && ROUTE_RECEIVERS.has(c.object.name)) {
        const resolved = resolveRouteString(cur.arguments && cur.arguments[0], stringConsts);
        if (resolved) return { receiver: c.object.name, route: resolved.value };
        return null;
      }
      if (HTTP_METHODS.has(prop)) {
        cur = c.object;
        continue;
      }
    }
    break;
  }
  return null;
}

/**
 * Run AST-backed auth-bypass & IDOR analysis on a JS/TS/JSX/TSX file.
 *
 * @param {string} filePath
 * @param {string} content
 * @param {{ parseIndex?: import('./parse-index').ParseIndex, isNextRouteFile?: boolean }} [options]
 */
function analyzeAuthBypassAst(filePath, content, options = {}) {
  const empty = {
    ok: false,
    shadowing: [],
    paramIdentity: [],
    supplementalExpressRoutes: [],
    supplementalNextExports: [],
  };
  if (!CANDIDATE_RE.test(content)) return empty;

  const { ast, tsSf, ts } = parseEstreeWithRanges(filePath, content, options.parseIndex);
  if (!ast) return empty;

  const lines = content.split(/\r?\n/);

  // 1. Function-scoped session identity shadowing (IDOR).
  const shadowing = [];
  scanScopeShadowing(ast, shadowing);

  // 2. Collect top-level / local string constants for route path resolution.
  const stringConsts = new Map();
  walkAll(ast, (node) => {
    if (
      node.type === 'VariableDeclarator'
      && node.id && node.id.type === 'Identifier'
      && node.init && node.init.type === 'Literal'
      && typeof node.init.value === 'string'
    ) {
      stringConsts.set(node.id.name, node.init.value);
    }
  });

  // 3. Supplemental Express/Fastify/Hono/Koa routes (constant path OR `.route('/p').post(h)`).
  const supplementalExpressRoutes = [];
  walkAll(ast, (node) => {
    if (node.type !== 'CallExpression') return;
    const c = node.callee;
    if (!c || c.type !== 'MemberExpression' || c.computed || !c.property || c.property.type !== 'Identifier') return;
    const method = c.property.name.toLowerCase();
    if (!HTTP_METHODS.has(method)) return;

    const line = lineOf(node);
    const callText = typeof node.start === 'number' && typeof node.end === 'number'
      ? content.slice(node.start, node.end)
      : sliceLineRange(lines, line, line + 40);

    // 3a. Direct call with constant-variable path: `router.delete(ADMIN_PATH, handler)`
    if (c.object && c.object.type === 'Identifier' && ROUTE_RECEIVERS.has(c.object.name) && node.arguments.length >= 2) {
      const resolved = resolveRouteString(node.arguments[0], stringConsts);
      if (resolved && resolved.viaConst) {
        supplementalExpressRoutes.push({
          receiver: c.object.name,
          method,
          route: resolved.value,
          line,
          callText,
        });
      }
      return;
    }

    // 3b. Chained `.route('/path').post(handler)`
    if (node.arguments.length >= 1) {
      const chained = findChainedRouteRoot(c.object, stringConsts);
      if (chained) {
        supplementalExpressRoutes.push({
          receiver: chained.receiver,
          method,
          route: chained.route,
          line,
          callText,
        });
      }
    }
  });

  // 4. Supplemental Next.js App Router aliased/re-exported route handlers.
  let supplementalNextExports = [];
  if (options.isNextRouteFile) {
    if (tsSf && ts) {
      supplementalNextExports = collectSupplementalNextExportsFromTs(tsSf, ts, content);
    } else {
      supplementalNextExports = collectSupplementalNextExportsFromAcorn(ast, content, lines);
    }
  }

  return {
    ok: true,
    shadowing,
    paramIdentity: findParamIdentityHandlers(ast),
    supplementalExpressRoutes,
    supplementalNextExports,
  };
}

module.exports = {
  analyzeAuthBypassAst,
  localGuardProtects: require('./ast-local-guard').localGuardProtects, // GT-S.0: guard recognised by shape
};
