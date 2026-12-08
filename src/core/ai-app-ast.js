'use strict';

/**
 * AST parsing, JSX-safe fallback, and route-handler extraction helpers
 * for `src/core/ai-app-invariants.js`.
 */

const path = require('path');
const { parseJsAst, loadTypeScript } = require('./cfg-taint-domain');
const { tsToEstree } = require('./ts-estree-adapter');
const { neutralizeJsx } = require('./jsx-neutralize');
const { stripTypeScriptWithSourceMap, resolveOriginalLocation } = require('./ts-strip-sourcemap');

const JS_TS_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);
const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const JSX_EXTS = new Set(['.jsx', '.tsx']);
const JS_EXTS = new Set(['.js', '.mjs', '.cjs']);
const ROUTE_RECEIVERS = new Set(['app', 'router', 'api', 'server', 'fastify', 'hono', 'route', 'routes']);
const MUTATING_HTTP = new Set(['post', 'put', 'patch', 'delete']);
const ALL_HTTP = new Set(['get', 'post', 'put', 'patch', 'delete']);
const NEXT_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const PRISMA_WRITES = new Set(['create', 'createMany', 'update', 'updateMany', 'delete', 'deleteMany', 'upsert', '$executeRaw', '$executeRawUnsafe']);
const SUPABASE_WRITES = new Set(['insert', 'update', 'delete', 'upsert']);
const FIRESTORE_WRITE_FNS = new Set(['addDoc', 'setDoc', 'updateDoc', 'deleteDoc']);
const FIRESTORE_METHODS = new Set(['add', 'set', 'update', 'delete']);
const DB_RECEIVER_RE = /(?:^|\.)(?:[\w$]*(?:db|Db|DB|database|Database|pool|Pool|client|Client|conn|Conn|connection|prisma|supabase|sb|tx|trx|knex|pg|mysql|sqlite|firestore|drizzle))$/;
const HTTP_REQ_RE = /^(?:req|request|res|response|ctx|c|router|app|window|document)$/;
const AUTH_GUARD_RE = /(?:^|\.)(?:getServerSession|getSession|auth|getAuth|currentUser|requireAuth|requireUser|requireAdmin|requireSession|authenticate|ensureAuth|ensureAuthenticated|isAuthenticated|verifyIdToken|verifySessionCookie|verifyJwt|jwtVerify|verifyToken|verifyAccessToken|verifyAuth|checkAuth|assertAuth|protect|withAuth|withSession|validateSession|validateRequest|getKindeServerSession|getIronSession|clerkMiddleware)$|(?:^|\.)(?:auth\.getUser|auth\.getSession|jwt\.verify|passport\.authenticate|auth\(\)\.verifyIdToken|auth\(\)\.verifySessionCookie)$/;

function remapAstLocations(root, sourceMap, hasBom) {
  if (!root || (!sourceMap && !hasBom)) return root;
  const visitedNodes = new WeakSet();
  const visitedLocs = new WeakSet();
  const mapPos = (pos) => {
    if (!pos || typeof pos !== 'object') return pos;
    const mapped = sourceMap ? resolveOriginalLocation(sourceMap, pos) : { line: pos.line, column: pos.column };
    return { line: mapped.line, column: hasBom && mapped.line === 1 ? mapped.column + 1 : mapped.column };
  };
  const visit = (node) => {
    if (!node || typeof node !== 'object' || visitedNodes.has(node)) return;
    visitedNodes.add(node);
    if (node.loc && typeof node.loc === 'object' && !visitedLocs.has(node.loc)) {
      visitedLocs.add(node.loc);
      node.loc.start = mapPos(node.loc.start);
      node.loc.end = mapPos(node.loc.end);
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'parent') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const item of val) if (item && typeof item === 'object' && typeof item.type === 'string') visit(item);
      } else if (val && typeof val === 'object' && typeof val.type === 'string') visit(val);
    }
  };
  visit(root);
  return root;
}

function lineOf(node) { return (node && node.loc && node.loc.start && node.loc.start.line) || 1; }
function isFnNode(n) { return Boolean(n && (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression')); }
function unwrap(n) { return n && n.type === 'AwaitExpression' ? n.argument : n; }

function memberChain(node) {
  if (!node) return '';
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'ThisExpression') return 'this';
  if (node.type === 'MetaProperty') return `${node.meta.name}.${node.property.name}`;
  if (node.type === 'ChainExpression') return memberChain(node.expression);
  if (node.type === 'CallExpression') {
    const c = memberChain(node.callee);
    return c ? `${c}()` : '';
  }
  if (node.type === 'MemberExpression') {
    const obj = memberChain(node.object);
    const prop = node.computed
      ? (node.property && node.property.type === 'Literal' ? String(node.property.value) : '')
      : (node.property && node.property.type === 'Identifier' ? node.property.name : '');
    return obj && prop ? `${obj}.${prop}` : (obj || prop);
  }
  return '';
}

function walkAst(node, visitor, seen = new WeakSet()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  if (typeof node.type === 'string' && visitor(node) === false) return;
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'parent') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === 'object' && typeof item.type === 'string') walkAst(item, visitor, seen);
      }
    } else if (val && typeof val === 'object' && typeof val.type === 'string') {
      walkAst(val, visitor, seen);
    }
  }
}

function parseFileToEstree(relPath, content, parseIndex) {
  const ext = path.extname(relPath).toLowerCase();
  if (!JS_TS_EXTS.has(ext)) return { ok: false, reason: 'unsupported_language', ast: null };
  const parsed = parseJsAst(content, relPath, parseIndex);
  if (parsed.status === 'ok') {
    if (parsed.dialect === 'estree') return { ok: true, ast: parsed.ast };
    const ts = loadTypeScript();
    if (parsed.dialect === 'typescript' && ts) return { ok: true, ast: tsToEstree(parsed.ast, parsed.ast, ts) };
  }
  if (TS_EXTS.has(ext) || JSX_EXTS.has(ext) || JS_EXTS.has(ext)) {
    // JSX is legal in plain .js/.mjs/.cjs (CRA, Next.js, Vite): a strict-JS parse
    // failure gets the same JSX-neutralising fallback as .jsx before NOT CHECKED.
    const src = JSX_EXTS.has(ext) || JS_EXTS.has(ext) ? neutralizeJsx(content) : content;
    let jsSrc = src;
    let sourceMap = null;
    let wasTsStripped = false;
    if (TS_EXTS.has(ext)) {
      const stripped = stripTypeScriptWithSourceMap(src);
      if (!stripped.ok) return { ok: false, reason: stripped.reason, ast: null };
      jsSrc = stripped.code;
      sourceMap = stripped.sourceMap;
      wasTsStripped = true;
    }
    const fallback = parseJsAst(jsSrc, 'virtual.mjs');
    if (fallback.status === 'ok' && fallback.ast) {
      const hasBom = wasTsStripped && typeof content === 'string' && content.startsWith('\uFEFF');
      if (sourceMap || hasBom) remapAstLocations(fallback.ast, sourceMap, hasBom);
      return { ok: true, ast: fallback.ast };
    }
    return { ok: false, reason: fallback.error || fallback.status, ast: null };
  }
  return { ok: false, reason: parsed.error || parsed.status, ast: null };
}

function collectLocalFunctions(ast) {
  const fns = new Map();
  for (const stmt of ast.body || []) {
    if (stmt.type === 'FunctionDeclaration' && stmt.id) fns.set(stmt.id.name, stmt);
    if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations || []) {
        if (d.id && d.id.type === 'Identifier' && isFnNode(d.init)) fns.set(d.id.name, d.init);
      }
    }
  }
  return fns;
}

function unwrapHandlerExpr(expr, localFns, depth = 0) {
  if (!expr || depth > 5) return { fn: null, wrapperAuth: false };
  if (isFnNode(expr)) return { fn: expr, wrapperAuth: false };
  if (expr.type === 'Identifier') return { fn: localFns.get(expr.name) || null, wrapperAuth: false };
  if (expr.type === 'CallExpression') {
    const hitAuth = AUTH_GUARD_RE.test(memberChain(expr.callee));
    for (const arg of expr.arguments || []) {
      const inner = unwrapHandlerExpr(arg, localFns, depth + 1);
      if (inner.fn) return { fn: inner.fn, wrapperAuth: hitAuth || inner.wrapperAuth };
    }
  }
  return { fn: null, wrapperAuth: false };
}

function exprHasAuthGuard(node) {
  let found = false;
  walkAst(node, (n) => {
    if (found) return false;
    if (n.type === 'Identifier' && AUTH_GUARD_RE.test(n.name)) { found = true; return false; }
    if (n.type === 'CallExpression' || n.type === 'MemberExpression') {
      if (AUTH_GUARD_RE.test(memberChain(n.type === 'CallExpression' ? n.callee : n))) { found = true; return false; }
    }
    return undefined;
  });
  return found;
}

function collectRouteHandlers(ast, relPath) {
  const localFns = collectLocalFunctions(ast);
  const handlers = [];
  const guardedReceivers = new Set();
  const isNextApp = /(?:^|\/)app\/api\/.*\/route\.(?:[cm]?[jt]s|[jt]sx)$/i.test(relPath);
  const isNextPages = /(?:^|\/)pages\/api\/.*\.(?:[cm]?[jt]s|[jt]sx)$/i.test(relPath);

  walkAst(ast, (node) => {
    if (node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression' && !node.callee.computed) {
      const prop = node.callee.property && node.callee.property.name;
      const recv = memberChain(node.callee.object);
      if (prop === 'use' && ROUTE_RECEIVERS.has(recv) && (node.arguments || []).length === 1 && exprHasAuthGuard(node.arguments[0])) {
        guardedReceivers.add(recv);
      }
    }
  });

  if (isNextApp) {
    for (const stmt of ast.body || []) {
      if (stmt.type !== 'ExportNamedDeclaration') continue;
      if (stmt.declaration && stmt.declaration.type === 'FunctionDeclaration' && stmt.declaration.id && NEXT_METHODS.has(stmt.declaration.id.name)) {
        const m = stmt.declaration.id.name;
        handlers.push({ kind: 'next-app', method: m, mutating: MUTATING_HTTP.has(m.toLowerCase()), fn: stmt.declaration, wrapperAuth: false, line: lineOf(stmt.declaration) });
      } else if (stmt.declaration && stmt.declaration.type === 'VariableDeclaration') {
        for (const d of stmt.declaration.declarations || []) {
          if (d.id && d.id.type === 'Identifier' && NEXT_METHODS.has(d.id.name)) {
            const u = unwrapHandlerExpr(d.init, localFns);
            if (u.fn) handlers.push({ kind: 'next-app', method: d.id.name, mutating: MUTATING_HTTP.has(d.id.name.toLowerCase()), fn: u.fn, wrapperAuth: u.wrapperAuth, line: lineOf(d) });
          }
        }
      }
      for (const sp of stmt.specifiers || []) {
        const exp = sp.exported && sp.exported.name;
        const loc = sp.local && sp.local.name;
        if (exp && NEXT_METHODS.has(exp) && localFns.has(loc)) {
          handlers.push({ kind: 'next-app', method: exp, mutating: MUTATING_HTTP.has(exp.toLowerCase()), fn: localFns.get(loc), wrapperAuth: false, line: lineOf(sp) });
        }
      }
    }
  } else if (isNextPages) {
    for (const stmt of ast.body || []) {
      const expr = stmt.type === 'ExportDefaultDeclaration' ? stmt.declaration
        : (stmt.type === 'ExpressionStatement' && stmt.expression.type === 'AssignmentExpression' && memberChain(stmt.expression.left) === 'module.exports' ? stmt.expression.right : null);
      if (expr) {
        const u = unwrapHandlerExpr(expr, localFns);
        if (u.fn) handlers.push({ kind: 'next-pages', method: 'DEFAULT', mutating: true, fn: u.fn, wrapperAuth: u.wrapperAuth, line: lineOf(stmt) });
      }
    }
  }

  walkAst(ast, (node) => {
    if (node.type !== 'CallExpression' || !node.callee || node.callee.type !== 'MemberExpression' || node.callee.computed) return;
    const method = (node.callee.property && node.callee.property.name || '').toLowerCase();
    if (!ALL_HTTP.has(method)) return;
    const recv = memberChain(node.callee.object);
    const isDirect = ROUTE_RECEIVERS.has(recv) && (node.arguments || []).length >= 2;
    const isChained = !isDirect && recv.includes('.route()') && (node.arguments || []).length >= 1;
    if (!isDirect && !isChained) return;
    const handlerArgs = isDirect ? node.arguments.slice(1) : node.arguments;
    const mwAuth = guardedReceivers.has(recv.split('.')[0]) || handlerArgs.slice(0, -1).some((a) => exprHasAuthGuard(a));
    const last = unwrapHandlerExpr(handlerArgs[handlerArgs.length - 1], localFns);
    if (last.fn) handlers.push({ kind: 'express', method: method.toUpperCase(), mutating: MUTATING_HTTP.has(method), fn: last.fn, wrapperAuth: mwAuth || last.wrapperAuth, line: lineOf(node) });
  });
  return handlers;
}

function findDbWriteCall(fnNode) {
  let hit = null;
  walkAst(fnNode.body, (node) => {
    if (hit || node.type !== 'CallExpression') return;
    const chain = memberChain(node.callee);
    if (!chain) return;
    const parts = chain.split('.');
    const method = parts[parts.length - 1];
    if (chain.startsWith('prisma.') && PRISMA_WRITES.has(method)) { hit = { chain, line: lineOf(node) }; return; }
    if (SUPABASE_WRITES.has(method) && (chain.includes('.from()') || chain.startsWith('supabase.'))) { hit = { chain, line: lineOf(node) }; return; }
    if (FIRESTORE_WRITE_FNS.has(method) || (FIRESTORE_METHODS.has(method) && chain.includes('collection()'))) { hit = { chain, line: lineOf(node) }; return; }
    if ((method === 'query' || method === 'execute' || method === 'run') && parts.length >= 2) {
      const recv = parts.slice(0, -1).join('.');
      if (!HTTP_REQ_RE.test(recv) && DB_RECEIVER_RE.test(recv)) {
        const arg0 = node.arguments && node.arguments[0];
        if (arg0 && arg0.type === 'Literal' && typeof arg0.value === 'string' && /^\s*SELECT\b/i.test(arg0.value)) return;
        hit = { chain, line: lineOf(node) };
      }
    }
  });
  return hit;
}

module.exports = {
  JS_TS_EXTS, PRISMA_WRITES, SUPABASE_WRITES, FIRESTORE_WRITE_FNS, FIRESTORE_METHODS,
  DB_RECEIVER_RE, HTTP_REQ_RE, lineOf, unwrap, memberChain, walkAst,
  parseFileToEstree, exprHasAuthGuard, collectRouteHandlers, findDbWriteCall,
};
