'use strict';
/**
 * AST security analyzer for unbounded request body reads on route handlers.
 * Advisory standing until proven on real third-party code (Doctrine 16).
 */
const { stripTypeScriptWithSourceMap, resolveOriginalLocation } = require('./ts-strip-sourcemap');

const RULE_ID = 'security:unbounded-request-body';
const NEXT_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE', 'ALL']);
const ROUTE_METHODS = new Set(['post', 'put', 'patch', 'delete', 'all']);
const ROUTE_REG_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'head', 'options', 'use']);
const ROUTE_RECEIVERS = new Set(['app', 'router', 'hono', 'fastify', 'server', 'api', 'route', 'routes']);
const BODY_READ_METHODS = new Set(['json', 'text', 'arrayBuffer', 'blob', 'formData', 'bytes']);
const BOUNDED_HELPERS = new Set(['readBodyWithLimit', 'readBoundedBody', 'readJsonWithLimit', 'parseJsonBodyWithLimit', 'readLimitedText', 'readLimitedBody', 'readLimitedJson', 'readRequestBodyWithLimit', 'readJsonBody', 'readJsonObject', 'assertBodyLimit', 'enforceBodyLimit']);
const BODY_LIMIT_GUARDS = new Set(['assertBodyLimit', 'enforceBodyLimit']);
const DEFAULT_REQ_PARAMS = new Set(['req', 'request', 'ctx', 'c']);
const DEFAULT_RES_PARAMS = new Set(['res', 'response']);
const AUTH_GUARDS = new Set(['requireAdmin', 'requireAdminAsync', 'requireAdminRoute', 'requireAdminRouteAsync', 'requireAuth', 'verifySession', 'getServerSession', 'authenticate', 'requireSession', 'assertAdmin', 'verifyAuth', 'checkAuth']);
const BODY_PARSER_RECEIVERS = new Set(['express', 'bodyParser']);
const BODY_PARSER_METHODS = new Set(['json', 'text', 'raw', 'urlencoded']);
const CMP_OPS = new Set(['>', '>=', '<', '<=']);
const STREAM_ABORTS = new Set(['destroy', 'pause', 'end', 'cancel', 'abort', 'reject']);
const CAP_NAME_RE = /(?:max|limit|cap|quota|threshold|budget)/i;
const SKIP_KEYS = new Set(['loc', 'range', 'start', 'end', 'parent']);
const ACORN_OPTS = { ecmaVersion: 'latest', locations: true, ranges: true, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true };
const SUGGESTION = 'Enforce a finite byte cap (e.g. 64 KB) returning HTTP 413 both with Content-Length and for chunked requests without Content-Length.';

let _acorn;

function loadAcorn() {
  if (_acorn === undefined) { try { _acorn = require('acorn'); } catch (err) { _acorn = err ? null : null; } }
  return _acorn;
}

function tryAcorn(acorn, code) {
  try { return { ok: true, ast: acorn.parse(code, { ...ACORN_OPTS, sourceType: 'module' }) }; } catch (modErr) {
    try { return { ok: true, ast: acorn.parse(code, { ...ACORN_OPTS, sourceType: 'script' }) }; } catch (scrErr) {
      return { ok: false, reason: (modErr && modErr.message) || (scrErr && scrErr.message) || 'syntax_error' };
    }
  }
}

function parseSourceAst(source, opts) {
  if (typeof source !== 'string') return { ok: false, reason: 'source_not_string' };
  const acorn = loadAcorn();
  if (!acorn) return { ok: false, reason: 'parser_unavailable' };
  const direct = tryAcorn(acorn, source);
  if (direct.ok) return { ...direct, sourceMap: null };
  const stripped = stripTypeScriptWithSourceMap(source);
  if (!stripped.ok) {
    if (stripped.reason === 'parser_unavailable') return direct;
    return { ok: false, reason: (opts && opts.filePath ? `parse_error:${opts.filePath}` : stripped.reason) || direct.reason };
  }
  const tsParsed = tryAcorn(acorn, stripped.code);
  return tsParsed.ok ? { ...tsParsed, sourceMap: stripped.sourceMap } : { ok: false, reason: tsParsed.reason };
}

const isFn = (n) => Boolean(n && (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression'));
const resolveFn = (n, map) => (isFn(n) ? n : (n && n.type === 'Identifier' ? map.get(n.name) || null : null));
const idName = (n) => (n && n.type === 'Identifier' ? n.name : null);
const memberProp = (n) => (n && n.type === 'MemberExpression' && !n.computed ? idName(n.property) : null);
const calleeTailName = (c) => idName(c) || memberProp(c);
const containsNode = (outer, inner) => Boolean(outer && inner && outer.start <= inner.start && inner.end <= outer.end);
const isLengthMember = (n) => Boolean(n && n.type === 'MemberExpression' && !n.computed && (idName(n.property) === 'length' || idName(n.property) === 'byteLength'));
const looksLikeCapName = (n) => { const nm = idName(n) || memberProp(n); return Boolean(nm && CAP_NAME_RE.test(nm)); };
const paramNameAt = (fn, idx) => { const p = fn && Array.isArray(fn.params) ? fn.params[idx] : null; return p ? (idName(p) || (p.type === 'AssignmentPattern' ? idName(p.left) : null)) : null; };
const fnShadowsName = (fn, name) => Boolean(fn && (fn.params || []).some((p) => patternHasName(p, name)));
const isRouteReceiver = (obj) => Boolean(obj && (ROUTE_RECEIVERS.has(idName(obj)) || (obj.type === 'CallExpression' && calleeTailName(obj.callee) === 'route')));
const isRouteRegCall = (n) => Boolean(n && n.type === 'CallExpression' && n.callee && n.callee.type === 'MemberExpression' && isRouteReceiver(n.callee.object) && ROUTE_REG_METHODS.has(calleeTailName(n.callee)));
function bodyHasAuthGuard(body) {
  let hit = false;
  walkAst(body, (n) => { if (hit || isFn(n) || isRouteRegCall(n)) return false; if (n.type === 'CallExpression' && AUTH_GUARDS.has(calleeTailName(n.callee))) { hit = true; return false; } });
  return hit;
}
const resolveCallback = (cb, scopeFns) => (cb ? resolveFn(cb.type === 'CallExpression' && memberProp(cb.callee) === 'bind' ? cb.callee.object : cb, scopeFns) : null);

function collectBlockFns(stmts, parentMap) {
  let map = parentMap;
  if (!Array.isArray(stmts)) return map;
  for (const s of stmts) {
    if (s && s.type === 'FunctionDeclaration' && s.id) { if (map === parentMap) map = new Map(parentMap); map.set(s.id.name, s); }
    else if (s && s.type === 'VariableDeclaration') {
      for (const d of s.declarations || []) { if (idName(d.id) && isFn(d.init)) { if (map === parentMap) map = new Map(parentMap); map.set(d.id.name, d.init); } }
    }
  }
  return map;
}

const nextBlockScope = (node, scopeFns) => (!scopeFns ? null : (node.type === 'Program' || node.type === 'BlockStatement' ? collectBlockFns(node.body, scopeFns) : (node.type === 'SwitchCase' ? collectBlockFns(node.consequent, scopeFns) : scopeFns)));

function walkAst(node, visit, scopeFns = null, inAuth = false) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) walkAst(item, visit, scopeFns, inAuth); return; }
  if (typeof node.type !== 'string') return;
  const nextScope = nextBlockScope(node, scopeFns);
  const res = visit(node, nextScope, inAuth);
  if (res === false) return;
  const nextAuth = res === 'auth' ? true : inAuth;
  for (const key of Object.keys(node)) {
    if (!SKIP_KEYS.has(key) && node[key] && typeof node[key] === 'object') walkAst(node[key], visit, nextScope, nextAuth);
  }
}

function astMatches(root, predicate) {
  let hit = false;
  walkAst(root, (n) => { if (hit) return false; if (predicate(n)) { hit = true; return false; } });
  return hit;
}

function patternHasName(pat, name) {
  if (!pat) return false;
  if (pat.type === 'Identifier') return pat.name === name;
  if (pat.type === 'AssignmentPattern') return patternHasName(pat.left, name);
  if (pat.type === 'RestElement') return patternHasName(pat.argument, name);
  if (pat.type === 'ArrayPattern') return (pat.elements || []).some((el) => patternHasName(el, name));
  return pat.type === 'ObjectPattern' && (pat.properties || []).some((p) => patternHasName(p.type === 'RestElement' ? p.argument : p.value, name));
}

function evalStaticNumber(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'number') return node.value;
  if (node.type === 'UnaryExpression' && (node.operator === '-' || node.operator === '+')) { const v = evalStaticNumber(node.argument); return v === null ? null : (node.operator === '-' ? -v : v); }
  if (node.type !== 'BinaryExpression') return null;
  const l = evalStaticNumber(node.left);
  const r = evalStaticNumber(node.right);
  if (l === null || r === null) return null;
  const ops = { '*': l * r, '+': l + r, '-': l - r, '/': r !== 0 ? l / r : null, '<<': l << r, '**': l ** r };
  return Object.prototype.hasOwnProperty.call(ops, node.operator) ? ops[node.operator] : null;
}

function isNonZeroCap(node) {
  if (!node) return false;
  const num = evalStaticNumber(node);
  if (num !== null) return Number.isFinite(num) && num > 0;
  return node.type !== 'Literal' && !(node.type === 'Identifier' && (node.name === 'Infinity' || node.name === 'NaN' || node.name === 'undefined'));
}

function isFiniteLimitOption(call) {
  if (!call || call.type !== 'CallExpression') return false;
  const recv = call.callee && call.callee.type === 'MemberExpression' ? idName(call.callee.object) : null;
  const opt = BODY_PARSER_RECEIVERS.has(recv) && BODY_PARSER_METHODS.has(memberProp(call.callee)) && call.arguments && call.arguments[0];
  if (!opt || opt.type !== 'ObjectExpression') return false;
  return opt.properties.some((p) => {
    if (!p || p.type !== 'Property' || p.computed || !p.value || (idName(p.key) || (p.key && p.key.value)) !== 'limit') return false;
    const v = p.value;
    const num = evalStaticNumber(v);
    if (num !== null) return Number.isFinite(num) && num > 0;
    if (v.type === 'Literal') { const s = typeof v.value === 'string' ? v.value.trim() : ''; return s.length > 0 && !s.startsWith('-') && !/^(?:infinity|nan|0+(?:\.0+)?\s*[a-z]*)$/i.test(s); }
    return v.type === 'Identifier' && v.name !== 'Infinity' && v.name !== 'NaN' && v.name !== 'undefined';
  });
}

function collectHandlers(ast, topFns) {
  const handlers = [];
  const seen = new Set();
  const add = (fn, method, hasLimit, hasAuth, scopeFns) => {
    if (!isFn(fn) || seen.has(fn)) return;
    seen.add(fn);
    handlers.push({ fn, method, reqParam: paramNameAt(fn, 0), hasLimitMiddleware: Boolean(hasLimit), hasAuthMiddleware: Boolean(hasAuth), scopeFns: scopeFns || topFns });
  };
  for (const s of ast.body || []) {
    if (s.type === 'ExportNamedDeclaration') {
      const d = s.declaration;
      if (d && d.type === 'FunctionDeclaration' && d.id && NEXT_METHODS.has(d.id.name)) add(d, d.id.name, false, false, topFns);
      if (d && d.type === 'VariableDeclaration') { for (const v of d.declarations || []) { if (NEXT_METHODS.has(idName(v.id))) add(resolveFn(v.init, topFns), v.id.name, false, false, topFns); } }
      for (const sp of s.specifiers || []) { if (sp.exported && NEXT_METHODS.has(sp.exported.name) && sp.local) add(topFns.get(sp.local.name), sp.exported.name, false, false, topFns); }
    } else if (s.type === 'ExportDefaultDeclaration') {
      const fn = resolveFn(s.declaration, topFns);
      if (fn && (DEFAULT_REQ_PARAMS.has(paramNameAt(fn, 0)) || DEFAULT_RES_PARAMS.has(paramNameAt(fn, 1)))) add(fn, 'DEFAULT', false, false, topFns);
    }
  }
  walkAst(ast, (n, curScope) => {
    if (n.type !== 'CallExpression') return;
    const tail = calleeTailName(n.callee);
    if (n.callee.type === 'MemberExpression' && ROUTE_METHODS.has(tail) && isRouteReceiver(n.callee.object)) {
      const args = n.arguments || [];
      const hasLimit = args.some(isFiniteLimitOption);
      const hasAuth = args.some((a) => AUTH_GUARDS.has(idName(a)) || (a && a.type === 'CallExpression' && AUTH_GUARDS.has(calleeTailName(a.callee))));
      for (const arg of args) { if (!AUTH_GUARDS.has(idName(arg))) add(resolveFn(arg, curScope), tail.toUpperCase(), hasLimit, hasAuth, curScope); }
    } else if (tail === 'createServer' && n.arguments[0]) add(resolveFn(n.arguments[0], curScope), 'SERVER', false, false, curScope);
  }, topFns);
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
    if (prop === 'get' && memberProp(obj) === 'headers') return idName(obj.object) === reqParam || Boolean(obj.object && obj.object.type === 'MemberExpression' && idName(obj.object.object) === reqParam);
  }
  return Boolean(node.type === 'MemberExpression' && node.computed && node.property && node.property.type === 'Literal'
    && String(node.property.value).toLowerCase() === 'content-length' && memberProp(node.object) === 'headers' && idName(node.object.object) === reqParam);
}

const exprUsesCL = (n, clVars, reqParam) => astMatches(n, (x) => isContentLengthRead(x, reqParam) || (x.type === 'Identifier' && clVars.has(x.name)));
const branchRejects = (b) => Boolean(b && astMatches(b, (x) => x.type === 'ReturnStatement' || x.type === 'ThrowStatement' || (x.type === 'Literal' && x.value === 413)));
const branchAbortsStream = (b) => Boolean(b && astMatches(b, (x) => x.type === 'ThrowStatement' || (x.type === 'Literal' && x.value === 413) || (x.type === 'CallExpression' && STREAM_ABORTS.has(calleeTailName(x.callee)))));

function classifyLogical(test, baseClassify, allowAndExceeds) {
  if (!test) return null;
  if (test.type === 'UnaryExpression' && test.operator === '!') { const inner = classifyLogical(test.argument, baseClassify, allowAndExceeds); return inner === 'exceeds' ? 'within' : (inner === 'within' ? 'exceeds' : null); }
  if (test.type === 'LogicalExpression') {
    const l = classifyLogical(test.left, baseClassify, allowAndExceeds);
    const r = classifyLogical(test.right, baseClassify, allowAndExceeds);
    if (test.operator === '||') return (l === 'exceeds' || r === 'exceeds') ? 'exceeds' : (l === 'within' && r === 'within' ? 'within' : null);
    if (test.operator === '&&') { if (l === 'within' || r === 'within') return 'within'; if ((l === 'exceeds' && allowAndExceeds(test.right)) || (r === 'exceeds' && allowAndExceeds(test.left))) return 'exceeds'; }
    return null;
  }
  return baseClassify(test);
}

const classifyCLTest = (test, clVars, reqParam) => classifyLogical(test, (n) => {
  if (n.type !== 'BinaryExpression' || !CMP_OPS.has(n.operator)) return null;
  const leftCL = exprUsesCL(n.left, clVars, reqParam);
  const rightCL = exprUsesCL(n.right, clVars, reqParam);
  if (leftCL && !rightCL && isNonZeroCap(n.right)) return (n.operator === '>' || n.operator === '>=') ? 'exceeds' : 'within';
  if (rightCL && !leftCL && isNonZeroCap(n.left)) return (n.operator === '<' || n.operator === '<=') ? 'exceeds' : 'within';
  return null;
}, (other) => exprUsesCL(other, clVars, reqParam));

function stmtCallsLimitGuard(stmt) {
  if (!stmt) return false;
  const isGuard = (e) => { const x = e && e.type === 'AwaitExpression' ? e.argument : e; return Boolean(x && x.type === 'CallExpression' && BODY_LIMIT_GUARDS.has(calleeTailName(x.callee))); };
  return stmt.type === 'ExpressionStatement' ? isGuard(stmt.expression) : (stmt.type === 'VariableDeclaration' && (stmt.declarations || []).some((d) => isGuard(d && d.init)));
}

function hasBodyGuardBefore(fnBody, readNode, reqParam) {
  const clVars = new Set();
  walkAst(fnBody, (n) => {
    if (n !== fnBody && isFn(n) && !containsNode(n, readNode)) return false;
    if (n.type === 'VariableDeclarator' && idName(n.id) && n.init && exprUsesCL(n.init, clVars, reqParam)) clVars.add(n.id.name);
  });
  let guarded = false;
  walkAst(fnBody, (n) => {
    if (guarded || (n !== fnBody && isFn(n) && !containsNode(n, readNode))) return false;
    if (n.type === 'BlockStatement' || n.type === 'SwitchCase') {
      if (!containsNode(n, readNode)) return false;
      for (const stmt of (n.type === 'BlockStatement' ? n.body : n.consequent) || []) {
        if (stmt.end >= readNode.start) continue;
        if (stmtCallsLimitGuard(stmt)) { guarded = true; return false; }
        if (stmt.type === 'IfStatement') {
          const kind = classifyCLTest(stmt.test, clVars, reqParam);
          if ((kind === 'exceeds' && branchRejects(stmt.consequent)) || (kind === 'within' && branchRejects(stmt.alternate))) { guarded = true; return false; }
        }
      }
    } else if ((n.type === 'IfStatement' || n.type === 'ConditionalExpression') && containsNode(n, readNode)) {
      const kind = classifyCLTest(n.test, clVars, reqParam);
      if ((kind === 'within' && containsNode(n.consequent, readNode)) || (kind === 'exceeds' && containsNode(n.alternate, readNode))) { guarded = true; return false; }
    }
  });
  return guarded;
}

function classifyStreamCmp(node) {
  if (!node || node.type !== 'BinaryExpression' || !CMP_OPS.has(node.operator)) return null;
  const { left, right, operator } = node;
  const leftNum = evalStaticNumber(left);
  const rightNum = evalStaticNumber(right);
  const isGt = operator === '>' || operator === '>=';
  if (leftNum !== null && rightNum !== null) return null;
  if (rightNum !== null) return isNonZeroCap(right) ? (isGt ? 'exceeds' : 'within') : null;
  if (leftNum !== null) return isNonZeroCap(left) ? (isGt ? 'within' : 'exceeds') : null;
  if (!isNonZeroCap(left) || !isNonZeroCap(right)) return null;
  return (!isLengthMember(left) && looksLikeCapName(left) && !looksLikeCapName(right)) ? (isGt ? 'within' : 'exceeds') : (isGt ? 'exceeds' : 'within');
}

const dataCallbackHasByteCap = (cbNode) => Boolean(cbNode && astMatches(cbNode, (n) => {
  if (n.type !== 'IfStatement' && n.type !== 'ConditionalExpression') return false;
  const kind = classifyLogical(n.test, classifyStreamCmp, () => true);
  return (kind === 'exceeds' && branchAbortsStream(n.consequent)) || (kind === 'within' && branchAbortsStream(n.alternate));
}));

function matchBodyReadCall(node, reqParam) {
  if (!node || node.type !== 'CallExpression') return null;
  const prop = memberProp(node.callee);
  const obj = prop ? node.callee.object : null;
  if (!prop || !obj) return null;
  const isReqObj = idName(obj) === reqParam || (memberProp(obj) === 'req' && idName(obj.object) === reqParam) || (obj.type === 'CallExpression' && calleeTailName(obj.callee) === 'clone' && idName(obj.callee.object) === reqParam);
  if (BODY_READ_METHODS.has(prop) && isReqObj) return { kind: 'body', call: `${reqParam}.${prop}()` };
  if ((prop === 'on' || prop === 'addListener') && idName(obj) === reqParam) {
    const ev = node.arguments && node.arguments[0];
    if (ev && ev.type === 'Literal' && ev.value === 'data') return { kind: 'stream', call: `${reqParam}.${prop}('data', ...)`, cb: node.arguments[1] || null };
  }
  return null;
}

const markSubtreeStreams = (root, visitedData) => walkAst(root, (n) => {
  const ev = n.type === 'CallExpression' && n.arguments && n.arguments[0];
  const prop = ev && memberProp(n.callee);
  if ((prop === 'on' || prop === 'addListener') && ev.type === 'Literal' && ev.value === 'data') visitedData.add(n);
});

const makeFinding = (node, method, call, opts, isAuth, sourceMap) => {
  const loc = resolveOriginalLocation(sourceMap, node && node.loc ? node.loc.start : null);
  return {
    ruleId: RULE_ID, severity: 'warning', standing: 'advisory', line: loc.line, column: loc.column, method, call,
    filePath: (opts && opts.filePath) || null, isAuthenticatedRoute: isAuth,
    message: `Unbounded request body read via ${call} in ${method} handler without a size cap`, suggestion: SUGGESTION,
  };
};

function scanHandler(handler, opts, findings, visitedData, sourceMap) {
  const { fn, method, reqParam, hasLimitMiddleware, hasAuthMiddleware, scopeFns } = handler;
  if (!fn.body) return;
  const isAuth = hasAuthMiddleware || bodyHasAuthGuard(fn.body);
  if (opts.publicOnly === true && isAuth) { markSubtreeStreams(fn.body, visitedData); return; }
  if (!reqParam) return;
  walkAst(fn.body, (n, curScope) => {
    if (n !== fn && isFn(n) && fnShadowsName(n, reqParam)) { markSubtreeStreams(n, visitedData); return false; }
    const match = matchBodyReadCall(n, reqParam);
    if (!match) return;
    if (match.kind === 'stream') {
      visitedData.add(n);
      if (hasLimitMiddleware || dataCallbackHasByteCap(resolveCallback(match.cb, curScope))) return;
    } else if (hasLimitMiddleware || hasBodyGuardBefore(fn.body, n, reqParam)) return;
    findings.push(makeFinding(n, method, match.call, opts, isAuth, sourceMap));
  }, scopeFns);
}

function analyzeUnboundedRequestBody(source, options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof source !== 'string') return { status: 'not_checked', checked: false, unparsed: true, reason: 'source_not_string', findings: [] };
  const parsed = parseSourceAst(source, opts);
  if (!parsed.ok) return { status: 'not_checked', checked: false, unparsed: true, reason: parsed.reason, findings: [] };
  const findings = [];
  const visitedData = new Set();
  const topFns = collectBlockFns(parsed.ast.body, new Map());
  for (const handler of collectHandlers(parsed.ast, topFns)) scanHandler(handler, opts, findings, visitedData, parsed.sourceMap);
  walkAst(parsed.ast, (n, curScope, inAuth) => {
    const isAuthFn = isFn(n) && n.body && bodyHasAuthGuard(n.body);
    if (isAuthFn && opts.publicOnly === true) return false;
    if (!visitedData.has(n)) {
      for (const reqName of ['req', 'request']) {
        const match = matchBodyReadCall(n, reqName);
        if (match && match.kind === 'stream') {
          visitedData.add(n);
          if (!dataCallbackHasByteCap(resolveCallback(match.cb, curScope))) findings.push(makeFinding(n, 'STREAM', match.call, opts, inAuth || Boolean(isAuthFn), parsed.sourceMap));
          break;
        }
      }
    }
    return isAuthFn ? 'auth' : undefined;
  }, topFns, false);
  return { status: findings.length > 0 ? 'found' : 'clean', checked: true, unparsed: false, reason: null, findings };
}

module.exports = { RULE_ID, BODY_READ_METHODS, BOUNDED_HELPERS, analyzeUnboundedRequestBody };
