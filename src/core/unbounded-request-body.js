'use strict';

/**
 * AST security analyzer for unbounded request body reads on route handlers.
 * Advisory standing until proven on real third-party code (Doctrine 16).
 */
const RULE_ID = 'security:unbounded-request-body';
const NEXT_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE', 'ALL']);
const ROUTE_METHODS = new Set(['post', 'put', 'patch', 'delete', 'all']);
const ROUTE_RECEIVERS = new Set(['app', 'router', 'hono', 'fastify', 'server', 'api', 'route', 'routes']);
const BODY_READ_METHODS = new Set(['json', 'text', 'arrayBuffer', 'blob', 'formData', 'bytes']);
const BOUNDED_HELPERS = new Set(['readBodyWithLimit', 'readBoundedBody', 'readJsonWithLimit', 'parseJsonBodyWithLimit', 'readLimitedText', 'readLimitedBody', 'readLimitedJson', 'readRequestBodyWithLimit', 'assertBodyLimit', 'enforceBodyLimit']);
const AUTH_GUARDS = new Set(['requireAdmin', 'requireAdminAsync', 'requireAdminRoute', 'requireAdminRouteAsync', 'requireAuth', 'verifySession', 'getServerSession', 'authenticate', 'requireSession', 'assertAdmin', 'verifyAuth', 'checkAuth']);
const BODY_PARSER_RECEIVERS = new Set(['express', 'bodyParser']);
const BODY_PARSER_METHODS = new Set(['json', 'text', 'raw', 'urlencoded']);
const CMP_OPS = new Set(['>', '>=', '<', '<=']);
const STREAM_ABORTS = new Set(['destroy', 'pause', 'end', 'cancel', 'abort', 'reject']);
const SKIP_KEYS = new Set(['loc', 'range', 'start', 'end', 'parent']);
const ACORN_OPTS = { ecmaVersion: 'latest', locations: true, ranges: true, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true };
const SUGGESTION = 'Enforce a finite byte cap (e.g. 64 KB) returning HTTP 413 both with Content-Length and for chunked requests without Content-Length.';

let _acorn;
let _stripTs;

function loadParsers() {
  if (_acorn === undefined) { try { _acorn = require('acorn'); } catch (err) { _acorn = err ? null : null; } }
  if (_stripTs === undefined) {
    try { const m = require('module'); _stripTs = typeof m.stripTypeScriptTypes === 'function' ? m.stripTypeScriptTypes : null; } catch (err) { _stripTs = err ? null : null; }
  }
  return { acorn: _acorn, stripTs: _stripTs };
}

function tryAcorn(acorn, code) {
  try { return { ok: true, ast: acorn.parse(code, { ...ACORN_OPTS, sourceType: 'module' }) }; } catch (modErr) {
    try { return { ok: true, ast: acorn.parse(code, { ...ACORN_OPTS, sourceType: 'script' }) }; } catch (scrErr) {
      return { ok: false, reason: (modErr && modErr.message) || (scrErr && scrErr.message) || 'syntax_error' };
    }
  }
}

function parseSourceAst(source, options) {
  if (typeof source !== 'string') return { ok: false, reason: 'source_not_string' };
  const { acorn, stripTs } = loadParsers();
  if (!acorn) return { ok: false, reason: 'parser_unavailable' };
  const direct = tryAcorn(acorn, source);
  if (direct.ok || !stripTs) return direct;
  try {
    const tsParsed = tryAcorn(acorn, stripTs(source, { mode: 'strip' }));
    return tsParsed.ok ? tsParsed : { ok: false, reason: tsParsed.reason };
  } catch (stripErr) {
    const reason = (options && options.filePath ? `parse_error:${options.filePath}` : (stripErr && stripErr.message)) || direct.reason;
    return { ok: false, reason };
  }
}

const lineOf = (n) => (n && n.loc && n.loc.start && n.loc.start.line) || 1;
const isFn = (n) => Boolean(n && (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression'));
const resolveFn = (n, map) => (isFn(n) ? n : (n && n.type === 'Identifier' ? map.get(n.name) || null : null));
const idName = (n) => (n && n.type === 'Identifier' ? n.name : null);
const memberProp = (n) => (n && n.type === 'MemberExpression' && !n.computed ? idName(n.property) : null);
const calleeTailName = (c) => idName(c) || memberProp(c);

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) walkAst(item, visit); return; }
  if (typeof node.type !== 'string' || visit(node) === false) return;
  for (const key of Object.keys(node)) {
    if (!SKIP_KEYS.has(key) && node[key] && typeof node[key] === 'object') walkAst(node[key], visit);
  }
}

function astMatches(root, predicate) {
  let hit = false;
  walkAst(root, (n) => {
    if (hit) return false;
    if (predicate(n)) { hit = true; return false; }
  });
  return hit;
}

function firstParamName(fn) {
  const p = fn && Array.isArray(fn.params) ? fn.params[0] : null;
  if (!p) return null;
  return idName(p) || (p.type === 'AssignmentPattern' ? idName(p.left) : null);
}

function isFiniteLimitOption(call) {
  if (!call || call.type !== 'CallExpression') return false;
  const recv = call.callee && call.callee.type === 'MemberExpression' ? idName(call.callee.object) : null;
  if (!BODY_PARSER_RECEIVERS.has(recv) || !BODY_PARSER_METHODS.has(memberProp(call.callee))) return false;
  const opt = call.arguments && call.arguments[0];
  if (!opt || opt.type !== 'ObjectExpression') return false;
  return opt.properties.some((p) => {
    if (!p || p.type !== 'Property' || !p.value) return false;
    const key = idName(p.key) || (p.key && p.key.value);
    if (key !== 'limit') return false;
    const v = p.value;
    if (v.type === 'Literal') {
      return (typeof v.value === 'number' && Number.isFinite(v.value) && v.value > 0)
        || (typeof v.value === 'string' && v.value.trim().length > 0 && v.value.trim().toLowerCase() !== 'infinity');
    }
    return v.type === 'Identifier' && v.name !== 'Infinity' && v.name !== 'undefined';
  });
}

function isRouteReceiver(obj) {
  if (!obj) return false;
  return ROUTE_RECEIVERS.has(idName(obj)) || (obj.type === 'CallExpression' && calleeTailName(obj.callee) === 'route');
}

function collectHandlers(ast) {
  const localFns = new Map();
  const handlers = [];
  const seen = new Set();
  const add = (fn, method, hasLimitMiddleware) => {
    if (!isFn(fn) || seen.has(fn)) return;
    seen.add(fn);
    handlers.push({ fn, method, reqParam: firstParamName(fn), hasLimitMiddleware: Boolean(hasLimitMiddleware) });
  };
  for (const s of ast.body || []) {
    if (s.type === 'FunctionDeclaration' && s.id) localFns.set(s.id.name, s);
    if (s.type === 'VariableDeclaration') {
      for (const d of s.declarations || []) { if (idName(d.id) && isFn(d.init)) localFns.set(d.id.name, d.init); }
    }
  }
  for (const s of ast.body || []) {
    if (s.type === 'ExportNamedDeclaration') {
      const d = s.declaration;
      if (d && d.type === 'FunctionDeclaration' && d.id && NEXT_METHODS.has(d.id.name)) add(d, d.id.name, false);
      if (d && d.type === 'VariableDeclaration') {
        for (const v of d.declarations || []) { if (NEXT_METHODS.has(idName(v.id))) add(resolveFn(v.init, localFns), v.id.name, false); }
      }
      for (const sp of s.specifiers || []) {
        if (sp.exported && NEXT_METHODS.has(sp.exported.name) && sp.local) add(localFns.get(sp.local.name), sp.exported.name, false);
      }
    } else if (s.type === 'ExportDefaultDeclaration') {
      const fn = resolveFn(s.declaration, localFns);
      if (fn && (fn.params.length >= 2 || firstParamName(fn) === 'req' || firstParamName(fn) === 'request')) add(fn, 'DEFAULT', false);
    }
  }
  walkAst(ast, (n) => {
    if (n.type !== 'CallExpression') return;
    const tail = calleeTailName(n.callee);
    if (n.callee.type === 'MemberExpression' && ROUTE_METHODS.has(tail) && isRouteReceiver(n.callee.object)) {
      const hasLimit = (n.arguments || []).some(isFiniteLimitOption);
      for (const arg of n.arguments || []) add(resolveFn(arg, localFns), tail.toUpperCase(), hasLimit);
    } else if (tail === 'createServer' && n.arguments[0]) {
      add(resolveFn(n.arguments[0], localFns), 'SERVER', false);
    }
  });
  return handlers;
}

function isContentLengthRead(node, reqParam) {
  if (!node || !reqParam) return false;
  if (node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression' && !node.callee.computed) {
    const arg0 = node.arguments && node.arguments[0];
    if (!arg0 || arg0.type !== 'Literal' || String(arg0.value).toLowerCase() !== 'content-length') return false;
    const prop = memberProp(node.callee);
    const obj = node.callee.object;
    if ((prop === 'get' || prop === 'header') && idName(obj) === reqParam) return true;
    if (prop === 'get' && memberProp(obj) === 'headers') {
      return idName(obj.object) === reqParam || Boolean(obj.object && obj.object.type === 'MemberExpression' && idName(obj.object.object) === reqParam);
    }
  }
  if (node.type === 'MemberExpression' && node.computed && node.property && node.property.type === 'Literal'
    && String(node.property.value).toLowerCase() === 'content-length') {
    return memberProp(node.object) === 'headers' && idName(node.object.object) === reqParam;
  }
  return false;
}

const exprUsesCL = (n, clVars, reqParam) => astMatches(n, (x) => isContentLengthRead(x, reqParam) || (x.type === 'Identifier' && clVars.has(x.name)));
const testComparesCL = (t, clVars, reqParam) => astMatches(t, (x) => x.type === 'BinaryExpression' && CMP_OPS.has(x.operator) && (exprUsesCL(x.left, clVars, reqParam) || exprUsesCL(x.right, clVars, reqParam)));
const branchRejects = (b) => Boolean(b && astMatches(b, (x) => x.type === 'ReturnStatement' || x.type === 'ThrowStatement' || (x.type === 'Literal' && x.value === 413)));

function hasContentLengthGuardBefore(fnBody, readNode, reqParam) {
  const clVars = new Set();
  walkAst(fnBody, (n) => {
    if (n.type === 'VariableDeclarator' && idName(n.id) && n.init && exprUsesCL(n.init, clVars, reqParam)) clVars.add(n.id.name);
  });
  return astMatches(fnBody, (n) => {
    if (n.type !== 'IfStatement' || !testComparesCL(n.test, clVars, reqParam)) return false;
    return (n.end < readNode.start && (branchRejects(n.consequent) || branchRejects(n.alternate)))
      || (n.start < readNode.start && readNode.end <= n.end);
  });
}

function dataCallbackHasByteCap(cbNode) {
  if (!cbNode) return false;
  const hasCmp = astMatches(cbNode, (n) => n.type === 'BinaryExpression' && CMP_OPS.has(n.operator));
  const hasAbort = astMatches(cbNode, (n) => n.type === 'ThrowStatement'
    || (n.type === 'Literal' && n.value === 413)
    || (n.type === 'CallExpression' && STREAM_ABORTS.has(calleeTailName(n.callee)))
    || (n.type === 'IfStatement' && astMatches(n.test, (x) => x.type === 'BinaryExpression' && CMP_OPS.has(x.operator)) && branchRejects(n.consequent)));
  return hasCmp && hasAbort;
}

function matchBodyReadCall(node, reqParam) {
  if (!node || node.type !== 'CallExpression') return null;
  const prop = memberProp(node.callee);
  const obj = prop ? node.callee.object : null;
  if (!prop || !obj) return null;
  const isReqObj = idName(obj) === reqParam
    || (memberProp(obj) === 'req' && idName(obj.object) === reqParam)
    || (obj.type === 'CallExpression' && calleeTailName(obj.callee) === 'clone' && idName(obj.callee.object) === reqParam);
  if (BODY_READ_METHODS.has(prop) && isReqObj) return { kind: 'body', call: `${reqParam}.${prop}()` };
  if ((prop === 'on' || prop === 'addListener') && idName(obj) === reqParam) {
    const ev = node.arguments && node.arguments[0];
    if (ev && ev.type === 'Literal' && ev.value === 'data') {
      return { kind: 'stream', call: `${reqParam}.${prop}('data', ...)`, cb: node.arguments[1] || null };
    }
  }
  return null;
}

const makeFinding = (node, method, call, options, isAuth) => ({
  ruleId: RULE_ID, severity: 'warning', standing: 'advisory',
  line: lineOf(node), method, call, filePath: options.filePath || null,
  isAuthenticatedRoute: isAuth,
  message: `Unbounded request body read via ${call} in ${method} handler without a size cap`,
  suggestion: SUGGESTION,
});

function scanHandler(handler, options, findings, visitedData) {
  const { fn, method, reqParam, hasLimitMiddleware } = handler;
  if (!reqParam || !fn.body) return;
  const isAuth = astMatches(fn.body, (n) => n.type === 'CallExpression' && AUTH_GUARDS.has(calleeTailName(n.callee)));
  if (options.publicOnly === true && isAuth) return;
  const usesBounded = astMatches(fn.body, (n) => n.type === 'CallExpression' && BOUNDED_HELPERS.has(calleeTailName(n.callee)));
  walkAst(fn.body, (n) => {
    if (n !== fn && isFn(n) && (n.params || []).some((p) => idName(p) === reqParam)) return false;
    const match = matchBodyReadCall(n, reqParam);
    if (!match) return;
    if (match.kind === 'stream') {
      visitedData.add(n);
      if (hasLimitMiddleware || dataCallbackHasByteCap(match.cb)) return;
    } else if (hasLimitMiddleware || usesBounded || hasContentLengthGuardBefore(fn.body, n, reqParam)) {
      return;
    }
    findings.push(makeFinding(n, method, match.call, options, isAuth));
  });
}

function analyzeUnboundedRequestBody(source, options = {}) {
  const parsed = parseSourceAst(source, options);
  if (!parsed.ok) return { status: 'not_checked', checked: false, unparsed: true, reason: parsed.reason, findings: [] };
  const findings = [];
  const visitedData = new Set();
  for (const handler of collectHandlers(parsed.ast)) scanHandler(handler, options, findings, visitedData);
  walkAst(parsed.ast, (n) => {
    if (visitedData.has(n)) return;
    for (const reqName of ['req', 'request']) {
      const match = matchBodyReadCall(n, reqName);
      if (match && match.kind === 'stream' && !dataCallbackHasByteCap(match.cb)) {
        findings.push(makeFinding(n, 'STREAM', match.call, options, false));
      }
    }
  });
  return { status: findings.length > 0 ? 'found' : 'clean', checked: true, unparsed: false, reason: null, findings };
}

module.exports = { RULE_ID, BODY_READ_METHODS, BOUNDED_HELPERS, analyzeUnboundedRequestBody };
