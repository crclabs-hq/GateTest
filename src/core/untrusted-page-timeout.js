'use strict';

/**
 * AST-based reliability analyzer for unbounded Playwright/Puppeteer page calls (GT-F.146).
 * Detects `page.evaluate`, `locator(...).textContent()`, `page.goto()`, and similar browser
 * calls lacking per-call timeouts or overall job deadlines, plus `timeout: 0` / `setDefaultTimeout(0)`.
 */

const path = require('path');
const { stripTypeScriptWithSourceMap, resolveOriginalLocation } = require('./ts-strip-sourcemap');

const words = (s) => new Set(s.split(' '));
const JS_EXTS = words('.js .mjs .cjs'), TS_EXTS = words('.ts .mts .cts');
const PAGE_NAMES = words('page frame mainframe popup targetpage childpage');
const CONTEXT_NAMES = words('context browsercontext ctx');
const PAGE_FACTORIES = words('newPage mainFrame frame contentFrame opener');
const CONTEXT_FACTORIES = words('newContext context');
const LOCATOR_FACTORIES = words('locator getByRole getByText getByTestId getByLabel getByPlaceholder getByAltText getByTitle frameLocator');
const LOCATOR_CHAIN = new Set(['first', 'last', 'nth', 'filter', 'and', 'or', ...LOCATOR_FACTORIES]);
const EVAL_METHODS = words('evaluate evaluateHandle evaluateAll $eval $$eval');
const LOCATOR_ACTIONS = words('textContent innerText innerHTML waitFor click dblclick fill hover boundingBox allTextContents allInnerTexts getAttribute inputValue isVisible screenshot scrollIntoViewIfNeeded selectOption check uncheck press type focus');
const PAGE_ACTIONS = words('content screenshot goto waitForSelector waitForLoadState waitForNavigation waitForURL waitForFunction waitForEvent textContent innerText innerHTML click fill pdf reload goBack goForward setContent');
const NAV_METHODS = words('goto reload goBack goForward waitForNavigation waitForURL waitForLoadState');
const TIMEOUT_SETTERS = words('setDefaultTimeout setDefaultNavigationTimeout');
const SCOPE_TYPES = words('BlockStatement FunctionDeclaration FunctionExpression ArrowFunctionExpression');
const FN_TYPES = words('FunctionDeclaration FunctionExpression ArrowFunctionExpression');
const TIMER_RE = /timeout|deadline|timer|abort|cancel|delay|sleep|cutoff|budget/i;
const WRAPPER_RE = /timeout|deadline/i;
const CANCEL_RE = /abort|close|reject|cancel|kill|destroy|terminate/i;
const UNKNOWN = Symbol('unknown');
const BIN_OPS = { '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b, '/': (a, b) => a / b };
const NUM_PROPS = { POSITIVE_INFINITY: Infinity, NEGATIVE_INFINITY: -Infinity, NaN };
const ACORN_OPTS = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true };

let _acorn;

function parseWithAcorn(code, ext) {
  if (_acorn === undefined) { try { _acorn = require('acorn'); } catch { _acorn = null; } }
  if (!_acorn) return { ok: false, reason: 'parser_unavailable' };
  try { return { ok: true, ast: _acorn.parse(code, { ...ACORN_OPTS, sourceType: ext === '.cjs' ? 'script' : 'module' }) }; } catch {
    try { return { ok: true, ast: _acorn.parse(code, { ...ACORN_OPTS, sourceType: 'script' }) }; } catch { return { ok: false, reason: 'parse_error' }; }
  }
}

function parseSource(source, filePath) {
  if (typeof source !== 'string') return { ok: false, reason: 'invalid_source' };
  const ext = path.extname(String(filePath || '')).toLowerCase();
  const tryStrip = () => {
    const stripped = stripTypeScriptWithSourceMap(source);
    if (!stripped.ok) return stripped;
    const parsed = parseWithAcorn(stripped.code, '.mjs');
    return parsed.ok ? { ...parsed, sourceMap: stripped.sourceMap } : parsed;
  };
  if (TS_EXTS.has(ext)) return tryStrip();
  if (JS_EXTS.has(ext) || !ext) {
    const p = parseWithAcorn(source, ext);
    if (p.ok) return { ...p, sourceMap: null };
    return ext ? p : tryStrip();
  }
  return { ok: false, reason: 'unsupported_language' };
}

const unwrap = (n) => { let c = n; while (c && (c.type === 'ChainExpression' || c.type === 'ParenthesizedExpression')) c = c.expression; return c; };
const propName = (n) => (!n ? null : n.type === 'Identifier' ? n.name : (n.type === 'Literal' && typeof n.value === 'string' ? n.value : null));
const memberProp = (n) => (!n || n.type !== 'MemberExpression' ? null : n.computed ? (n.property && n.property.type === 'Literal' && typeof n.property.value === 'string' ? n.property.value : null) : propName(n.property));
const calleeName = (n) => { const c = unwrap(n && n.callee); return c && c.type === 'Identifier' ? c.name : memberProp(c); };
const classifyTimeoutValue = (v) => (v === UNKNOWN ? 'dynamic' : v === undefined ? 'none' : (typeof v === 'number' && Number.isFinite(v) && v > 0 ? 'finite' : 'infinite'));
const isTimeoutWrapper = (n) => { const nm = calleeName(n); return Boolean(nm && WRAPPER_RE.test(nm) && !TIMEOUT_SETTERS.has(nm) && nm !== 'waitForTimeout'); };

function eachChild(node, fn) {
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    const val = node[key];
    if (Array.isArray(val)) { for (const item of val) if (item && typeof item === 'object' && item.type) fn(item); }
    else if (val && typeof val === 'object' && val.type) fn(val);
  }
}
function subtreeMatches(node, predicate) {
  if (!node || typeof node !== 'object') return false;
  if (predicate(node)) return true;
  let found = false;
  eachChild(node, (child) => { if (!found && subtreeMatches(child, predicate)) found = true; });
  return found;
}
const createScope = (parent) => ({
  parent: parent || null,
  consts: new Map(), objects: new Map(), pages: new Set(), locators: new Set(), contexts: new Set(),
  hasDefaultTimeout: parent ? parent.hasDefaultTimeout : false,
  hasNavDefaultTimeout: parent ? parent.hasNavDefaultTimeout : false,
  hasJobDeadline: parent ? parent.hasJobDeadline : false,
});
const lookupMap = (scope, field, name) => { for (let s = scope; s; s = s.parent) if (s[field].has(name)) return s[field].get(name); return UNKNOWN; };
const lookupSet = (scope, field, name) => { for (let s = scope; s; s = s.parent) if (s[field].has(name)) return true; return false; };

function evalNumeric(raw, scope) {
  const node = unwrap(raw);
  if (!node) return undefined;
  if (node.type === 'Literal') return node.value;
  if (node.type === 'Identifier') return node.name === 'Infinity' ? Infinity : node.name === 'NaN' ? NaN : node.name === 'undefined' ? undefined : lookupMap(scope, 'consts', node.name);
  if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && node.object.name === 'Number') {
    const p = memberProp(node);
    return p && Object.prototype.hasOwnProperty.call(NUM_PROPS, p) ? NUM_PROPS[p] : UNKNOWN;
  }
  if (node.type === 'UnaryExpression') {
    if (node.operator === 'void') return undefined;
    const v = evalNumeric(node.argument, scope);
    return typeof v === 'number' ? (node.operator === '-' ? -v : node.operator === '+' ? +v : UNKNOWN) : UNKNOWN;
  }
  if (node.type === 'BinaryExpression' && BIN_OPS[node.operator]) {
    const l = evalNumeric(node.left, scope);
    const r = evalNumeric(node.right, scope);
    return typeof l === 'number' && typeof r === 'number' ? BIN_OPS[node.operator](l, r) : UNKNOWN;
  }
  return UNKNOWN;
}

function inspectTimeoutOption(args, scope) {
  for (const rawArg of args || []) {
    const arg = unwrap(rawArg);
    const obj = arg && arg.type === 'ObjectExpression' ? arg : (arg && arg.type === 'Identifier' ? lookupMap(scope, 'objects', arg.name) : null);
    if (!obj || obj === UNKNOWN || obj.type !== 'ObjectExpression') continue;
    for (const prop of obj.properties || []) {
      if (prop.type === 'Property' && !prop.computed && propName(prop.key) === 'timeout') return classifyTimeoutValue(evalNumeric(prop.value, scope));
    }
  }
  return 'none';
}

function isNamedReceiver(raw, scope, names, factories, field) {
  const node = unwrap(raw);
  if (!node) return false;
  if (node.type === 'Identifier') return names.has(node.name.toLowerCase()) || lookupSet(scope, field, node.name);
  if (node.type === 'MemberExpression') { const p = memberProp(node); return Boolean(p && names.has(p.toLowerCase())); }
  if (node.type === 'CallExpression') { const c = unwrap(node.callee); return Boolean(c && c.type === 'MemberExpression' && factories.has(memberProp(c))); }
  return false;
}

function isLocatorExpr(raw, scope) {
  const node = unwrap(raw);
  if (!node) return false;
  if (node.type === 'Identifier') return lookupSet(scope, 'locators', node.name);
  if (node.type !== 'CallExpression') return false;
  const c = unwrap(node.callee);
  if (c && c.type === 'Identifier' && LOCATOR_FACTORIES.has(c.name)) return true;
  if (!c || c.type !== 'MemberExpression') return false;
  const m = memberProp(c);
  if (LOCATOR_FACTORIES.has(m) && (isNamedReceiver(c.object, scope, PAGE_NAMES, PAGE_FACTORIES, 'pages') || isLocatorExpr(c.object, scope))) return true;
  return LOCATOR_CHAIN.has(m) && isLocatorExpr(c.object, scope);
}

function classifyReceiver(obj, scope) {
  if (isLocatorExpr(obj, scope)) return 'locator';
  if (isNamedReceiver(obj, scope, PAGE_NAMES, PAGE_FACTORIES, 'pages')) return 'page';
  return isNamedReceiver(obj, scope, CONTEXT_NAMES, CONTEXT_FACTORIES, 'contexts') ? 'context' : null;
}

function isTimerExpr(raw) {
  const node = unwrap(raw);
  if (!node) return false;
  if (node.type === 'Identifier') return TIMER_RE.test(node.name);
  if (node.type === 'CallExpression') { const n = calleeName(node); return Boolean(n && (n === 'setTimeout' || TIMER_RE.test(n))); }
  return node.type === 'NewExpression' && subtreeMatches(node, (n) => n.type === 'Identifier' && (n.name === 'setTimeout' || TIMER_RE.test(n.name)));
}

function isRaceWithTimer(callNode, childPredicate) {
  const c = unwrap(callNode.callee);
  if (!c || c.type !== 'MemberExpression' || c.object.type !== 'Identifier' || c.object.name !== 'Promise' || memberProp(c) !== 'race') return false;
  const arr = callNode.arguments && unwrap(callNode.arguments[0]);
  if (!arr || arr.type !== 'ArrayExpression' || arr.elements.length < 2) return false;
  let hasTarget = false;
  let hasTimer = false;
  for (const el of arr.elements) {
    if (el && childPredicate(el)) hasTarget = true;
    else if (isTimerExpr(el)) hasTimer = true;
  }
  return hasTarget && hasTimer;
}

function isBounded(callNode, ancestors) {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const anc = ancestors[i];
    if (anc.type === 'CallExpression' && (isTimeoutWrapper(anc) || isRaceWithTimer(anc, (el) => el === callNode || subtreeMatches(el, (n) => n === callNode)))) return true;
    if (FN_TYPES.has(anc.type) && !(ancestors[i - 1] && ancestors[i - 1].type === 'CallExpression' && isTimeoutWrapper(ancestors[i - 1]))) break;
  }
  const decl = ancestors[ancestors.length - 1];
  if (!decl || decl.type !== 'VariableDeclarator' || decl.init !== callNode || !decl.id || decl.id.type !== 'Identifier') return false;
  const varName = decl.id.name;
  for (let i = ancestors.length - 2; i >= 0; i -= 1) {
    const blk = ancestors[i];
    if (blk.type === 'BlockStatement' || blk.type === 'Program') {
      return subtreeMatches(blk, (n) => n.type === 'CallExpression' && (
        isRaceWithTimer(n, (el) => el.type === 'Identifier' && el.name === varName)
        || (isTimeoutWrapper(n) && n.arguments.some((a) => a.type === 'Identifier' && a.name === varName))
      ));
    }
  }
  return false;
}

function recordDeclarator(decl, scope) {
  if (!decl.id || decl.id.type !== 'Identifier' || !decl.init) return;
  const init = decl.init.type === 'AwaitExpression' ? unwrap(decl.init.argument) : unwrap(decl.init);
  if (!init) return;
  const num = evalNumeric(init, scope);
  if (num !== UNKNOWN) scope.consts.set(decl.id.name, num);
  if (init.type === 'ObjectExpression') scope.objects.set(decl.id.name, init);
  if (isLocatorExpr(init, scope)) scope.locators.add(decl.id.name);
  else if (isNamedReceiver(init, scope, PAGE_NAMES, PAGE_FACTORIES, 'pages')) scope.pages.add(decl.id.name);
  else if (isNamedReceiver(init, scope, CONTEXT_NAMES, CONTEXT_FACTORIES, 'contexts')) scope.contexts.add(decl.id.name);
}

function updateJobDeadline(node, scope) {
  const c = unwrap(node.callee);
  if (c && c.type === 'MemberExpression' && c.object.type === 'Identifier' && c.object.name === 'AbortSignal' && memberProp(c) === 'timeout') {
    const st = classifyTimeoutValue(evalNumeric(node.arguments[0], scope));
    if (st === 'finite' || st === 'dynamic') scope.hasJobDeadline = true;
    return;
  }
  if (calleeName(node) === 'setTimeout' && node.arguments.length >= 2) {
    const st = classifyTimeoutValue(evalNumeric(node.arguments[1], scope));
    if ((st === 'finite' || st === 'dynamic') && subtreeMatches(node.arguments[0], (n) => n.type === 'Identifier' && CANCEL_RE.test(n.name))) scope.hasJobDeadline = true;
  }
}

function inspectCall(node, scope, ancestors, findings, filePath) {
  updateJobDeadline(node, scope);
  const c = unwrap(node.callee);
  const method = c && c.type === 'MemberExpression' ? memberProp(c) : null;
  const receiver = method ? classifyReceiver(c.object, scope) : null;
  if (!receiver) return;
  const loc = node.loc ? node.loc.start : { line: 1, column: 0 };
  const push = (ruleId, message) => findings.push({ ruleId, severity: 'high', line: loc.line, column: loc.column, method, message, filePath });
  if (TIMEOUT_SETTERS.has(method)) {
    const st = node.arguments.length > 0 ? classifyTimeoutValue(evalNumeric(node.arguments[0], scope)) : 'infinite';
    if (st === 'infinite' || st === 'none') {
      scope.hasDefaultTimeout = false;
      scope.hasNavDefaultTimeout = false;
      push('reliability:untrusted-page-infinite-timeout', `${method} disables timeout (0 or non-finite value) on untrusted page.`);
    } else {
      scope.hasNavDefaultTimeout = true;
      if (method === 'setDefaultTimeout') scope.hasDefaultTimeout = true;
    }
    return;
  }
  if (EVAL_METHODS.has(method) && (receiver === 'page' || receiver === 'locator')) {
    if (!isBounded(node, ancestors) && !scope.hasJobDeadline) push('reliability:untrusted-page-eval-no-deadline', `Unbounded ${method}() on untrusted page without Promise.race, timeout wrapper, or job deadline.`);
    return;
  }
  if (!((receiver === 'locator' && LOCATOR_ACTIONS.has(method)) || (receiver === 'page' && PAGE_ACTIONS.has(method)))) return;
  const opt = inspectTimeoutOption(node.arguments, scope);
  if (opt === 'infinite') { push('reliability:untrusted-page-infinite-timeout', `Explicit infinite or zero timeout on ${method}() disables untrusted page deadline.`); return; }
  if (opt === 'finite' || opt === 'dynamic') return;
  const hasDefault = NAV_METHODS.has(method) ? scope.hasNavDefaultTimeout : scope.hasDefaultTimeout;
  if (!hasDefault && !isBounded(node, ancestors) && !scope.hasJobDeadline) push('reliability:untrusted-page-no-timeout', `Unbounded ${method}() on untrusted page without per-call timeout, default timeout, or job deadline.`);
}
function walkAst(node, scope, ancestors, findings, filePath) {
  const nextScope = SCOPE_TYPES.has(node.type) ? createScope(scope) : scope;
  if (node.type === 'VariableDeclarator') recordDeclarator(node, nextScope);
  if (node.type === 'CallExpression') inspectCall(node, nextScope, ancestors, findings, filePath);
  ancestors.push(node);
  eachChild(node, (child) => walkAst(child, nextScope, ancestors, findings, filePath));
  ancestors.pop();
}
function analyzeUntrustedPageTimeouts(source, options = {}) {
  const filePath = options.filePath || null;
  const parsed = parseSource(source, filePath);
  if (!parsed.ok) return { status: 'not_checked', checked: false, unparsed: true, reason: parsed.reason, findings: [] };
  const findings = [];
  walkAst(parsed.ast, createScope(null), [], findings, filePath);
  for (const f of findings) {
    const loc = resolveOriginalLocation(parsed.sourceMap, f);
    f.line = loc.line;
    f.column = loc.column;
  }
  return { status: findings.length > 0 ? 'blocked' : 'passed', checked: true, unparsed: false, reason: null, findings };
}

module.exports = { analyzeUntrustedPageTimeouts };
