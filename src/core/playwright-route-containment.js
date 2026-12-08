'use strict';

/**
 * AST security analyzer for Playwright/Puppeteer route-only network containment (GT-F.145).
 * Request interception (`page.route`, `context.route`, `setRequestInterception(true)` + `abort()`)
 * misses sendBeacon, WebSocket, prefetch links, and WebRTC/STUN UDP.
 * Quiet only with kernel/offline isolation (`offline: true`, `setOffline(true)`, `unshare`,
 * `ip netns`, `network: 'none'`) OR an egress proxy plus `RTCPeerConnection` removed in
 * `addInitScript` / `evaluateOnNewDocument`. Never accepts `--force-webrtc-ip-handling-policy`.
 */

const path = require('path');
const { stripTypeScriptWithSourceMap, resolveOriginalLocation } = require('./ts-strip-sourcemap');

const RULE_ID = 'security:playwright-route-sole-containment';
const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '']);
const TS_EXTS = new Set(['.ts', '.mts', '.cts', '.tsx']);
const FN_TYPES = new Set(['FunctionExpression', 'ArrowFunctionExpression', 'FunctionDeclaration']);
const RTC_GLOBALS = new Set(['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection']);
const BROWSER_OPT_CALLS = new Set(['launch', 'launchPersistentContext', 'launchServer', 'newContext', 'newPage', 'createContext', 'createIncognitoBrowserContext', 'createBrowserContext']);
const INIT_SCRIPT_CALLS = new Set(['addInitScript', 'evaluateOnNewDocument']);
const EXEC_CALLS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']);
const ABORT_CTRL_NAMES = new Set(['controller', 'abortController', 'ac', 'ctrl']);

let _acorn;
const loadAcorn = () => { if (_acorn === undefined) { try { _acorn = require('acorn'); } catch { _acorn = null; } } return _acorn; };

function tryAcorn(acorn, src, isCjs) {
  const opts = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true };
  for (const sourceType of isCjs ? ['script'] : ['module', 'script']) {
    try { return acorn.parse(src, { ...opts, sourceType }); } catch { /* error-ok: retry alternate sourceType */ }
  }
  return null;
}

function parseAst(source, filePath) {
  if (typeof source !== 'string') return { ok: false, reason: 'invalid_source' };
  const acorn = loadAcorn();
  if (!acorn) return { ok: false, reason: 'parser_unavailable' };
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (!JS_EXTS.has(ext) && !TS_EXTS.has(ext)) return { ok: false, reason: 'unsupported_language' };
  let src = source;
  let sourceMap = null;
  if (TS_EXTS.has(ext)) {
    const stripped = stripTypeScriptWithSourceMap(source);
    if (!stripped.ok) return { ok: false, reason: stripped.reason };
    src = stripped.code;
    sourceMap = stripped.sourceMap;
  }
  const program = tryAcorn(acorn, src, ext === '.cjs');
  if (program) return { ok: true, program, sourceMap };
  if (ext === '') {
    const stripped = stripTypeScriptWithSourceMap(source);
    if (stripped.ok) {
      const tsProg = tryAcorn(acorn, stripped.code, false);
      if (tsProg) return { ok: true, program: tsProg, sourceMap: stripped.sourceMap };
    }
  }
  return { ok: false, reason: 'parse_error' };
}

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) walk(item, visit); return; }
  if (visit(node) === false) return;
  for (const k of Object.keys(node)) {
    if (k !== 'loc' && k !== 'start' && k !== 'end' && node[k] && typeof node[k] === 'object') walk(node[k], visit);
  }
}

function propName(n) {
  const key = n && (n.type === 'MemberExpression' ? n.property : (n.type === 'Property' ? n.key : null));
  if (!key) return null;
  if (!n.computed && key.type === 'Identifier') return key.name;
  return key.type === 'Literal' && typeof key.value === 'string' ? key.value : null;
}

function calleeLabel(c) {
  if (!c) return '';
  if (c.type === 'Identifier') return c.name;
  if (c.type !== 'MemberExpression') return '';
  const p = propName(c); const l = calleeLabel(c.object);
  return p ? (l ? `${l}.${p}` : p) : l;
}

function stringValue(n) {
  if (!n) return null;
  if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
  if (n.type === 'TemplateLiteral' && n.expressions.length === 0) return n.quasis.map((q) => q.value.cooked ?? q.value.raw).join('');
  return null;
}

function isNonEmptyValue(n) {
  if (!n) return false;
  if (n.type === 'Literal') return n.value !== null && n.value !== false && n.value !== '';
  if (n.type === 'Identifier') return n.name !== 'undefined';
  if (n.type === 'TemplateLiteral') return n.expressions.length > 0 || n.quasis.some((q) => q.value.raw.length > 0);
  return true;
}

const getProp = (obj, name) => (obj && obj.type === 'ObjectExpression'
  ? (obj.properties.find((p) => p.type === 'Property' && propName(p) === name)?.value ?? null) : null);

function collectBindings(program) {
  const map = new Map();
  walk(program, (n) => {
    if (n.type === 'FunctionDeclaration' && n.id) map.set(n.id.name, n);
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.init) map.set(n.id.name, n.init);
  });
  return map;
}

function resolveExpr(node, bindings) {
  let cur = node;
  for (let i = 0; i < 3 && cur && cur.type === 'Identifier' && bindings.has(cur.name); i += 1) cur = bindings.get(cur.name);
  return cur;
}

function handlerCallsAbort(arg, bindings) {
  const fn = resolveExpr(arg, bindings);
  if (!fn || !FN_TYPES.has(fn.type)) return false;
  const first = fn.params[0]?.type === 'AssignmentPattern' ? fn.params[0].left : fn.params[0];
  const paramName = first?.type === 'Identifier' ? first.name : null;
  const destructName = first?.type === 'ObjectPattern'
    ? (first.properties.find((p) => p.type === 'Property' && propName(p) === 'abort' && p.value.type === 'Identifier')?.value.name ?? null) : null;
  let found = false;
  walk(fn.body, (n) => {
    if (found || n.type !== 'CallExpression') return;
    if (destructName && n.callee.type === 'Identifier' && n.callee.name === destructName) { found = true; return; }
    if (n.callee.type === 'MemberExpression' && propName(n.callee) === 'abort') {
      const obj = n.callee.object;
      if (paramName) { if (obj.type === 'Identifier' && obj.name === paramName) found = true; }
      else if (!(obj.type === 'Identifier' && ABORT_CTRL_NAMES.has(obj.name))) found = true;
    }
  });
  return found;
}

const isRtcTarget = (n) => Boolean(n && ((n.type === 'Identifier' && RTC_GLOBALS.has(n.name)) || (n.type === 'MemberExpression' && RTC_GLOBALS.has(propName(n)))));
const isDisablingRhs = (rhs) => Boolean(rhs && (
  (rhs.type === 'Literal' && (rhs.value === null || rhs.value === false))
  || (rhs.type === 'Identifier' && rhs.name === 'undefined')
  || (rhs.type === 'UnaryExpression' && rhs.operator === 'void')
  || rhs.type === 'FunctionExpression' || rhs.type === 'ArrowFunctionExpression'
));

function astDisablesRtc(root) {
  let disabled = false;
  walk(root, (n) => {
    if (disabled) return false;
    if (n.type === 'UnaryExpression' && n.operator === 'delete' && isRtcTarget(n.argument)) { disabled = true; return false; }
    if (n.type === 'AssignmentExpression' && isRtcTarget(n.left) && isDisablingRhs(n.right)) { disabled = true; return false; }
    if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression') {
      const label = calleeLabel(n.callee);
      const key = stringValue(n.arguments[1]);
      if (label === 'Reflect.deleteProperty' && key && RTC_GLOBALS.has(key)) { disabled = true; return false; }
      if (label === 'Object.defineProperty' && key && RTC_GLOBALS.has(key)) {
        const val = getProp(n.arguments[2], 'value');
        if (!val || isDisablingRhs(val)) { disabled = true; return false; }
      }
    }
  });
  return disabled;
}

function inspectInitScript(callNode, bindings) {
  const arg = resolveExpr(callNode.arguments[0], bindings);
  if (!arg) return false;
  if (FN_TYPES.has(arg.type)) return astDisablesRtc(arg.body);
  const inline = stringValue(arg) ?? (arg.type === 'ObjectExpression' ? stringValue(getProp(arg, 'content')) : null);
  if (!inline) return false;
  const parsed = parseAst(inline, '');
  return parsed.ok && astDisablesRtc(parsed.program);
}

function inspectArgsArray(arrNode, state) {
  if (!arrNode || arrNode.type !== 'ArrayExpression') return;
  const items = arrNode.elements.map((el) => stringValue(el)).filter((s) => s !== null);
  for (let i = 0; i < items.length; i += 1) {
    const a = items[i];
    if (a.startsWith('--proxy-server=') && a.slice(15).trim().length > 0) state.hasEgressProxy = true;
    else if (a === '--network=none' || a === '--net=none' || ((a === '--network' || a === '--net') && items[i + 1] === 'none')) state.hasNetNs = true;
    else if (a.startsWith('--force-webrtc-ip-handling-policy')) state.rejectedGuards.add('--force-webrtc-ip-handling-policy');
  }
}

function inspectBrowserOptions(optsNode, bindings, state, isBrowserOpt) {
  const obj = resolveExpr(optsNode, bindings);
  if (!obj || obj.type !== 'ObjectExpression') return;
  const proxy = resolveExpr(getProp(obj, 'proxy'), bindings);
  if (isBrowserOpt && proxy) {
    if (proxy.type === 'ObjectExpression') { if (isNonEmptyValue(resolveExpr(getProp(proxy, 'server'), bindings))) state.hasEgressProxy = true; }
    else if (isNonEmptyValue(proxy)) state.hasEgressProxy = true;
  }
  if (isNonEmptyValue(resolveExpr(getProp(obj, 'egressProxy'), bindings))) state.hasEgressProxy = true;
  const offline = getProp(obj, 'offline');
  if (isBrowserOpt && offline?.type === 'Literal' && offline.value === true) state.hasOffline = true;
  const net = stringValue(getProp(obj, 'network')) ?? stringValue(getProp(obj, 'NetworkMode'));
  if (net === 'none') state.hasNetNs = true;
  inspectArgsArray(resolveExpr(getProp(obj, 'args'), bindings), state);
}

function inspectNetNsCall(callNode, bindings, state) {
  const method = callNode.callee.type === 'Identifier' ? callNode.callee.name : propName(callNode.callee);
  if (!EXEC_CALLS.has(method)) return;
  const cmd = stringValue(resolveExpr(callNode.arguments[0], bindings));
  if (!cmd) return;
  const argsNode = resolveExpr(callNode.arguments[1], bindings);
  const args = argsNode?.type === 'ArrayExpression' ? argsNode.elements.map((e) => stringValue(e)).filter((s) => s !== null) : [];
  const tokens = args.length > 0 ? [cmd, ...args] : cmd.trim().split(/\s+/);
  const base = path.basename(tokens[0] || '');
  const hasNetFlag = tokens.some((t, i) => t === '--network=none' || t === '--net=none' || ((t === '--network' || t === '--net') && tokens[i + 1] === 'none'));
  if (base === 'unshare' && tokens.some((t) => t === '-n' || t === '--net' || t.startsWith('--net=') || (t.startsWith('-') && !t.startsWith('--') && t.includes('n')))) state.hasNetNs = true;
  else if ((base === 'ip' && tokens.includes('netns')) || hasNetFlag) state.hasNetNs = true;
}

function buildMessage(site, state) {
  const parts = [`${site.call}() request interception alone does not contain untrusted pages: sendBeacon, WebSocket, prefetch links, and WebRTC/STUN UDP bypass route interception.`];
  if (state.hasEgressProxy && !state.hasRtcDisabled) parts.push('An egress proxy alone still leaks WebRTC/STUN UDP unless RTCPeerConnection is removed in addInitScript/evaluateOnNewDocument.');
  if (state.rejectedGuards.size > 0) parts.push('Launch flag --force-webrtc-ip-handling-policy is ignored by Playwright headless shell and does not stop STUN UDP leaks.');
  parts.push('Use an egress proxy plus addInitScript removing RTCPeerConnection, or run offline / in an isolated network namespace.');
  return parts.join(' ');
}

function collectSignals(program) {
  const bindings = collectBindings(program);
  const routeSites = [];
  const puppeteerSites = [];
  let hasPuppeteerAbort = false;
  const state = { hasEgressProxy: false, hasOffline: false, hasNetNs: false, hasRtcDisabled: false, rejectedGuards: new Set() };
  walk(program, (n) => {
    if (n.type === 'ObjectExpression') {
      if ((stringValue(getProp(n, 'network')) ?? stringValue(getProp(n, 'NetworkMode'))) === 'none') state.hasNetNs = true;
      return;
    }
    if (n.type !== 'CallExpression') return;
    const method = n.callee.type === 'MemberExpression' ? propName(n.callee) : (n.callee.type === 'Identifier' ? n.callee.name : null);
    if (!method) return;
    const loc = { line: n.loc ? n.loc.start.line : 1, column: n.loc ? n.loc.start.column : 0, call: calleeLabel(n.callee) };
    if (method === 'route' && n.callee.type === 'MemberExpression' && n.arguments.length >= 2 && handlerCallsAbort(n.arguments[1], bindings)) routeSites.push(loc);
    else if (method === 'setRequestInterception' && n.arguments[0]?.type === 'Literal' && n.arguments[0].value === true) puppeteerSites.push(loc);
    else if ((method === 'on' || method === 'addListener') && stringValue(n.arguments[0]) === 'request' && handlerCallsAbort(n.arguments[1], bindings)) hasPuppeteerAbort = true;
    else if (method === 'setOffline' && n.arguments[0]?.type === 'Literal' && n.arguments[0].value === true) state.hasOffline = true;
    else if (INIT_SCRIPT_CALLS.has(method) && inspectInitScript(n, bindings)) state.hasRtcDisabled = true;
    const isBrowserOpt = BROWSER_OPT_CALLS.has(method) || (method === 'send' && stringValue(n.arguments[0]) === 'Network.emulateNetworkConditions');
    for (const arg of n.arguments) inspectBrowserOptions(arg, bindings, state, isBrowserOpt);
    inspectNetNsCall(n, bindings, state);
  });
  return { sites: hasPuppeteerAbort ? [...routeSites, ...puppeteerSites] : routeSites, state };
}

function analyzePlaywrightRouteContainment(source, options = {}) {
  const filePath = options && options.filePath ? String(options.filePath) : '';
  const parsed = parseAst(source, filePath);
  if (!parsed.ok) return { status: 'not_checked', checked: false, unparsed: true, reason: parsed.reason, findings: [] };
  const { sites, state } = collectSignals(parsed.program);
  const contained = state.hasOffline || state.hasNetNs || (state.hasEgressProxy && state.hasRtcDisabled);
  const findings = contained ? [] : sites.map((s) => {
    const loc = resolveOriginalLocation(parsed.sourceMap, s);
    return {
      ruleId: RULE_ID, severity: 'warning', standing: 'advisory', line: loc.line, column: loc.column, call: s.call, message: buildMessage(s, state), file: filePath || null,
    };
  });
  return {
    status: findings.length > 0 ? 'advisory' : 'passed', checked: true, unparsed: false, findings,
    containment: { contained, hasEgressProxy: state.hasEgressProxy, hasOffline: state.hasOffline, hasNetNs: state.hasNetNs, hasRtcDisabled: state.hasRtcDisabled, rejectedGuards: [...state.rejectedGuards] },
  };
}

module.exports = { RULE_ID, analyzePlaywrightRouteContainment };
