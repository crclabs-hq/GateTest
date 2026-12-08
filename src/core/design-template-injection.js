'use strict';
// AST analyzer for HTML/CSS design-data template injection (GT-F.147); reports clean/found/not_checked.
const path = require('path'), RULE_ID = 'security:design-template-injection', MAX_SOURCE_BYTES = 1024 * 1024;
const setOf = (s) => new Set(s.split(' '));
const mapOf = (e) => { const m = new Map(); for (const [d, s] of e) for (const n of s.split(' ')) m.set(n, d); return m; };
const TS_EXTS = setOf('.ts .mts .cts'), REQ_ROOTS = setOf('req request ctx'), REQ_PROPS = setOf('query body params headers cookies searchParams');
const DESIGN_ROOTS = setOf('params props theme design config tokens designTokens styles styleConfig input data query body searchParams url');
const FUNC_DOMAINS = mapOf([
  ['*', 'validateFont validateColor validateCss validateUrl Number parseInt parseFloat Boolean'],
  ['html-attr', 'escapeHtml escapeHTML escHtml escHTML htmlEscape escapeHtmlAttr escapeAttr escapeAttribute sanitizeHtml sanitizeHTML'],
  ['css', 'escapeCss escapeCSS cssEscape sanitizeCss sanitizeCSS sanitizeFont sanitizeColor'],
  ['url', 'sanitizeUrl sanitizeURL'], ['url-param', 'encodeURIComponent'], ['script', 'escapeJs escapeJS jsEscape serializeJavascript'],
]);
const MEMBER_DOMAINS = mapOf([
  ['*', 'Number.parseInt Number.parseFloat Math.round Math.floor Math.ceil Math.abs Math.min Math.max Math.trunc'],
  ['html-attr', 'DOMPurify.sanitize purify.sanitize he.encode he.escape validator.escape _.escape lodash.escape'],
  ['css', 'CSS.escape'], ['json', 'JSON.stringify'],
]);
const CONTEXT_DOMAINS = { 'html-link-attr': setOf('html-attr url url-param'), 'html-meta-attr': setOf('html-attr url url-param'), 'html-script-attr': setOf('html-attr url url-param'), 'html-style-attr': setOf('html-attr css url url-param'), 'html-inline-style': setOf('css url'), 'html-style-block': setOf('css'), 'html-script-block': setOf('script'), 'css-import': setOf('css url'), 'css-declaration': setOf('css') };
const SAFE_CHAIN_METHODS = setOf('trim toLowerCase toUpperCase toString toFixed slice'), SAFE_COLLECTION_BUILDERS = setOf('Object.keys Object.values Object.entries Array.from');
const ITER_METHODS = setOf('map forEach filter flatMap reduce reduceRight some every find findIndex sort'), MUTATING_ARRAY_METHODS = setOf('push unshift splice');
const NUMERIC_BIN_OPS = setOf('- * / % ** << >> >>> & | ^ === !== == != < <= > >='), NUMERIC_ASSIGN_OPS = setOf('-= *= /= %= **= &= |= ^= <<= >>= >>>=');
const EXIT_STMTS = setOf('ReturnStatement ThrowStatement BreakStatement ContinueStatement'), GUARD_METHODS = setOf('has includes test');
const VALIDATOR_FN_RE = /^(?:validate|isValid|isSafe|isAllowed)[A-Z_]/, INLINE_STYLE_RE = /\bstyle\s*=\s*(?:"[^"]*|'[^']*)$/i, CSS_IMPORT_RE = /@import\s/i;
const HTML_ESCAPER_RE = /^(?:(?:escape|esc|sanitize|encode)(?:Html|HTML)(?:Attr|Attribute|AttrString|AttributeString|String|Text|Entities)?|(?:html|HTML)(?:Escape|Esc|Sanitize|Encode)(?:Attr|Attribute|AttrString|AttributeString|String|Text|Entities)?|(?:escape|esc)(?:Attr|Attribute)(?:String|Value)?)$/;
const CSS_ESCAPER_RE = /^(?:(?:escape|esc|sanitize)(?:Css|CSS)(?:Value|String|Ident|Identifier|Prop|Property)?|(?:css|CSS)(?:Escape|Esc|Sanitize)(?:Value|String|Ident|Identifier)?)$/;
const URL_SANITIZER_RE = /^(?:sanitize|validateSafe)(?:Url|URL|Href|Uri|URI)$/;
const SCRIPT_ESCAPER_RE = /^(?:(?:escape|esc)(?:Js|JS|Script)(?:String)?|(?:js|JS)(?:Escape|Esc)(?:String)?)$/;
const DIAG_FUNCS = setOf('warnOnce errorOnce logOnce deprecate invariant Error TypeError RangeError SyntaxError ReferenceError URIError EvalError AggregateError');
const DIAG_RECEIVERS = setOf('console logger log'), DIAG_METHODS = setOf('log warn error info debug trace assert fatal');
const ERROR_CTOR_RE = /^(?:[A-Z][A-Za-z0-9]*)?Error$/;
const SOURCE_MAP_RE = /\/\/# sourceMappingURL=data:application\/json;(?:charset=utf-8;)?base64,([A-Za-z0-9+/=]+)\s*$/;
const CSS_PROP_RE = /(?:^|[\s;{])(?:--[a-zA-Z0-9_-]+|font-family|font-size|background(?:-image|-color)?|color|content|src|cursor|animation|transition)\s*:[^;{}]*$/i;
const CSS_DISTINCT_PROP_RE = /(?:^|[\s;{])(?:--[a-zA-Z0-9_-]+|font-family|font-size|background-image|background-color)\s*:/i;
const STYLE_OPEN_RE = /<style(?=[\s>])[^>]*>/gi, STYLE_CLOSE_RE = /<\/style(?=[\s>])/gi, SCRIPT_OPEN_RE = /<script(?=[\s>])[^>]*>/gi, SCRIPT_CLOSE_RE = /<\/script(?=[\s>])/gi;
const NON_CSS_KEYWORD_RE = /^(?:const|let|var|return|throw|export|import|function|class|if|else|for|while|switch|case|try|catch|finally|new|typeof|await|yield|query|mutation|subscription|fragment)\b/;
const CSS_DECL_TOK_RE = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?$)|[();]/g;

let _acorn, _stripTs, _SourceMap;
function getParsers() {
  if (_acorn === undefined) { try { _acorn = require('acorn'); } catch { _acorn = null; } }
  if (_stripTs === undefined) {
    try {
      const m = require('module');
      _stripTs = typeof m.stripTypeScriptTypes === 'function' ? m.stripTypeScriptTypes : null;
      _SourceMap = typeof m.SourceMap === 'function' ? m.SourceMap : null;
    } catch { _stripTs = null; _SourceMap = null; }
  }
  return { acorn: _acorn, stripTs: _stripTs, SourceMap: _SourceMap };
}
function extractInlineSourceMap(code, SourceMap) {
  if (!SourceMap || typeof code !== 'string') return null;
  const m = SOURCE_MAP_RE.exec(code);
  if (!m) return null;
  try { return new SourceMap(JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'))); } catch { return null; }
}
function parseWithAcorn(code, ext) {
  const { acorn } = getParsers(); if (!acorn) return { ok: false, reason: 'parser_unavailable' };
  const o = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true };
  try { return { ok: true, code, program: acorn.parse(code, { ...o, sourceType: ext === '.cjs' ? 'script' : 'module' }) }; }
  catch { try { return { ok: true, code, program: acorn.parse(code, { ...o, sourceType: 'script' }) }; } catch { return { ok: false, reason: 'parse_error' }; } }
}
function stripTypeScript(stripTs, SourceMap, source) {
  try { return { code: stripTs(source, { mode: 'strip' }), sourceMap: null }; }
  catch (err) {
    if (err?.code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') {
      const code = stripTs(source, { mode: 'transform', sourceMap: true });
      return { code, sourceMap: extractInlineSourceMap(code, SourceMap) };
    }
    throw err;
  }
}
function parseSource(source, opts) {
  const filePath = String(opts.filePath || opts.filename || ''), ext = path.extname(filePath).toLowerCase();
  if (typeof opts.parseIndex?.parse === 'function') {
    const e = opts.parseIndex.parse(filePath, source);
    if (e && e.ok === false) return { ok: false, reason: String(e.reason || 'parse_error') };
    if (e?.ok && e.dialect === 'estree' && e.ast) return { ok: true, code: source, program: e.ast, sourceMap: null };
  }
  if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) return { ok: false, reason: 'file_too_large' };
  const { stripTs, SourceMap } = getParsers();
  if (TS_EXTS.has(ext)) {
    if (!stripTs) return { ok: false, reason: 'parser_unavailable' };
    try { const s = stripTypeScript(stripTs, SourceMap, source), r = parseWithAcorn(s.code, ext); return r.ok ? { ...r, sourceMap: s.sourceMap } : r; }
    catch { return { ok: false, reason: 'parse_error' }; }
  }
  const direct = parseWithAcorn(source, ext);
  if (direct.ok || ext || !stripTs) return direct;
  try { const s = stripTypeScript(stripTs, SourceMap, source), r = parseWithAcorn(s.code, '.ts'); return r.ok ? { ...r, sourceMap: s.sourceMap } : direct; }
  catch { return direct; }
}
const unwrap = (n) => { let c = n; while (c && (c.type === 'ChainExpression' || c.type === 'AwaitExpression')) c = c.expression || c.argument; return c; };
const propKeyName = (p) => (!p.computed && p.key?.type === 'Identifier' ? p.key.name : (p.key?.type === 'Literal' ? String(p.key.value) : null));
function exprKey(node) {
  const cur = unwrap(node); if (!cur) return null;
  if (cur.type === 'Identifier') return cur.name;
  const obj = cur.type === 'MemberExpression' ? exprKey(cur.object) : null;
  return !obj ? null : (!cur.computed && cur.property?.type === 'Identifier' ? `${obj}.${cur.property.name}` : (cur.computed && cur.property?.type === 'Literal' ? `${obj}.${cur.property.value}` : null));
}
const makeScope = (b) => ({ tainted: new Set(b?.tainted || []), safe: new Set(b?.safe || []), sanitized: new Map(b?.sanitized || []), locals: new Set() });
const isLocalKey = (s, k) => s.locals.has(k) || (k.includes('.') && s.locals.has(k.split('.')[0]));
const invalidateAncestors = (s, k, tainted) => { for (let i = k.lastIndexOf('.'); i > 0; i = k.lastIndexOf('.', i - 1)) { const p = k.slice(0, i); s.safe.delete(p); if (tainted && !REQ_ROOTS.has(p)) { s.tainted.add(p); s.sanitized.delete(p); } } };
const markSafe = (s, k) => { s.safe.add(k); s.tainted.delete(k); s.sanitized.delete(k); };
const markTainted = (s, k, dom = null) => { s.tainted.add(k); s.safe.delete(k); if (dom) s.sanitized.set(k, dom); else s.sanitized.delete(k); invalidateAncestors(s, k, true); };
const clearBinding = (s, k) => { s.tainted.delete(k); s.safe.delete(k); s.sanitized.delete(k); };
const clearProps = (s, n) => { const p = `${n}.`; for (const k of [...s.tainted, ...s.safe]) if (k.startsWith(p)) clearBinding(s, k); };
const applyMutation = (s, k, allSafe, anyTainted) => { if (!allSafe) clearProps(s, k); if (anyTainted) markTainted(s, k); else if (!allSafe) { clearBinding(s, k); invalidateAncestors(s, k, false); } };
const domainAccepts = (dom, ctx) => Boolean(dom && ctx && CONTEXT_DOMAINS[ctx]?.has(dom));
function unwrapCallee(node) {
  let c = unwrap(node);
  while (c?.type === 'SequenceExpression' && c.expressions?.length >= 2 && c.expressions.slice(0, -1).every((e) => e.type === 'Literal')) {
    c = unwrap(c.expressions[c.expressions.length - 1]);
  }
  return c;
}
function classifySanitizerName(name) {
  if (!name) return null;
  const direct = FUNC_DOMAINS.get(name);
  if (direct) return direct;
  if (HTML_ESCAPER_RE.test(name)) return 'html-attr';
  if (CSS_ESCAPER_RE.test(name)) return 'css';
  if (URL_SANITIZER_RE.test(name)) return 'url';
  if (SCRIPT_ESCAPER_RE.test(name)) return 'script';
  return null;
}
function getCallSanitizerDomain(callee) {
  const c = unwrapCallee(callee);
  if (!c) return null;
  if (c.type === 'Identifier') return classifySanitizerName(c.name);
  if (c.type === 'MemberExpression') {
    const exact = MEMBER_DOMAINS.get(exprKey(c));
    if (exact) return exact;
    if (!c.computed && c.property?.type === 'Identifier') {
      const dom = classifySanitizerName(c.property.name);
      if (dom && dom !== '*') return dom;
      if (dom === '*' && VALIDATOR_FN_RE.test(c.property.name)) return '*';
    }
  }
  return null;
}
function isDiagnosticSink(node) {
  const c = unwrapCallee(node.callee);
  if (!c) return false;
  if (node.type === 'NewExpression') {
    const name = c.type === 'Identifier' ? c.name : (!c.computed && c.property?.type === 'Identifier' ? c.property.name : '');
    return ERROR_CTOR_RE.test(name);
  }
  if (c.type === 'Identifier') return DIAG_FUNCS.has(c.name) || ERROR_CTOR_RE.test(c.name);
  if (c.type === 'MemberExpression' && !c.computed && c.property?.type === 'Identifier') {
    const prop = c.property.name, objKey = exprKey(c.object);
    if (exprKey(c) === 'process.emitWarning') return true;
    if (objKey && DIAG_RECEIVERS.has(objKey.split('.').pop()) && DIAG_METHODS.has(prop)) return true;
    if (DIAG_FUNCS.has(prop)) return true;
  }
  return false;
}
function mergeBranchTaint(branch, parent) {
  for (const name of branch.tainted) {
    if (isLocalKey(branch, name)) continue;
    const dom = branch.sanitized.get(name) || null;
    if (parent.tainted.has(name)) { if (parent.sanitized.get(name) !== dom) parent.sanitized.delete(name); } else markTainted(parent, name, dom);
  }
  for (const k of [...parent.safe]) if (!isLocalKey(branch, k) && !branch.safe.has(k)) parent.safe.delete(k);
}
function mergeBlockScope(bs, parent) {
  for (const k of bs.tainted) if (!isLocalKey(bs, k)) markTainted(parent, k, bs.sanitized.get(k) || null);
  for (const k of bs.safe) if (!isLocalKey(bs, k)) markSafe(parent, k);
  for (const k of [...parent.safe, ...parent.tainted]) if (!isLocalKey(bs, k) && !bs.safe.has(k) && !bs.tainted.has(k)) clearBinding(parent, k);
}
function isLtEscapingReplace(prop, args) {
  if (args.length < 2) return false;
  const [pat, rep] = [unwrap(args[0]), unwrap(args[1])];
  if (rep?.type !== 'Literal' || typeof rep.value !== 'string' || rep.value.includes('<') || /\$(?:&|[`']|\d|<)/.test(rep.value)) return false;
  if (prop === 'replaceAll' && pat?.type === 'Literal' && pat.value === '<') return true;
  const rx = (prop === 'replace' || prop === 'replaceAll') && pat?.type === 'Literal' ? pat.regex : null;
  const p = rx && rx.flags.includes('g') && !rx.flags.includes('y') && !rx.flags.includes('v') ? rx.pattern : null;
  return Boolean(p && (p === '<' || /^\[(?!\^)[^\]<]*<[^\]]*\]$/.test(p) || (!/[([\\*?{^]/.test(p) && p.split('|').every(Boolean) && p.split('|').includes('<'))));
}
function getExprSanitizerDomain(node, scope) {
  const cur = unwrap(node);
  if (!cur) return null;
  if (cur.type === 'Identifier') return scope.sanitized.get(cur.name) || null;
  if (cur.type !== 'CallExpression') return null;
  const dom = getCallSanitizerDomain(cur.callee);
  if (dom) return dom;
  const c = unwrap(cur.callee), prop = c?.type === 'MemberExpression' && !c.computed ? c.property?.name : null;
  const baseDom = prop ? getExprSanitizerDomain(c.object, scope) : null;
  if (baseDom === 'json' && isLtEscapingReplace(prop, cur.arguments || [])) return 'script';
  return baseDom && (SAFE_CHAIN_METHODS.has(prop) || ((prop === 'replace' || prop === 'replaceAll') && cur.arguments.length >= 2 && isSafeExpr(cur.arguments[1], scope))) ? baseDom : null;
}
function isDirectTaintSource(node) {
  const cur = unwrap(node);
  if (!cur) return false;
  if (cur.type === 'MemberExpression') {
    const key = exprKey(cur);
    if (!key) return isDirectTaintSource(cur.object);
    const parts = key.split('.');
    return REQ_ROOTS.has(parts[0])
      ? REQ_PROPS.has(parts[1]) || (parts[1] === 'request' && REQ_PROPS.has(parts[2])) || parts.includes('searchParams')
      : parts.includes('searchParams') || DESIGN_ROOTS.has(parts[0]);
  }
  if (cur.type === 'CallExpression' && cur.callee?.type === 'MemberExpression') {
    const prop = !cur.callee.computed ? (cur.callee.property?.name || '') : '', obj = cur.callee.object, objKey = exprKey(obj) || '';
    const isParams = objKey.endsWith('searchParams') || (obj?.type === 'MemberExpression' && obj.property?.name === 'searchParams');
    return ((prop === 'get' || prop === 'getAll') && (isParams || objKey === 'headers' || objKey === 'cookies')) || ((prop === 'get' || prop === 'header' || prop === 'param') && REQ_ROOTS.has(objKey));
  }
  return false;
}
function extractGuard(node) {
  const cur = unwrap(node);
  if (!cur) return null;
  if (cur.type === 'UnaryExpression' && cur.operator === '!') { const inner = extractGuard(cur.argument); return inner ? { negated: !inner.negated, targets: inner.targets } : null; }
  if (cur.type === 'CallExpression' && cur.arguments.length >= 1) {
    const target = exprKey(cur.arguments[0]), c = unwrap(cur.callee);
    if (target && ((c?.type === 'Identifier' && VALIDATOR_FN_RE.test(c.name)) || (c?.type === 'MemberExpression' && !c.computed && GUARD_METHODS.has(c.property?.name)))) return { negated: false, targets: [target] };
  }
  if (cur.type === 'BinaryExpression' && /^(?:===?|!==?)$/.test(cur.operator)) {
    const target = cur.right.type === 'Literal' ? exprKey(cur.left) : (cur.left.type === 'Literal' ? exprKey(cur.right) : null);
    return target ? { negated: cur.operator.startsWith('!'), targets: [target] } : null;
  }
  if (cur.type === 'LogicalExpression' && (cur.operator === '&&' || cur.operator === '||')) {
    const [l, r, pickNeg] = [extractGuard(cur.left), extractGuard(cur.right), cur.operator === '||'];
    const direct = [...(l && l.negated === pickNeg ? l.targets : []), ...(r && r.negated === pickNeg ? r.targets : [])];
    if (direct.length) return { negated: pickNeg, targets: [...new Set(direct)] };
    if (l && r && l.negated !== pickNeg && r.negated !== pickNeg) { const shared = l.targets.filter((t) => r.targets.includes(t)); if (shared.length) return { negated: !pickNeg, targets: shared }; }
  }
  return null;
}
function isSafeExpr(node, scope, context = null) {
  const cur = unwrap(node);
  if (!cur) return false;
  if (cur.type === 'Literal') return true;
  if (cur.type === 'ArrayExpression') return (cur.elements || []).every((el) => !el || isSafeExpr(el.type === 'SpreadElement' ? el.argument : el, scope, context));
  if (cur.type === 'ObjectExpression') return (cur.properties || []).every((p) => (p.type === 'SpreadElement' ? isSafeExpr(p.argument, scope, context) : (!p.computed || isSafeExpr(p.key, scope, context)) && isSafeExpr(p.value, scope, context)));
  if (cur.type === 'TemplateLiteral') return cur.expressions.every((e) => isSafeExpr(e, scope, context));
  if (cur.type === 'Identifier') return scope.safe.has(cur.name) || domainAccepts(scope.sanitized.get(cur.name), context);
  if (cur.type === 'MemberExpression') {
    if (!cur.computed && cur.property?.name === 'length') return true;
    const key = exprKey(cur);
    if (key && scope.tainted.has(key)) return domainAccepts(scope.sanitized.get(key), context);
    if (key && (scope.safe.has(key) || domainAccepts(scope.sanitized.get(key), context))) return true;
    return isSafeExpr(cur.object, scope, context) && (!cur.computed || isSafeExpr(cur.property, scope, context));
  }
  if (cur.type === 'UnaryExpression') return ['+', '-', '~', '!'].includes(cur.operator);
  if (cur.type === 'BinaryExpression') return cur.operator === '+' ? isSafeExpr(cur.left, scope, context) && isSafeExpr(cur.right, scope, context) : NUMERIC_BIN_OPS.has(cur.operator);
  if (cur.type === 'LogicalExpression') {
    const g = cur.operator === '&&' ? extractGuard(cur.left) : null;
    return cur.operator === '&&' ? isSafeExpr(cur.right, scope, context) || Boolean(g && !g.negated && g.targets.includes(exprKey(cur.right))) : isSafeExpr(cur.left, scope, context) && isSafeExpr(cur.right, scope, context);
  }
  if (cur.type === 'ConditionalExpression') {
    if (isSafeExpr(cur.consequent, scope, context) && isSafeExpr(cur.alternate, scope, context)) return true;
    const g = extractGuard(cur.test);
    return Boolean(g && ((!g.negated && g.targets.includes(exprKey(cur.consequent)) && isSafeExpr(cur.alternate, scope, context)) || (g.negated && g.targets.includes(exprKey(cur.alternate)) && isSafeExpr(cur.consequent, scope, context))));
  }
  if (cur.type === 'CallExpression') {
    const dom = getExprSanitizerDomain(cur, scope), c = unwrap(cur.callee);
    if (dom === '*' || domainAccepts(dom, context)) return true;
    if (SAFE_COLLECTION_BUILDERS.has(exprKey(c)) && cur.arguments.length >= 1 && isSafeExpr(cur.arguments[0], scope, context)) return true;
    if (c?.type === 'MemberExpression' && !c.computed && isSafeExpr(c.object, scope, context)) {
      const prop = c.property?.name;
      return SAFE_CHAIN_METHODS.has(prop) || ((prop === 'replace' || prop === 'replaceAll') && cur.arguments.length >= 2 && isSafeExpr(cur.arguments[1], scope)) || ((prop === 'join' || prop === 'concat') && (cur.arguments || []).every((a) => isSafeExpr(a, scope, context)));
    }
  }
  return false;
}
function isTaintedExpr(node, scope, context = null) {
  const cur = unwrap(node);
  if (!cur || isSafeExpr(cur, scope, context)) return false;
  if (isDirectTaintSource(cur)) return true;
  if (cur.type === 'Identifier') return scope.tainted.has(cur.name);
  if (cur.type === 'MemberExpression') { const key = exprKey(cur); return (key && scope.tainted.has(key)) || isTaintedExpr(cur.object, scope, context); }
  if (cur.type === 'ArrayExpression') return (cur.elements || []).some((el) => el && isTaintedExpr(el.type === 'SpreadElement' ? el.argument : el, scope, context));
  if (cur.type === 'ObjectExpression') return (cur.properties || []).some((p) => (p.type === 'SpreadElement' ? isTaintedExpr(p.argument, scope, context) : isTaintedExpr(p.value, scope, context) || (p.computed && isTaintedExpr(p.key, scope, context))));
  if (cur.type === 'LogicalExpression') return cur.operator === '&&' ? isTaintedExpr(cur.right, scope, context) : isTaintedExpr(cur.left, scope, context) || isTaintedExpr(cur.right, scope, context);
  if (cur.type === 'ConditionalExpression') return isTaintedExpr(cur.consequent, scope, context) || isTaintedExpr(cur.alternate, scope, context);
  if (cur.type === 'BinaryExpression') return cur.operator === '+' && (isTaintedExpr(cur.left, scope, context) || isTaintedExpr(cur.right, scope, context));
  if (cur.type === 'TemplateLiteral') return cur.expressions.some((e) => isTaintedExpr(e, scope, context));
  if (cur.type === 'NewExpression') return (cur.arguments || []).some((a) => isTaintedExpr(a, scope, context));
  if (cur.type === 'CallExpression') return (cur.callee?.type === 'MemberExpression' && isTaintedExpr(cur.callee.object, scope, context)) || (cur.arguments || []).some((a) => isTaintedExpr(a, scope, context));
  return false;
}
function lastTagIndex(str, re, skipSelfClosing) {
  let idx = -1; re.lastIndex = 0;
  for (let m = re.exec(str); m; m = re.exec(str)) if (!skipSelfClosing || !m[0].endsWith('/>')) idx = m.index;
  return idx;
}
function isCssDeclarationContext(before, after) {
  let openIdx = -1;
  for (let i = before.length - 1, d = 0; i >= 0; i -= 1) { if (before[i] === '}') d += 1; else if (before[i] === '{') { if (d === 0) { openIdx = i; break; } d -= 1; } }
  const closeIdx = openIdx >= 0 ? after.indexOf('}') : -1;
  if (openIdx < 0 || closeIdx < 0) return false;
  const inBlock = before.slice(openIdx + 1);
  let lastSemi = -1, paren = 0;
  CSS_DECL_TOK_RE.lastIndex = 0;
  for (let m = CSS_DECL_TOK_RE.exec(inBlock); m; m = CSS_DECL_TOK_RE.exec(inBlock)) {
    if (m[0] === '(') paren += 1; else if (m[0] === ')') paren = Math.max(0, paren - 1); else if (m[0] === ';' && paren === 0) lastSemi = m.index;
  }
  const curDecl = inBlock.slice(lastSemi + 1).replace(CSS_DECL_TOK_RE, (t) => (t.startsWith('/*') ? ' ' : t)), colonIdx = curDecl.indexOf(':'), beforeColon = colonIdx >= 0 ? curDecl.slice(0, colonIdx) : curDecl;
  if (colonIdx < 0 || !CSS_PROP_RE.test(curDecl.slice(0, colonIdx + 1))) return false;
  if ((beforeColon.match(/\(/g) || []).length > (beforeColon.match(/\)/g) || []).length || /["']\s*$/.test(beforeColon)) return false;
  const beforeOpen = before.slice(0, openIdx), rawSel = beforeOpen.slice(Math.max(beforeOpen.lastIndexOf('}'), beforeOpen.lastIndexOf('{'), beforeOpen.lastIndexOf(';')) + 1).trim();
  if (!rawSel || /[=:,([?]$/.test(rawSel) || rawSel.endsWith('=>') || NON_CSS_KEYWORD_RE.test(rawSel) || /(?:^|[^[]\s)=/.test(rawSel.replace(/\[[^\]]*\]/g, ''))) return false;
  const isSigilSel = /^[.#@:*&[]/.test(rawSel);
  if (!isSigilSel && !/^(?:[a-z]|__EXPR__)(?:[\s>+~,.:#[\]="'*a-zA-Z0-9_-]*)$/.test(rawSel)) return false;
  const restInBlock = after.slice(0, closeIdx), hasSemicolon = restInBlock.includes(';') || inBlock.includes(';');
  if (!hasSemicolon && /,\s*[a-zA-Z_$][\w$]*\s*:/.test(restInBlock)) return false;
  return hasSemicolon || isSigilSel || CSS_DISTINCT_PROP_RE.test(inBlock);
}
function detectTemplateContext(before, after) {
  const lastLt = before.lastIndexOf('<');
  if (lastLt > before.lastIndexOf('>')) {
    const tag = before.slice(lastLt), m = /^<(link|meta|script|style)(?=[\s>/]|$)/i.exec(tag);
    if (m) return `html-${m[1].toLowerCase()}-attr`;
    if (/^<[a-zA-Z][\w:-]*(?=[\s>/]|$)/.test(tag) && INLINE_STYLE_RE.test(tag)) return 'html-inline-style';
  }
  if (lastTagIndex(before, STYLE_OPEN_RE, true) > lastTagIndex(before, STYLE_CLOSE_RE, false)) return 'html-style-block';
  if (lastTagIndex(before, SCRIPT_OPEN_RE, true) > lastTagIndex(before, SCRIPT_CLOSE_RE, false)) return 'html-script-block';
  if (CSS_IMPORT_RE.test(before.slice(Math.max(before.lastIndexOf('\n'), before.lastIndexOf(';')) + 1))) return 'css-import';
  return isCssDeclarationContext(before, after) ? 'css-declaration' : null;
}
function alwaysExits(stmt) {
  if (!stmt) return false;
  return EXIT_STMTS.has(stmt.type) || (stmt.type === 'BlockStatement' ? (stmt.body || []).some(alwaysExits) : stmt.type === 'IfStatement' && Boolean(stmt.alternate && alwaysExits(stmt.consequent) && alwaysExits(stmt.alternate)));
}
function bindTarget(name, init, scope) {
  const cur = unwrap(init);
  clearProps(scope, name);
  if (cur?.type === 'ObjectExpression') {
    let allSafe = true, anyTainted = false;
    for (const p of cur.properties || []) {
      if (p.type === 'SpreadElement') { if (!isSafeExpr(p.argument, scope)) { allSafe = false; clearProps(scope, name); } if (isTaintedExpr(p.argument, scope)) anyTainted = true; continue; }
      const propName = propKeyName(p), valSafe = isSafeExpr(p.value, scope);
      if (propName) bindTarget(`${name}.${propName}`, p.value, scope); else if (!valSafe) clearProps(scope, name);
      if (!valSafe || (p.computed && !isSafeExpr(p.key, scope))) allSafe = false;
      if (isTaintedExpr(p.value, scope) || (p.computed && isTaintedExpr(p.key, scope))) anyTainted = true;
    }
    if (anyTainted) markTainted(scope, name); else if (allSafe) markSafe(scope, name); else { clearBinding(scope, name); invalidateAncestors(scope, name, false); }
    return;
  }
  if (isSafeExpr(cur, scope)) { markSafe(scope, name); return; }
  const dom = getExprSanitizerDomain(cur, scope);
  if (dom && dom !== '*') { if (isTaintedExpr(cur, scope)) markTainted(scope, name, dom); else markSafe(scope, name); return; }
  if (isTaintedExpr(cur, scope)) markTainted(scope, name); else { clearBinding(scope, name); invalidateAncestors(scope, name, false); }
}
function bindPattern(pat, init, scope, ctx, isBlockLocal, state = null) {
  if (!pat) return;
  const curInit = unwrap(init);
  if (pat.type === 'AssignmentPattern') {
    walkNode(pat.right, scope, ctx);
    const nextState = isTaintedExpr(pat.right, scope) ? { kind: 'tainted', dom: null } : (state?.kind === 'safe' || state?.kind === 'safe-param') && !isSafeExpr(pat.right, scope) ? { kind: 'clear' } : state;
    bindPattern(pat.left, curInit, scope, ctx, isBlockLocal, nextState); return;
  }
  if (pat.type === 'RestElement') { bindPattern(pat.argument, curInit, scope, ctx, isBlockLocal, state); return; }
  if (pat.type === 'ArrayPattern') {
    const elState = state?.key ? { ...state, key: null } : state;
    for (const el of pat.elements || []) if (el) bindPattern(el, curInit, scope, ctx, isBlockLocal, elState); return;
  }
  if (pat.type === 'ObjectPattern') {
    const baseKey = state ? (state.key || null) : (curInit ? exprKey(curInit) : null);
    for (const p of pat.properties || []) {
      const isRest = p.type === 'RestElement', target = isRest ? p.argument : p.value, propName = isRest ? null : propKeyName(p), propKey = baseKey && propName ? `${baseKey}.${propName}` : null;
      if (!isRest && p.computed) walkNode(p.key, scope, ctx);
      let next = state ? { ...state, key: propKey } : (propKey ? { kind: 'prop', key: propKey } : null);
      if (propName && baseKey && REQ_ROOTS.has(baseKey)) next = REQ_PROPS.has(propName) ? { kind: 'tainted', dom: null } : { kind: 'clear' };
      else if (propKey && scope.safe.has(propKey)) next = { kind: 'safe', key: propKey };
      else if (propKey && scope.tainted.has(propKey)) next = { kind: 'tainted', dom: scope.sanitized.get(propKey) || null, key: propKey };
      bindPattern(target, curInit, scope, ctx, isBlockLocal, next);
    } return;
  }
  if (pat.type !== 'Identifier') return;
  const n = pat.name;
  if (isBlockLocal) { scope.locals.add(n); clearProps(scope, n); }
  if (state?.kind === 'tainted') markTainted(scope, n, state.dom || null);
  else if (state?.kind === 'safe' || state?.kind === 'safe-param') markSafe(scope, n);
  else if (state?.kind === 'clear') clearBinding(scope, n);
  else if (state?.kind === 'param') { if (REQ_ROOTS.has(n)) clearBinding(scope, n); else markTainted(scope, n); }
  else if (curInit) bindTarget(n, curInit, scope); else clearBinding(scope, n);
}
function resolveLocation(expr, sourceMap) {
  const genLine = expr.loc?.start?.line || 1, genCol = expr.loc?.start?.column || 0;
  if (sourceMap && typeof sourceMap.findEntry === 'function') {
    const entry = sourceMap.findEntry(genLine - 1, genCol);
    if (entry && typeof entry.originalLine === 'number' && entry.originalLine >= 0) {
      return { line: entry.originalLine + 1, column: typeof entry.originalColumn === 'number' && entry.originalColumn >= 0 ? entry.originalColumn : genCol };
    }
  }
  return { line: genLine, column: genCol };
}
function inspectTemplate(node, scope, ctx) {
  if (!node.expressions?.length) return;
  const quasis = node.quasis.map((q) => (q.value?.cooked ?? q.value?.raw ?? ''));
  for (let i = 0, before = ''; i < node.expressions.length; i += 1) {
    before += quasis[i];
    const expr = node.expressions[i], context = detectTemplateContext(before, quasis.slice(i + 1).join('__EXPR__'));
    if (context && isTaintedExpr(expr, scope, context)) {
      const { line, column } = resolveLocation(expr, ctx.sourceMap);
      const raw = typeof expr.start === 'number' && typeof expr.end === 'number' ? ctx.code.slice(expr.start, expr.end).trim().slice(0, 80) : (exprKey(expr) || expr.type);
      const dedupKey = `${RULE_ID}\0${line}\0${context}\0${raw}`;
      if (!ctx.seen.has(dedupKey)) {
        ctx.seen.add(dedupKey);
        ctx.findings.push({ ruleId: RULE_ID, severity: 'warning', standing: 'advisory', line, column, context, expression: raw, message: `Unvalidated/unescaped value "${raw}" interpolated into ${context} template string` });
      }
    }
    walkNode(expr, scope, ctx);
    before += '__EXPR__';
  }
}
function walkIf(stmt, scope, ctx) {
  const g = extractGuard(stmt.test); walkNode(stmt.test, scope, ctx);
  const cons = makeScope(scope), alt = makeScope(scope);
  if (g) g.targets.forEach((t) => markSafe(g.negated ? alt : cons, t));
  walkNode(stmt.consequent, cons, ctx); if (stmt.alternate) walkNode(stmt.alternate, alt, ctx);
  const consExits = alwaysExits(stmt.consequent), altExits = Boolean(stmt.alternate && alwaysExits(stmt.alternate));
  if (consExits && altExits) return;
  if (!consExits) mergeBranchTaint(cons, scope); if (!altExits) mergeBranchTaint(alt, scope);
  const isSafe = (b, exits, k) => exits || (b.safe.has(k) && !b.tainted.has(k) && !isLocalKey(b, k));
  for (const key of new Set([...(g ? g.targets : []), ...(consExits ? [] : [...cons.safe].filter((k) => !isLocalKey(cons, k))), ...(altExits ? [] : [...alt.safe].filter((k) => !isLocalKey(alt, k)))])) if (isSafe(cons, consExits, key) && isSafe(alt, altExits, key)) markSafe(scope, key);
}
function walkFunction(node, scope, ctx, safeParams) {
  const child = makeScope(scope);
  for (const p of node.params || []) bindPattern(p, null, child, ctx, true, { kind: safeParams ? 'safe-param' : 'param' });
  walkNode(node.body, child, ctx);
}
function walkDiagnosticArg(arg, scope, ctx) {
  const cur = unwrap(arg);
  if (!cur) return;
  if (cur.type === 'TemplateLiteral') { for (const e of cur.expressions || []) walkDiagnosticArg(e, scope, ctx); return; }
  if (cur.type === 'BinaryExpression' && cur.operator === '+') { walkDiagnosticArg(cur.left, scope, ctx); walkDiagnosticArg(cur.right, scope, ctx); return; }
  if (cur.type === 'ConditionalExpression') { walkNode(cur.test, scope, ctx); walkDiagnosticArg(cur.consequent, scope, ctx); walkDiagnosticArg(cur.alternate, scope, ctx); return; }
  if (cur.type === 'LogicalExpression') { (cur.operator === '&&' ? walkNode : walkDiagnosticArg)(cur.left, scope, ctx); walkDiagnosticArg(cur.right, scope, ctx); return; }
  walkNode(arg, scope, ctx);
}
function walkNode(node, scope, ctx) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'IfStatement') { walkIf(node, scope, ctx); return; }
  if (node.type === 'Program') { for (const s of node.body || []) walkNode(s, scope, ctx); return; }
  if (node.type === 'BlockStatement') { const bs = makeScope(scope); for (const s of node.body || []) walkNode(s, bs, ctx); mergeBlockScope(bs, scope); return; }
  if (node.type === 'LabeledStatement') { const ls = makeScope(scope); walkNode(node.body, ls, ctx); mergeBranchTaint(ls, scope); return; }
  if (node.type === 'SwitchStatement') { walkNode(node.discriminant, scope, ctx); for (const sc of node.cases || []) { if (sc.test) walkNode(sc.test, scope, ctx); const cs = makeScope(scope); for (const st of sc.consequent || []) walkNode(st, cs, ctx); mergeBranchTaint(cs, scope); } return; }
  if (node.type === 'TryStatement') { const ts = makeScope(scope); walkNode(node.block, ts, ctx); mergeBranchTaint(ts, scope); if (node.handler) { const hs = makeScope(scope); if (node.handler.param) bindPattern(node.handler.param, null, hs, ctx, true); walkNode(node.handler.body, hs, ctx); mergeBranchTaint(hs, scope); } if (node.finalizer) walkNode(node.finalizer, scope, ctx); return; }
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') { walkFunction(node, scope, ctx, false); return; }
  if (node.type === 'VariableDeclaration') { const loc = node.kind === 'let' || node.kind === 'const'; for (const d of node.declarations || []) { if (d.init) walkNode(d.init, scope, ctx); bindPattern(d.id, d.init, scope, ctx, loc); } return; }
  if (node.type === 'ForOfStatement' || node.type === 'ForInStatement') { walkNode(node.right, scope, ctx); const ls = makeScope(scope), isD = node.left?.type === 'VariableDeclaration', pat = isD ? node.left.declarations?.[0]?.id : node.left; bindPattern(pat, node.right, ls, ctx, isD && (node.left.kind === 'let' || node.left.kind === 'const')); walkNode(node.body, ls, ctx); mergeBranchTaint(ls, scope); return; }
  if (node.type === 'ForStatement' || node.type === 'WhileStatement' || node.type === 'DoWhileStatement') { const ls = makeScope(scope); for (const part of node.type === 'ForStatement' ? [node.init, node.test, node.body, node.update] : (node.type === 'WhileStatement' ? [node.test, node.body] : [node.body, node.test])) walkNode(part, ls, ctx); mergeBranchTaint(ls, scope); return; }
  if (node.type === 'AssignmentExpression') {
    walkNode(node.right, scope, ctx);
    const key = exprKey(node.left);
    if (!key) {
      if (node.left?.type === 'MemberExpression') {
        walkNode(node.left, scope, ctx); let t = node.left, keyTainted = false;
        while (t?.type === 'MemberExpression' && !exprKey(t)) { if (t.computed && isTaintedExpr(t.property, scope)) keyTainted = true; t = unwrap(t.object); }
        const objKey = exprKey(t);
        if (objKey && !NUMERIC_ASSIGN_OPS.has(node.operator)) applyMutation(scope, objKey, isSafeExpr(node.right, scope), isTaintedExpr(node.right, scope) || keyTainted);
      } else if (node.operator === '=') bindPattern(node.left, node.right, scope, ctx, false);
      return;
    }
    if (node.operator === '=') bindTarget(key, node.right, scope); else if (NUMERIC_ASSIGN_OPS.has(node.operator)) markSafe(scope, key); else if (isTaintedExpr(node.right, scope)) markTainted(scope, key); return;
  }
  if (node.type === 'NewExpression') {
    walkNode(node.callee, scope, ctx);
    const diag = isDiagnosticSink(node);
    for (const arg of node.arguments || []) (diag ? walkDiagnosticArg : walkNode)(arg, scope, ctx);
    return;
  }
  if (node.type === 'CallExpression') {
    walkNode(node.callee, scope, ctx);
    const c = unwrap(node.callee), isMem = c?.type === 'MemberExpression' && !c.computed, args = node.arguments || [];
    if (isDiagnosticSink(node)) { args.forEach((arg) => walkDiagnosticArg(arg, scope, ctx)); return; }
    const isSafeIter = Boolean(isMem && ITER_METHODS.has(c.property?.name) && isSafeExpr(c.object, scope) && (!['reduce', 'reduceRight'].includes(c.property.name) || args.length < 2 || isSafeExpr(args[1], scope)));
    args.forEach((arg, idx) => (isSafeIter && idx === 0 && (arg?.type === 'ArrowFunctionExpression' || arg?.type === 'FunctionExpression') ? walkFunction(arg, scope, ctx, true) : walkNode(arg, scope, ctx)));
    if (isMem && MUTATING_ARRAY_METHODS.has(c.property?.name)) { const k = exprKey(c.object); if (k && args.some((a) => isTaintedExpr(a, scope))) markTainted(scope, k); }
    if (exprKey(c) === 'Object.assign' && args.length >= 2) {
      const targetKey = exprKey(args[0]), srcs = args.slice(1).map((a) => (a?.type === 'SpreadElement' ? a.argument : a));
      if (targetKey) applyMutation(scope, targetKey, srcs.every((a) => isSafeExpr(a, scope)), srcs.some((a) => isTaintedExpr(a, scope)));
    } return;
  }
  if (node.type === 'TemplateLiteral') { inspectTemplate(node, scope, ctx); return; }
  for (const [key, val] of Object.entries(node)) { if (key === 'loc' || key === 'start' || key === 'end') continue; if (Array.isArray(val)) val.forEach((child) => walkNode(child, scope, ctx)); else if (val?.type) walkNode(val, scope, ctx); }
}
function analyzeDesignTemplateInjection(source, options) {
  if (typeof source !== 'string') return { status: 'not_checked', checked: false, unparsed: true, reason: 'invalid_source', findings: [] };
  const parsed = parseSource(source, options && typeof options === 'object' ? options : {});
  if (!parsed.ok) return { status: 'not_checked', checked: false, unparsed: true, reason: parsed.reason, findings: [] };
  const ctx = { code: parsed.code, sourceMap: parsed.sourceMap || null, findings: [], seen: new Set() }; walkNode(parsed.program, makeScope(null), ctx);
  return { status: ctx.findings.length > 0 ? 'found' : 'clean', checked: true, unparsed: false, reason: null, findings: ctx.findings };
}
module.exports = { analyzeDesignTemplateInjection, RULE_ID, MAX_SOURCE_BYTES };
