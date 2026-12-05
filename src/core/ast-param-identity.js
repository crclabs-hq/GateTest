'use strict';

/**
 * Handler-scoped IDOR by URL identity: a request handler takes an identity
 * (`userId`, `account_id`, ...) from `req.params` and hands it straight to the
 * data layer, and nothing in that handler reads the session or `req.user`.
 *
 * This is the shape OWASP NodeGoat plants in app/routes/allocations.js:
 *
 *     const { userId } = req.params;
 *     allocationsDAO.getByUserIdAndThreshold(userId, threshold, cb);
 *
 * The session-shadowing rule (ast-auth-bypass.js) needs a session read in the
 * SAME handler to compare against. Here the secure line only survives as a
 * comment, so there is none. It once matched that comment by text; this rule
 * rests on code instead. Evidence required of every hit, none of it a path or
 * a name list for the file:
 *
 *   1. the identity key is a URL parameter read in the handler's own scope;
 *   2. the handler's whole subtree never touches `req.session`, `req.user`,
 *      `req.auth`, `res.locals` or `ctx.state` (no comparison is possible);
 *   3. the value is an argument of a call on a data-layer object (a DAO,
 *      model, repository, service, store or db handle);
 *   4. the CALLER (auth-bypass.js) confirms the app itself keeps that same key
 *      in its session (`req.session.userId`), so the identity the handler
 *      ignored is known to exist.
 */

const { lineOf, isFunctionNode } = require('./ast-auth-exports');
const { safeReadTextFile } = require('./module-file-guard');
const { maskSource } = require('./source-strip');

const IDENTITY_KEY_RE = /^(?:user|account|owner|member|customer|profile)[-_]?id$|^uid$/i;
const DATA_LAYER_RE = /(?:dao|model|models|repo|repository|service|store|db|collection)$/i;
const AUTH_ROOTS = ['req.session', 'request.session', 'req.user', 'request.user', 'req.auth', 'request.auth', 'res.locals', 'ctx.state', 'ctx.session'];

function pathOf(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'ThisExpression') return 'this';
  if (node.type === 'MemberExpression' && !node.computed && node.property && node.property.type === 'Identifier') {
    const obj = pathOf(node.object);
    return obj ? `${obj}.${node.property.name}` : null;
  }
  return null;
}

const isParamsRoot = (node) => { const p = pathOf(node); return p === 'req.params' || p === 'request.params'; };
const touchesAuth = (p) => AUTH_ROOTS.some((r) => p === r || p.startsWith(`${r}.`));

function children(node) {
  const out = [];
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'parent') continue;
    const c = node[key];
    if (c && typeof c === 'object') out.push(...(Array.isArray(c) ? c : [c]));
  }
  return out.filter((c) => c && typeof c.type === 'string');
}

/** Identity reads from req.params in this function's own scope (not nested functions). */
function ownParamReads(fn) {
  const reads = []; // { key, local, line }
  const visit = (node) => {
    if (node !== fn && isFunctionNode(node)) return;
    if (node.type === 'VariableDeclarator' && node.id && node.init) {
      if (node.id.type === 'ObjectPattern' && isParamsRoot(node.init)) {
        for (const prop of node.id.properties || []) {
          if (prop.type !== 'Property' || prop.computed || !prop.key) continue;
          const key = prop.key.name || prop.key.value;
          let target = prop.value;
          if (target && target.type === 'AssignmentPattern') target = target.left;
          if (typeof key === 'string' && IDENTITY_KEY_RE.test(key) && target && target.type === 'Identifier') {
            reads.push({ key, local: target.name, line: lineOf(node.init) });
          }
        }
      } else if (node.id.type === 'Identifier' && node.init.type === 'MemberExpression' && !node.init.computed
        && isParamsRoot(node.init.object) && node.init.property.type === 'Identifier' && IDENTITY_KEY_RE.test(node.init.property.name)) {
        reads.push({ key: node.init.property.name, local: node.id.name, line: lineOf(node.init) });
      }
    }
    for (const c of children(node)) visit(c);
  };
  visit(fn);
  return reads;
}

function subtreeFacts(fn) {
  const facts = { touchesAuth: false, dataCalls: [] }; // dataCalls: { argNames:Set, paramKeys:Set, callee }
  const visit = (node) => {
    if (node.type === 'MemberExpression') {
      const p = pathOf(node);
      if (p && touchesAuth(p)) facts.touchesAuth = true;
    }
    if (node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression') {
      const owner = pathOf(node.callee.object);
      const last = owner ? owner.split('.').pop() : null;
      if (last && DATA_LAYER_RE.test(last)) {
        const argNames = new Set();
        const paramKeys = new Set();
        for (const a of node.arguments || []) {
          if (a.type === 'Identifier') argNames.add(a.name);
          else if (a.type === 'MemberExpression' && !a.computed && isParamsRoot(a.object) && a.property.type === 'Identifier') paramKeys.add(a.property.name);
        }
        facts.dataCalls.push({ argNames, paramKeys, callee: `${owner}.${node.callee.property.name || ''}` });
      }
    }
    for (const c of children(node)) visit(c);
  };
  visit(fn);
  return facts;
}

/**
 * Candidate handlers: `{ key, line, callee }`. Whether the app keeps `key` in
 * its session is the caller's check (it needs the whole project).
 */
function findParamIdentityHandlers(ast) {
  const hits = [];
  const walk = (node) => {
    if (isFunctionNode(node)) {
      const reads = ownParamReads(node);
      if (reads.length) {
        const facts = subtreeFacts(node);
        if (!facts.touchesAuth) {
          for (const r of reads) {
            const call = facts.dataCalls.find((c) => c.argNames.has(r.local) || c.paramKeys.has(r.key));
            if (call) hits.push({ key: r.key, line: r.line, callee: call.callee });
          }
        }
      }
    }
    for (const c of children(node)) walk(c);
  };
  walk(ast);
  return hits;
}

const normaliseKey = (k) => String(k).toLowerCase().replace(/[-_]/g, '');

/**
 * The keys the app itself stores in its session (`req.session.userId`,
 * `const { userId } = req.session`), read from CODE only, normalised so
 * `user_id` and `userId` are one key. Large files are skipped, never guessed.
 */
function collectSessionKeys(files) {
  const keys = new Set();
  for (const file of files) {
    const res = safeReadTextFile(file, 2 * 1024 * 1024);
    if (!res.ok || !res.content.includes('session')) continue;
    const code = maskSource(res.content, file);
    for (const m of code.matchAll(/\breq\.session\.([A-Za-z_$][\w$]*)/g)) keys.add(normaliseKey(m[1]));
    for (const m of code.matchAll(/\{([^}]*)\}\s*=\s*req\.session\b/g)) {
      for (const part of m[1].split(',')) {
        const name = part.split(':')[0].split('=')[0].trim();
        if (name) keys.add(normaliseKey(name));
      }
    }
  }
  return keys;
}

module.exports = { findParamIdentityHandlers, collectSessionKeys, normaliseKey };
