'use strict';
// AST/CFG Web Sink Analyzer (`cfg-taint-web-sinks.js`): XSS (`xss`) & Open Redirect (`open-redirect`).

const {
  ALL_SINKS, REQUEST_SOURCE_RE, NUMERIC_SANITIZERS, XSS_SANITIZERS, REDIRECT_SANITIZERS,
  nodeLine, memberPath, isConstantTableLookup, extractBindingNames, stmtAlwaysExits,
  redirectArgIsSafeLiteralShape, isRefererHeaderCall, isRequestSourceCall,
} = require('./cfg-taint-domain');
const { TYPESCRIPT_MISSING_REASON } = require('./typescript-parser');
const { isLeadingSlashReplaceExpr } = require('./cfg-taint-patterns');

const FN_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const LOOP_TYPES = new Set(['ForStatement', 'ForOfStatement', 'ForInStatement', 'WhileStatement', 'DoWhileStatement', 'LoopStatement']);
const BYPASS_TRUST = new Set(['bypassSecurityTrustHtml', 'bypassSecurityTrustScript', 'bypassSecurityTrustResourceUrl', 'bypassSecurityTrustUrl', 'bypassSecurityTrustStyle']);
const PROP_METHODS = new Set(['trim', 'trimStart', 'trimEnd', 'toLowerCase', 'toUpperCase', 'slice', 'substring', 'substr', 'replace', 'replaceAll', 'concat', 'join', 'toString', 'padStart', 'padEnd', 'get', 'getAll']);
const SELF_HREF_IDENTITY_METHODS = new Set(['toString', 'trim', 'trimStart', 'trimEnd']);
const REQ_DESTRUCT_KEYS = new Set(['query', 'params', 'body', 'headers', 'cookies']);
const HTML_TAG_RE = /<[a-z][a-z0-9]*(?:[\s/>]|$)/i;
const CLIENT_SRC_RE = /^(?:(?:window|document)\.)?location\.(?:hash|search|href|pathname)\b|^document\.(?:URL|documentURI|referrer)\b|^(?:this\.)?(?:route|activatedRoute)\.snapshot\.(?:queryParams|params|paramMap|queryParamMap)\b/;
const SELF_HREF_RE = /^(?:(?:window|document)\.)?location\.href$|^document\.(?:URL|documentURI)$/;
const EXTRA_REQ_RE = /^(?:this\.)?(?:req|request)\.(?:url|originalUrl|path|cookies)(?:\.|\[|$)|^ctx\.(?:query|params)(?:\.|\[|$)/;
const REDIR_VALIDATOR_RE = /^(?:isRedirectAllowed|isSafeRedirect|isAllowedRedirect|isValidRedirect|isAllowedUrl|isSafeUrl|isValidUrl|isTrustedUrl|validateRedirect|checkRedirect)$/i;
const GEN_VALIDATOR_RE = /^(?:isValid|isSafe|isAllowed|isTrusted|verify|validate|assertSafe|checkSafe)/i;
const ALLOW_RECV_RE = /(?:allow|white|valid|safe|permit|redirect|host|domain|origin|url|path)/i;
const DENY_RECV_RE = /(?:deny|block|ban|black|forbid)/i;
const SUBSTR_ALLOW_FN_RE = /(?:redirect.*allow|allow.*redirect|isValidRedirect|isSafeRedirect|checkRedirect|validateRedirect)/i;
const SAFE_MIME_RE = /^(?:text\/plain|application\/json|text|json)(?:\s*;|$)/i;
const HTML_MIME_RE = /^(?:text\/html|html|application\/xhtml\+xml)(?:\s*;|$)/i;
const URL_HOST_PROPS = new Set(['hostname', 'host', 'origin']);
const LOC_ROOTS = new Set(['window', 'self', 'document']);
const CONFIG_ROOTS = new Set(['config', 'appConfig', 'settings']);
const isTrustedHostLiteral = (n) => n?.type === 'Literal' && typeof n.value === 'string' && n.value.trim().length > 0 && n.value.trim().toLowerCase() !== 'null';
const EQ_OPS = new Set(['===', '==']);
const NEQ_OPS = new Set(['!==', '!=']);
const CFG_WEB_PREFILTER_RE = /\b(?:bypassSecurityTrust(?:Html|Script|ResourceUrl|Url|Style)|(?:route|activatedRoute)\.(?:snapshot|queryParams|params)|location\.(?:hash|search|href|pathname)|document\.(?:URL|documentURI|referrer)|(?:req|request)\.(?:url|originalUrl|path|cookies)|ctx\.(?:query|params)|(?:isRedirectAllowed|isSafeRedirect|isAllowedRedirect|allowRedirect|isValidRedirect|checkRedirect|validateRedirect|redirectAllowlist))\b|\{[^}\n;]{0,120}\b(?:query|params|body|headers|cookies)\b/;
const hasCfgWebSinkCandidate = (text) => typeof text === 'string' && CFG_WEB_PREFILTER_RE.test(text);

function walkAst(node, visitor, skipFns = false, isRoot = true) {
  if (!node || typeof node !== 'object' || (!isRoot && skipFns && FN_TYPES.has(node.type)) || visitor(node) === false) return;
  for (const k of Object.keys(node)) {
    if (k === 'loc' || k === 'range') continue;
    const v = node[k];
    if (Array.isArray(v)) for (const item of v) walkAst(item, visitor, skipFns, false);
    else if (v && typeof v === 'object' && v.type) walkAst(v, visitor, skipFns, false);
  }
}

const logicalParts = (n, op, out = []) => (!n ? out
  : (n.type === 'LogicalExpression' && n.operator === op ? (logicalParts(n.left, op, out), logicalParts(n.right, op, out), out) : (out.push(n), out)));
const slashStartsWithId = (n, p) => (n?.type === 'CallExpression' && n.callee?.type === 'MemberExpression' && !n.callee.computed
  && n.callee.property?.name === 'startsWith' && n.callee.object?.type === 'Identifier' && n.arguments?.[0]?.value === p ? n.callee.object.name : null);
const isDoubleSlashTest = (n, id) => Boolean(n?.type === 'CallExpression' && n.callee?.type === 'MemberExpression' && !n.callee.computed
  && ((n.callee.property?.name === 'startsWith' && n.callee.object?.name === id && (n.arguments?.[0]?.value === '//' || n.arguments?.[0]?.value === '/\\'))
    || (n.callee.property?.name === 'test' && n.callee.object?.regex && /^\^\\\/\\\//.test(n.callee.object.regex.pattern) && n.arguments?.[0]?.name === id)));

function memberParts(node) {
  const parts = [];
  for (let cur = node; cur;) {
    if (cur.type === 'MemberExpression') {
      if (cur.computed || cur.property?.type !== 'Identifier') return null;
      parts.push(cur.property.name);
      cur = cur.object;
    } else if (cur.type === 'Identifier') { parts.push(cur.name); return parts.reverse(); }
    else return null;
  }
  return null;
}

function urlSourceEntry(init) {
  if (init?.type !== 'NewExpression' || memberPath(init.callee) !== 'URL' || init.arguments?.[0]?.type !== 'Identifier') return null;
  const b = init.arguments[1]?.type === 'Identifier' && init.arguments[1].name !== 'undefined' ? init.arguments[1].name : '';
  return b ? `${init.arguments[0].name}|${b}` : init.arguments[0].name;
}

function extractUrlHostTarget(arg, urlSourceOf) {
  if (!arg || arg.type !== 'MemberExpression' || arg.computed || !URL_HOST_PROPS.has(arg.property?.name)) return null;
  const obj = arg.object;
  if (obj?.type === 'NewExpression' && memberPath(obj.callee) === 'URL' && obj.arguments?.[0]?.type === 'Identifier') {
    const b = obj.arguments[1]?.type === 'Identifier' && obj.arguments[1].name !== 'undefined' ? obj.arguments[1].name : null;
    return { ids: [obj.arguments[0].name], base: b };
  }
  if (obj?.type === 'Identifier') {
    const entry = urlSourceOf?.get(obj.name);
    if (!entry) return { ids: [obj.name], base: null };
    const sep = entry.indexOf('|');
    return sep >= 0 ? { ids: [obj.name, entry.slice(0, sep)], base: entry.slice(sep + 1) } : { ids: [obj.name, entry], base: null };
  }
  return null;
}

function isTrustedHostCompareTarget(other, urlIds, baseName, env) {
  if (!other) return false;
  if (isTrustedHostLiteral(other)) return true;
  if (other.type === 'Identifier') {
    if (other.name === 'undefined' || urlIds.includes(other.name) || (env && env.get(other.name))) return false;
    return /^[A-Z][A-Z0-9_]{1,}$/.test(other.name) || (baseName !== null && other.name === baseName);
  }
  if (other.type === 'MemberExpression') {
    const parts = memberParts(other);
    if (!parts || parts.length < 2) return false;
    const root = parts[0];
    if (urlIds.includes(root) || (env && env.get(root))) return false;
    if (parts.length === 2 && root === 'location' && URL_HOST_PROPS.has(parts[1])) return true;
    if (parts.length === 3 && LOC_ROOTS.has(root) && parts[1] === 'location' && URL_HOST_PROPS.has(parts[2])) return true;
    if (parts.length >= 3 && root === 'process' && parts[1] === 'env') return true;
    return CONFIG_ROOTS.has(root);
  }
  return false;
}

function extractUrlHostEqGuard(expr, ops, urlSourceOf, env) {
  if (!expr || expr.type !== 'BinaryExpression' || !ops.has(expr.operator)) return null;
  for (const [candidate, other] of [[expr.left, expr.right], [expr.right, expr.left]]) {
    const target = extractUrlHostTarget(candidate, urlSourceOf);
    if (target && isTrustedHostCompareTarget(other, target.ids, target.base, env)) {
      return { name: target.ids[0], names: target.ids, sinks: new Set(['open-redirect']) };
    }
  }
  return null;
}

function extractPositiveGuardSanitization(test, urlSourceOf = null, env = null) {
  if (!test) return null;
  const parts = logicalParts(test, '&&');
  for (const p of parts) {
    const id = slashStartsWithId(p, '/');
    if (id && parts.some((q) => q.type === 'UnaryExpression' && q.operator === '!' && isDoubleSlashTest(q.argument, id))) return { name: id, sinks: new Set(['open-redirect']) };
    const eqGuard = extractUrlHostEqGuard(p, EQ_OPS, urlSourceOf, env);
    if (eqGuard) return eqGuard;
  }
  for (const p of parts) {
    if (p?.type !== 'CallExpression') continue;
    const cp = memberPath(p.callee) || ''; const short = (p.callee?.type === 'MemberExpression' && !p.callee.computed && p.callee.property?.name) || cp.split('.').pop() || '';
    const args = p.arguments || []; const firstId = args.find((a) => a?.type === 'Identifier');
    if (p.callee?.type === 'MemberExpression' && !p.callee.computed) {
      const recv = memberPath(p.callee.object) || '';
      const isAllowCheck = (short === 'has' && !DENY_RECV_RE.test(recv))
        || (short === 'includes' && !DENY_RECV_RE.test(recv) && (/^[A-Z][A-Z0-9_]+$/.test(recv) || ALLOW_RECV_RE.test(recv)));
      if (args[0]?.type === 'Identifier' && (short === 'test' || isAllowCheck)) return { name: args[0].name, sinks: new Set(ALL_SINKS) };
      if (isAllowCheck) {
        const target = extractUrlHostTarget(args[0], urlSourceOf);
        if (target) return { name: target.ids[0], names: target.ids, sinks: new Set(['open-redirect']) };
      }
    }
    if (REDIR_VALIDATOR_RE.test(short) && firstId) return { name: firstId.name, sinks: new Set(['open-redirect']) };
    if (GEN_VALIDATOR_RE.test(short) && firstId) return { name: firstId.name, sinks: new Set(ALL_SINKS) };
  }
  return null;
}

function extractNegatedRedirectGuard(test, urlSourceOf = null, env = null) {
  if (!test) return null;
  const parts = logicalParts(test, '||');
  for (const p of parts) {
    const neqGuard = extractUrlHostEqGuard(p, NEQ_OPS, urlSourceOf, env);
    if (neqGuard) return neqGuard;
    if (p.type !== 'UnaryExpression' || p.operator !== '!') continue;
    const id = slashStartsWithId(p.argument, '/');
    if (id && parts.some((q) => isDoubleSlashTest(q, id))) return { name: id, sinks: new Set(['open-redirect']) };
    const inner = extractPositiveGuardSanitization(p.argument, urlSourceOf, env);
    if (inner) return inner;
  }
  return null;
}

const mkTaint = (source, line, client = false, html = false, san = new Set(), isReferer = false, selfHref = false) => ({ source, line, client, html, san: new Set(san), isReferer, selfHref });
const clearSelfHref = (t) => (t?.selfHref ? { ...t, san: new Set(t.san), selfHref: false } : t);
const addSan = (t, sinks) => { const s = new Set(t.san); for (const k of sinks) s.add(k); return { ...t, san: s }; };
const mergeT = (a, b, extraHtml = false) => (!a && !b ? null : (!a || !b
  ? (extraHtml ? { ...(a || b), san: new Set((a || b).san), html: true, selfHref: false } : (a || b))
  : { source: a.source, line: a.line, client: a.client || b.client, html: a.html || b.html || extraHtml, san: new Set([...a.san].filter((s) => b.san.has(s))), isReferer: a.isReferer && b.isReferer, selfHref: !extraHtml && Boolean(a.selfHref && b.selfHref) }));
const cloneEnv = (e) => new Map([...e].map(([k, v]) => [k, v ? { ...v, san: new Set(v.san) } : null]));
const joinEnvs = (a, b) => new Map([...new Set([...a.keys(), ...b.keys()])].map((k) => [k, mergeT(a.get(k), b.get(k))]));
const isHtmlLit = (n) => n?.type === 'Literal' && typeof n.value === 'string' && HTML_TAG_RE.test(n.value);
const isXssSan = (cp, short) => XSS_SANITIZERS.has(short) || short === 'encodeURIComponent' || short === 'escape'
  || cp === 'DOMPurify.sanitize' || cp === 'he.encode' || cp === 'validator.escape' || cp === '_.escape' || cp === 'lodash.escape';

function isSafeXssExpr(n, constVars, sanXssVars, requireConst = false) {
  if (!n) return false;
  if (n.type === 'Literal') return true;
  if (n.type === 'Identifier') return constVars.has(n.name) || /^[A-Z][A-Z0-9_]*$/.test(n.name) || (!requireConst && sanXssVars.has(n.name));
  if (!requireConst && n.type === 'CallExpression') { const cp = memberPath(n.callee) || ''; return NUMERIC_SANITIZERS.has(cp) || isXssSan(cp, cp.split('.').pop() || ''); }
  if (n.type === 'TemplateLiteral') return (n.expressions || []).every((e) => isSafeXssExpr(e, constVars, sanXssVars, requireConst));
  if (n.type === 'BinaryExpression' && n.operator === '+') return isSafeXssExpr(n.left, constVars, sanXssVars, requireConst) && isSafeXssExpr(n.right, constVars, sanXssVars, requireConst);
  return n.type === 'ConditionalExpression' && isSafeXssExpr(n.consequent, constVars, sanXssVars, requireConst) && isSafeXssExpr(n.alternate, constVars, sanXssVars, requireConst);
}

function setsMime(call, mimeRe) {
  if (call?.type !== 'CallExpression' || call.callee?.type !== 'MemberExpression' || call.callee.computed) return false;
  const prop = call.callee.property?.name; const args = call.arguments || [];
  if ((prop === 'type' || prop === 'contentType') && typeof args[0]?.value === 'string') return mimeRe.test(args[0].value);
  return (prop === 'set' || prop === 'setHeader' || prop === 'header') && typeof args[0]?.value === 'string'
    && args[0].value.toLowerCase() === 'content-type' && typeof args[1]?.value === 'string' && mimeRe.test(args[1].value);
}
const setsSafeMime = (call) => setsMime(call, SAFE_MIME_RE);
const setsHtmlMime = (call) => setsMime(call, HTML_MIME_RE);

function unwrapResChain(obj) {
  let cur = obj; let plainText = false; let htmlMime = false;
  for (let i = 0; cur && i < 6; i += 1) {
    if (cur.type === 'Identifier') return { root: cur.name, plainText, htmlMime };
    if (cur.type === 'CallExpression' && cur.callee?.type === 'MemberExpression') {
      // Unwrap outer -> inner: the outermost MIME setter runs last at runtime and wins.
      if (!plainText && !htmlMime) {
        if (setsSafeMime(cur)) plainText = true;
        else if (setsHtmlMime(cur)) htmlMime = true;
      }
      cur = cur.callee.object;
    } else break;
  }
  return { root: memberPath(cur) || '', plainText, htmlMime };
}

function rootIdentifier(node) {
  let cur = node;
  while (cur) {
    if (cur.type === 'ChainExpression') cur = cur.expression;
    else if (cur.type === 'MemberExpression') cur = cur.object;
    else if (cur.type === 'Identifier') return cur.name;
    else return null;
  }
  return null;
}

function analyzeSubstringAllowlistValidators(program, findings) {
  const inspect = (name, fn) => {
    const urlParam = name && SUBSTR_ALLOW_FN_RE.test(name) && fn?.body && fn.params?.[0]?.type === 'Identifier' ? fn.params[0].name : null;
    if (!urlParam) return;
    let hasEq = false; let hit = null;
    walkAst(fn.body, (n) => {
      if (n.type === 'BinaryExpression' && (n.operator === '===' || n.operator === '==') && (n.left?.name === urlParam || n.right?.name === urlParam)) hasEq = true;
      if (LOOP_TYPES.has(n.type) && n.body) walkAst(n.body, (inner) => {
        const prop = inner.type === 'CallExpression' && !inner.callee?.computed && inner.callee?.type === 'MemberExpression' ? inner.callee.property?.name : null;
        if ((prop === 'includes' || prop === 'indexOf') && inner.callee.object?.name === urlParam) hit = hit || { line: nodeLine(inner), prop };
        return true;
      }, true);
      return true;
    }, true);
    if (hit && !hasEq) findings.push({ sink: 'open-redirect', line: hit.line, source: 'substring-allowlist-check', sourceLine: nodeLine(fn), path: [name, `${urlParam}.${hit.prop}`] });
  };
  walkAst(program, (n) => {
    if (n.type === 'FunctionDeclaration' && n.id) inspect(n.id.name, n);
    else if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.init && FN_TYPES.has(n.init.type)) inspect(n.id.name, n.init);
    return true;
  }, false);
}

function analyzeJsWebSinks(program, structuralRedirectSanitizers = new Set()) {
  const findings = []; const visitedFns = new WeakSet();
  const emit = (sink, line, source, sourceLine, hopPath) => findings.push({ sink, line, source, sourceLine, path: hopPath });

  function runScope(bodyStmts, initEnv, initState) {
    const constVars = new Set(initState.constVars); const sanXssVars = new Set(initState.sanXssVars);
    const htmlVars = new Set(initState.htmlVars); const urlSourceOf = new Map(initState.urlSourceOf || []);
    const state = { plainText: initState.plainText, htmlMime: Boolean(initState.htmlMime) };
    const childState = () => ({ constVars, sanXssVars, htmlVars, urlSourceOf, plainText: false, htmlMime: false });
    const checkRedir = (argNode, t, line, label, highLevel, isClientSink = false) => {
      if (t && !(isClientSink && t.selfHref) && !t.san.has('open-redirect') && !redirectArgIsSafeLiteralShape(argNode) && !(t.isReferer && highLevel)) emit('open-redirect', line, t.source, t.line, [t.source, label]);
    };
    const evalExpr = (e, env) => {
      if (!e || e.type === 'Literal' || e.type === 'ThisExpression') return null;
      if (e.type === 'ChainExpression') return evalExpr(e.expression, env);
      if (e.type === 'FunctionExpression' || e.type === 'ArrowFunctionExpression') { analyzeFn(e, env, childState()); return null; }
      if (e.type === 'Identifier') return env.get(e.name) || null;
      if (e.type === 'MemberExpression') {
        const mp = memberPath(e) || '';
        const rootId = rootIdentifier(e);
        if (rootId && env.get(rootId)) return isConstantTableLookup(e) ? null : clearSelfHref(evalExpr(e.object, env));
        if (CLIENT_SRC_RE.test(mp)) return mkTaint(mp, nodeLine(e), true, false, new Set(), false, SELF_HREF_RE.test(mp));
        if (REQUEST_SOURCE_RE.test(mp) || EXTRA_REQ_RE.test(mp)) return mkTaint(mp, nodeLine(e), false);
        return isConstantTableLookup(e) ? null : clearSelfHref(evalExpr(e.object, env));
      }
      if (e.type === 'AwaitExpression' || e.type === 'UnaryExpression') return evalExpr(e.argument, env);
      if (e.type === 'BinaryExpression') return e.operator === '+' ? clearSelfHref(mergeT(evalExpr(e.left, env), evalExpr(e.right, env), isHtmlLit(e.left) || isHtmlLit(e.right) || htmlVars.has(e.left?.name) || htmlVars.has(e.right?.name))) : null;
      if (e.type === 'LogicalExpression') return mergeT(evalExpr(e.left, env), evalExpr(e.right, env));
      if (e.type === 'ConditionalExpression') { evalExpr(e.test, env); return mergeT(evalExpr(e.consequent, env), evalExpr(e.alternate, env)); }
      if (e.type === 'TemplateLiteral') {
        const html = (e.quasis || []).some((q) => q?.value && HTML_TAG_RE.test(q.value.cooked ?? q.value.raw ?? ''));
        return clearSelfHref((e.expressions || []).reduce((acc, sub) => mergeT(acc, evalExpr(sub, env), html), null));
      }
      if (e.type === 'ObjectExpression') return clearSelfHref((e.properties || []).reduce((acc, p) => mergeT(acc, evalExpr(p.type === 'SpreadElement' ? p.argument : p.value, env)), null));
      if (e.type === 'ArrayExpression') return clearSelfHref((e.elements || []).reduce((acc, el) => mergeT(acc, evalExpr(el?.type === 'SpreadElement' ? el.argument : el, env)), null));
      if (e.type === 'AssignmentExpression') {
        const rhs = evalExpr(e.right, env);
        if (e.left?.type === 'Identifier') {
          const name = e.left.name; const html = htmlVars.has(name) || isHtmlLit(e.right);
          if (html) htmlVars.add(name);
          let next = rhs;
          if (e.operator === '+=') {
            const prev = env.get(name);
            next = clearSelfHref(mergeT(prev, (!prev && rhs && redirectArgIsSafeLiteralShape(e.right)) ? addSan(rhs, ['open-redirect']) : rhs, html));
            if (next || !isSafeXssExpr(e.right, constVars, sanXssVars, true)) constVars.delete(name);
            if ((next && !next.san.has('xss')) || !isSafeXssExpr(e.right, constVars, sanXssVars, false)) sanXssVars.delete(name);
          } else if (e.operator === '||=' || e.operator === '??=' || e.operator === '&&=') {
            next = mergeT(env.get(name), rhs, html);
            if (next || !isSafeXssExpr(e.right, constVars, sanXssVars, true)) constVars.delete(name);
            if ((next && !next.san.has('xss')) || !isSafeXssExpr(e.right, constVars, sanXssVars, false)) sanXssVars.delete(name);
          } else {
            if (isSafeXssExpr(e.right, constVars, sanXssVars, true)) constVars.add(name); else constVars.delete(name);
            if (isSafeXssExpr(e.right, constVars, sanXssVars, false)) sanXssVars.add(name); else sanXssVars.delete(name);
          }
          env.set(name, next);
          return next;
        }
        const isCompound = e.operator === '+=' || e.operator === '||=' || e.operator === '??=' || e.operator === '&&=';
        const merged = isCompound ? mergeT(evalExpr(e.left, env), rhs) : rhs;
        const val = e.operator === '+=' ? clearSelfHref(merged) : merged;
        if (e.left?.type === 'MemberExpression' && !e.left.computed) {
          const lp = memberPath(e.left) || ''; const prop = e.left.property?.name;
          const sinkVal = e.operator === '+=' ? clearSelfHref(rhs) : rhs;
          if ((prop === 'innerHTML' || prop === 'outerHTML') && sinkVal?.client && !sinkVal.san.has('xss')) emit('xss', nodeLine(e), sinkVal.source, sinkVal.line, [sinkVal.source, prop]);
          if (/^(?:(?:window|document)\.)?location(?:\.href)?$/.test(lp)) checkRedir(e.right, sinkVal, nodeLine(e), lp, false, true);
        }
        return val;
      }
      if (e.type !== 'NewExpression' && e.type !== 'CallExpression') return null;
      const cp = memberPath(e.callee) || '';
      const short = (e.callee?.type === 'MemberExpression' && !e.callee.computed && e.callee.property?.name) || cp.split('.').pop() || '';
      const args = e.arguments || []; const argT = args.map((a) => evalExpr(a?.type === 'SpreadElement' ? a.argument : a, env));
      if (setsSafeMime(e)) { state.plainText = true; state.htmlMime = false; }
      else if (setsHtmlMime(e)) { state.htmlMime = true; state.plainText = false; }
      if (REQUEST_SOURCE_RE.test(cp) || isRequestSourceCall(e)) return mkTaint(cp, nodeLine(e), false, false, new Set(), isRefererHeaderCall(e));
      if (isConstantTableLookup(e) || NUMERIC_SANITIZERS.has(cp)) return null;
      if (short === 'encodeURIComponent') { const t = argT.find(Boolean); return t ? addSan(t, ['xss', 'open-redirect']) : null; }
      if (isXssSan(cp, short)) { const t = argT.find(Boolean); return t ? addSan(t, ['xss']) : null; }
      if (REDIRECT_SANITIZERS.has(short) || structuralRedirectSanitizers.has(short)) { const t = argT.find(Boolean); return t ? addSan(t, ['open-redirect']) : null; }
      if (isLeadingSlashReplaceExpr(e)) { const rt = evalExpr(e.callee.object, env); return rt ? addSan(rt, ['open-redirect']) : null; }
      if (BYPASS_TRUST.has(short) && args[0] && !isSafeXssExpr(args[0], constVars, sanXssVars, false) && !argT[0]?.san.has('xss')) {
        const t = argT[0]; const src = t ? t.source : (memberPath(args[0]) || 'untrusted-input');
        emit('xss', nodeLine(e), src, t ? t.line : nodeLine(e), [src, short]);
      }
      if ((cp === 'document.write' || cp === 'document.writeln') && argT[0]?.client && !argT[0].san.has('xss')) emit('xss', nodeLine(e), argT[0].source, argT[0].line, [argT[0].source, cp]);
      if (short === 'insertAdjacentHTML' && argT[1]?.client && !argT[1].san.has('xss')) emit('xss', nodeLine(e), argT[1].source, argT[1].line, [argT[1].source, short]);
      if (/^(?:(?:window|document)\.)?location\.(?:assign|replace)$/.test(cp)) checkRedir(args[0], argT[0], nodeLine(e), cp, false, true);
      if (e.callee?.type === 'MemberExpression' && !e.callee.computed) {
        const chain = unwrapResChain(e.callee.object);
        if (/^(?:res|response|reply|ctx|c)$/.test(chain.root)) {
          const isHtmlResponse = state.htmlMime || chain.htmlMime;
          if ((short === 'send' || short === 'write' || short === 'end') && !state.plainText && !chain.plainText && argT[0] && (argT[0].html || isHtmlResponse) && !argT[0].san.has('xss')) emit('xss', nodeLine(e), argT[0].source, argT[0].line, [argT[0].source, `${chain.root}.${short}`]);
          else if (short === 'redirect' && args.length >= 1) { const i = args.length >= 2 ? 1 : 0; checkRedir(args[i], argT[i], nodeLine(e), `${chain.root}.redirect`, true, false); }
          else if (short === 'location' && args.length >= 1) checkRedir(args[0], argT[0], nodeLine(e), `${chain.root}.location`, false, false);
          else if (short === 'writeHead' && args.length >= 2) {
            const hdrArg = args.find((a) => a?.type === 'ObjectExpression');
            for (const prop of (hdrArg && hdrArg.properties) || []) {
              const key = prop?.key?.type === 'Identifier' ? prop.key.name : (prop?.key?.type === 'Literal' ? String(prop.key.value) : '');
              if (key.toLowerCase() === 'location') checkRedir(prop.value, evalExpr(prop.value, env), nodeLine(e), `${chain.root}.writeHead`, false, false);
            }
          }
        }
        if (PROP_METHODS.has(short)) {
          const t = argT.reduce((a, b) => mergeT(a, b), evalExpr(e.callee.object, env));
          return (SELF_HREF_IDENTITY_METHODS.has(short) && args.length === 0) ? t : clearSelfHref(t);
        }
      }
      if (cp === 'String') return argT.reduce((a, t) => mergeT(a, t), null);
      return (cp === 'URLSearchParams' || cp === 'URL' || cp === 'decodeURIComponent' || cp === 'decodeURI') ? clearSelfHref(argT.reduce((a, t) => mergeT(a, t), null)) : null;
    };
    const runStmts = (stmts, env) => (stmts || []).reduce((cur, s) => runStmt(s, cur), env);
    const runStmt = (s, env) => {
      if (!s) return env;
      if (s.type === 'BlockStatement') return runStmts(s.body, env);
      if (s.type === 'VariableDeclaration') {
        for (const d of s.declarations || []) {
          const t = d.init ? evalExpr(d.init, env) : null;
          for (const n of extractBindingNames(d.id)) {
            env.set(n, t);
            const ue = urlSourceEntry(d.init); if (ue) urlSourceOf.set(n, ue); else urlSourceOf.delete(n);
            if (d.init && isSafeXssExpr(d.init, constVars, sanXssVars, true)) constVars.add(n);
            if (d.init && isSafeXssExpr(d.init, constVars, sanXssVars, false)) sanXssVars.add(n);
            if (isHtmlLit(d.init)) htmlVars.add(n);
          }
        }
        return env;
      }
      if (s.type === 'ExpressionStatement') { evalExpr(s.expression, env); return env; }
      if (s.type === 'ReturnStatement' || s.type === 'ThrowStatement') { if (s.argument) evalExpr(s.argument, env); return env; }
      if (s.type === 'IfStatement') {
        evalExpr(s.test, env);
        const thenInit = cloneEnv(env); const pos = extractPositiveGuardSanitization(s.test, urlSourceOf, env);
        if (pos) for (const nm of (pos.names || [pos.name])) if (thenInit.get(nm)) thenInit.set(nm, addSan(thenInit.get(nm), pos.sinks));
        const thenEnv = runStmt(s.consequent, thenInit);
        const elseEnv = s.alternate ? runStmt(s.alternate, cloneEnv(env)) : cloneEnv(env);
        if (stmtAlwaysExits(s.consequent) && !(s.alternate && stmtAlwaysExits(s.alternate))) {
          const neg = extractNegatedRedirectGuard(s.test, urlSourceOf, env);
          if (neg) for (const nm of (neg.names || [neg.name])) if (elseEnv.get(nm)) elseEnv.set(nm, addSan(elseEnv.get(nm), neg.sinks));
          return elseEnv;
        }
        return (s.alternate && stmtAlwaysExits(s.alternate) && !stmtAlwaysExits(s.consequent)) ? thenEnv : joinEnvs(thenEnv, elseEnv);
      }
      if (s.type === 'TryStatement') { let m = runStmt(s.block, cloneEnv(env)); if (s.handler?.body) m = joinEnvs(m, runStmt(s.handler.body, cloneEnv(env))); return s.finalizer ? runStmt(s.finalizer, m) : m; }
      if (LOOP_TYPES.has(s.type)) return joinEnvs(env, runStmt(s.body, cloneEnv(env)));
      if (s.type === 'FunctionDeclaration') { analyzeFn(s, env, childState()); return env; }
      if (s.type === 'ExportNamedDeclaration') return s.declaration ? runStmt(s.declaration, env) : env;
      if (s.type === 'ExportDefaultDeclaration' && s.declaration) { if (FN_TYPES.has(s.declaration.type)) analyzeFn(s.declaration, env, childState()); else evalExpr(s.declaration, env); }
      if (s.type === 'ClassDeclaration' || s.type === 'ClassBodyContainer') {
        for (const m of (s.body && s.body.body) || s.body || []) if (m && (m.type === 'MethodDefinition' || m.type === 'FunctionExpression')) analyzeFn(m.value || m, env, childState());
      }
      return env;
    };
    return runStmts(bodyStmts, initEnv);
  }

  function analyzeFn(fn, outerEnv, outerState) {
    if (!fn?.body || visitedFns.has(fn)) return;
    visitedFns.add(fn);
    const fnEnv = cloneEnv(outerEnv); const params = fn.params || [];
    for (const p of params) for (const b of extractBindingNames(p)) fnEnv.set(b, null);
    if (params.length >= 2 && params[0]?.type === 'ObjectPattern' && params[1]?.type === 'Identifier' && /^(?:res|response|reply)$/.test(params[1].name)) {
      for (const prop of params[0].properties || []) {
        const k = prop?.key?.type === 'Identifier' ? prop.key.name : null;
        if (k && REQ_DESTRUCT_KEYS.has(k)) for (const b of extractBindingNames(prop.value)) fnEnv.set(b, mkTaint(`req.${k}`, nodeLine(fn)));
      }
    }
    runScope(fn.body.type === 'BlockStatement' ? fn.body.body : [{ type: 'ReturnStatement', argument: fn.body, loc: fn.body.loc }], fnEnv, outerState);
  }

  runScope(program.body || [], new Map(), { constVars: new Set(), sanXssVars: new Set(), htmlVars: new Set(), plainText: false });
  analyzeSubstringAllowlistValidators(program, findings);
  return findings;
}

function applyCfgTaintResult(data, cfg, hasReqSrc, rel) {
  if (!cfg) return;
  if (cfg.status === 'analyzed') {
    if (cfg.findings.length > 0) data.cfgFindings = hasReqSrc ? cfg.findings : cfg.findings.filter((f) => (f.sink === 'xss' || f.sink === 'open-redirect') && !(f.structural && f.proven === false));
    if (Array.isArray(cfg.notChecked) && cfg.notChecked.length > 0) {
      const reason = cfg.notChecked.map((s) => { const idx = rel ? s.indexOf(rel) : -1; return idx >= 0 ? s.slice(idx) : s; }).join('; ');
      data.cfgNotChecked = { file: rel, status: 'not_checked_partial', reasonKind: 'not-examined', reason };
    }
    return;
  }
  const reasonKind = cfg.status === 'parser_unavailable' ? 'tool-missing'
    : (cfg.status === 'not_checked_minified' || cfg.status === 'file_too_large') ? 'not-examined' : 'file-unreadable';
  const reason = cfg.status === 'parser_unavailable'
    ? (cfg.error || TYPESCRIPT_MISSING_REASON)
    : (cfg.error ? `${cfg.status}: ${cfg.error}` : cfg.status);
  data.cfgNotChecked = { file: rel, status: cfg.status, reasonKind, reason };
}

function emitCfgNotChecked(result, fileData, changedInRun) {
  const byStatus = new Map();
  for (const [abs, data] of fileData) {
    if (changedInRun && !changedInRun.has(abs)) continue;
    const nc = data && data.cfgNotChecked;
    if (!nc) continue;
    let group = byStatus.get(nc.status);
    if (!group) { group = { status: nc.status, reasonKind: nc.reasonKind, files: [], details: [] }; byStatus.set(nc.status, group); }
    group.files.push(nc.file);
    group.details.push(`${nc.file} (${nc.reason})`);
  }
  for (const g of byStatus.values()) {
    const sample = g.details.slice(0, 5).join('; ') + (g.details.length > 5 ? `; +${g.details.length - 5} more` : '');
    result.addCheck('cross-file-taint:not-checked', true, {
      severity: 'info', notChecked: true, partial: true, reasonKind: g.reasonKind, status: g.status,
      files: g.files, unparsedCount: g.files.length,
      message: `AST/CFG taint analysis could not inspect ${g.files.length} file(s) [${g.status}]: ${sample}`,
    });
  }
}

module.exports = { urlSourceEntry, extractPositiveGuardSanitization, extractNegatedRedirectGuard, analyzeJsWebSinks, hasCfgWebSinkCandidate, applyCfgTaintResult, emitCfgNotChecked };
