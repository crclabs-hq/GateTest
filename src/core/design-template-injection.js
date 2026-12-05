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
const CONTEXT_DOMAINS = {
  'html-link-attr': setOf('html-attr url url-param'), 'html-meta-attr': setOf('html-attr url url-param'),
  'html-script-attr': setOf('html-attr url url-param'), 'html-style-attr': setOf('html-attr css url url-param'),
  'html-inline-style': setOf('css url'), 'html-style-block': setOf('css'), 'html-script-block': setOf('script'),
  'css-import': setOf('css url'), 'css-declaration': setOf('css'),
};
const SAFE_CHAIN_METHODS = setOf('trim toLowerCase toUpperCase toString toFixed slice'), SAFE_COLLECTION_BUILDERS = setOf('Object.keys Object.values Object.entries Array.from');
const ITER_METHODS = setOf('map forEach filter flatMap reduce reduceRight some every find findIndex sort'), MUTATING_ARRAY_METHODS = setOf('push unshift splice');
const NUMERIC_BIN_OPS = setOf('- * / % ** << >> >>> & | ^ === !== == != < <= > >='), NUMERIC_ASSIGN_OPS = setOf('-= *= /= %= **= &= |= ^= <<= >>= >>>=');
const EXIT_STMTS = setOf('ReturnStatement ThrowStatement BreakStatement ContinueStatement'), GUARD_METHODS = setOf('has includes test');
const VALIDATOR_FN_RE = /^(?:validate|isValid|isSafe|isAllowed)[A-Z_]/, INLINE_STYLE_RE = /\bstyle\s*=\s*(?:"[^"]*|'[^']*)$/i, CSS_IMPORT_RE = /@import\s+(?:url\s*\()?[^;\n]*$/i;
const CSS_PROP_RE = /(?:^|[\s;{])(?:--[a-zA-Z0-9_-]+|font-family|font-size|background(?:-image|-color)?|color|content|src|cursor|animation|transition)\s*:\s*[^;{}]*$/i;
const CSS_DISTINCT_PROP_RE = /(?:^|[\s;{])(?:--[a-zA-Z0-9_-]+|font-family|font-size|background-image|background-color)\s*:/i;
const STYLE_OPEN_RE = /<style(?=[\s>])[^>]*>/gi, STYLE_CLOSE_RE = /<\/style(?=[\s>])/gi, SCRIPT_OPEN_RE = /<script(?=[\s>])[^>]*>/gi, SCRIPT_CLOSE_RE = /<\/script(?=[\s>])/gi;
const NON_CSS_KEYWORD_RE = /^(?:const|let|var|return|throw|export|import|function|class|if|else|for|while|switch|case|try|catch|finally|new|typeof|await|yield|query|mutation|subscription|fragment)\b/;

let _acorn, _stripTs;
function getParsers() {
  if (_acorn === undefined) { try { _acorn = require('acorn'); } catch { _acorn = null; } }
  if (_stripTs === undefined) { try { const m = require('module'); _stripTs = typeof m.stripTypeScriptTypes === 'function' ? m.stripTypeScriptTypes : null; } catch { _stripTs = null; } }
  return { acorn: _acorn, stripTs: _stripTs };
}
function parseWithAcorn(code, ext) {
  const { acorn } = getParsers();
  if (!acorn) return { ok: false, reason: 'parser_unavailable' };
  const o = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true };
  try { return { ok: true, code, program: acorn.parse(code, { ...o, sourceType: ext === '.cjs' ? 'script' : 'module' }) }; }
  catch { try { return { ok: true, code, program: acorn.parse(code, { ...o, sourceType: 'script' }) }; } catch { return { ok: false, reason: 'parse_error' }; } }
}
function parseSource(source, opts) {
  const filePath = String(opts.filePath || opts.filename || ''), ext = path.extname(filePath).toLowerCase();
  if (typeof opts.parseIndex?.parse === 'function') {
    const entry = opts.parseIndex.parse(filePath, source);
    if (entry && entry.ok === false) return { ok: false, reason: String(entry.reason || 'parse_error') };
    if (entry?.ok && entry.dialect === 'estree' && entry.ast) return { ok: true, code: source, program: entry.ast };
  }
  if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) return { ok: false, reason: 'file_too_large' };
  const { stripTs } = getParsers();
  if (TS_EXTS.has(ext)) {
    if (!stripTs) return { ok: false, reason: 'parser_unavailable' };
    try { return parseWithAcorn(stripTs(source, { mode: 'strip' }), ext); } catch { return { ok: false, reason: 'parse_error' }; }
  }
  const direct = parseWithAcorn(source, ext);
  if (direct.ok || ext || !stripTs) return direct;
  try { return parseWithAcorn(stripTs(source, { mode: 'strip' }), '.ts'); } catch { return direct; }
}
const unwrap = (n) => { let c = n; while (c && (c.type === 'ChainExpression' || c.type === 'AwaitExpression')) c = c.expression || c.argument; return c; };
const propKeyName = (p) => (!p.computed && p.key?.type === 'Identifier' ? p.key.name : (p.key?.type === 'Literal' ? String(p.key.value) : null));
function exprKey(node) {
  const cur = unwrap(node);
  if (!cur) return null;
  if (cur.type === 'Identifier') return cur.name;
  const obj = cur.type === 'MemberExpression' ? exprKey(cur.object) : null;
  if (!obj) return null;
  return !cur.computed && cur.property?.type === 'Identifier' ? `${obj}.${cur.property.name}` : (cur.computed && cur.property?.type === 'Literal' ? `${obj}.${cur.property.value}` : null);
}
function collectPatternBindings(pat, scope, out, defaultTainted = false) {
  if (!pat) return;
  if (pat.type === 'Identifier') out.push({ name: pat.name, defaultTainted });
  else if (pat.type === 'AssignmentPattern') collectPatternBindings(pat.left, scope, out, defaultTainted || isTaintedExpr(pat.right, scope));
  else if (pat.type === 'RestElement') collectPatternBindings(pat.argument, scope, out, defaultTainted);
  else if (pat.type === 'ObjectPattern') (pat.properties || []).forEach((p) => collectPatternBindings(p.type === 'RestElement' ? p.argument : p.value, scope, out, defaultTainted));
  else if (pat.type === 'ArrayPattern') (pat.elements || []).forEach((el) => collectPatternBindings(el, scope, out, defaultTainted));
}
const makeScope = (b) => ({ tainted: new Set(b?.tainted || []), safe: new Set(b?.safe || []), sanitized: new Map(b?.sanitized || []), locals: new Set() });
const isLocalKey = (s, k) => s.locals.has(k) || (k.includes('.') && s.locals.has(k.split('.')[0]));
const markSafe = (s, k) => { s.safe.add(k); s.tainted.delete(k); s.sanitized.delete(k); };
const markTainted = (s, k, dom = null) => { s.tainted.add(k); s.safe.delete(k); if (dom) s.sanitized.set(k, dom); else s.sanitized.delete(k); };
const clearBinding = (s, k) => { s.tainted.delete(k); s.safe.delete(k); s.sanitized.delete(k); };
const clearProps = (s, n) => { const p = `${n}.`; for (const k of [...s.tainted, ...s.safe]) if (k.startsWith(p)) clearBinding(s, k); };
const domainAccepts = (dom, ctx) => Boolean(dom && ctx && CONTEXT_DOMAINS[ctx]?.has(dom));
const getCallSanitizerDomain = (callee) => { const c = unwrap(callee); return !c ? null : (c.type === 'Identifier' ? (FUNC_DOMAINS.get(c.name) || null) : (MEMBER_DOMAINS.get(exprKey(c)) || null)); };
function mergeBranchTaint(branch, parent) {
  for (const name of branch.tainted) {
    if (isLocalKey(branch, name)) continue;
    const dom = branch.sanitized.get(name) || null;
    if (parent.tainted.has(name)) { if (parent.sanitized.get(name) !== dom) parent.sanitized.delete(name); }
    else markTainted(parent, name, dom);
  }
}
function mergeBlockScope(bs, parent) {
  for (const k of bs.tainted) if (!isLocalKey(bs, k)) markTainted(parent, k, bs.sanitized.get(k) || null);
  for (const k of bs.safe) if (!isLocalKey(bs, k)) markSafe(parent, k);
  for (const k of [...parent.safe, ...parent.tainted]) if (!isLocalKey(bs, k) && !bs.safe.has(k) && !bs.tainted.has(k)) clearBinding(parent, k);
}
function isLtEscapingReplace(prop, args) {
  if (args.length < 2) return false;
  const [pat, rep] = [unwrap(args[0]), unwrap(args[1])];
  if (rep?.type !== 'Literal' || typeof rep.value !== 'string' || rep.value.includes('<')) return false;
  if (prop === 'replaceAll' && pat?.type === 'Literal' && pat.value === '<') return true;
  const p = (prop === 'replace' || prop === 'replaceAll') && pat?.type === 'Literal' && pat.regex?.flags.includes('g') ? pat.regex.pattern : null;
  return Boolean(p && (p === '<' || /^\[(?!\^)[^\]]*<[^\]]*\]$/.test(p) || (!p.includes('(') && p.split('|').includes('<'))));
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
  if (cur.type === 'LogicalExpression') {
    const [l, r, pickNeg] = [extractGuard(cur.left), extractGuard(cur.right), cur.operator === '||'];
    const direct = [...(l && l.negated === pickNeg ? l.targets : []), ...(r && r.negated === pickNeg ? r.targets : [])];
    if (direct.length) return { negated: pickNeg, targets: [...new Set(direct)] };
    if (l && r && l.negated !== pickNeg && r.negated !== pickNeg) {
      const shared = l.targets.filter((t) => r.targets.includes(t));
      if (shared.length) return { negated: !pickNeg, targets: shared };
    }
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
  if (cur.type === 'ObjectExpression') return (cur.properties || []).some((p) => isTaintedExpr(p.type === 'SpreadElement' ? p.argument : p.value, scope, context));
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
  for (let m = re.exec(str); m; m = re.exec(str)) { if (!skipSelfClosing || !m[0].endsWith('/>')) idx = m.index; }
  return idx;
}
function isCssDeclarationContext(before, after) {
  let openIdx = -1;
  for (let i = before.length - 1, d = 0; i >= 0; i -= 1) { if (before[i] === '}') d += 1; else if (before[i] === '{') { if (d === 0) { openIdx = i; break; } d -= 1; } }
  const closeIdx = openIdx >= 0 ? after.indexOf('}') : -1;
  if (openIdx < 0 || closeIdx < 0) return false;
  const inBlock = before.slice(openIdx + 1);
  if (!CSS_PROP_RE.test(inBlock)) return false;
  const beforeColon = inBlock.includes(':') ? inBlock.slice(0, inBlock.lastIndexOf(':')) : inBlock;
  if ((beforeColon.match(/\(/g) || []).length > (beforeColon.match(/\)/g) || []).length || /["']\s*$/.test(beforeColon)) return false;
  const beforeOpen = before.slice(0, openIdx);
  const rawSel = beforeOpen.slice(Math.max(beforeOpen.lastIndexOf('}'), beforeOpen.lastIndexOf('{'), beforeOpen.lastIndexOf(';')) + 1).trim();
  if (!rawSel || /[=:,(\[?]$/.test(rawSel) || rawSel.endsWith('=>') || NON_CSS_KEYWORD_RE.test(rawSel) || /(?:^|[^\[]\s)=/.test(rawSel.replace(/\[[^\]]*\]/g, ''))) return false;
  const isSigilSel = /^[.#@:*&\[]/.test(rawSel);
  if (!isSigilSel && !/^(?:[a-z][a-z0-9-]*|__EXPR__)(?:[\s>+~,.:#\[\]="'*a-zA-Z0-9_-]*)$/.test(rawSel)) return false;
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
  if (CSS_IMPORT_RE.test(before)) return 'css-import';
  return isCssDeclarationContext(before, after) ? 'css-declaration' : null;
}
function alwaysExits(stmt) {
  if (!stmt) return false;
  if (EXIT_STMTS.has(stmt.type)) return true;
  if (stmt.type === 'BlockStatement') return (stmt.body || []).some(alwaysExits);
  return stmt.type === 'IfStatement' && Boolean(stmt.alternate && alwaysExits(stmt.consequent) && alwaysExits(stmt.alternate));
}
function bindTarget(name, init, scope) {
  const cur = unwrap(init);
  clearProps(scope, name);
  if (isSafeExpr(cur, scope)) { markSafe(scope, name); return; }
  if (cur?.type === 'ObjectExpression') {
    let anyTainted = false;
    for (const p of cur.properties || []) {
      if (p.type === 'SpreadElement') { if (isTaintedExpr(p.argument, scope)) anyTainted = true; continue; }
      const propName = propKeyName(p);
      if (propName) bindTarget(`${name}.${propName}`, p.value, scope);
      if (isTaintedExpr(p.value, scope) || (p.computed && isTaintedExpr(p.key, scope))) anyTainted = true;
    }
    if (anyTainted) markTainted(scope, name); else clearBinding(scope, name);
    return;
  }
  const dom = getExprSanitizerDomain(cur, scope);
  if (dom && dom !== '*') { if (isTaintedExpr(cur, scope)) markTainted(scope, name, dom); else markSafe(scope, name); return; }
  if (isTaintedExpr(cur, scope)) markTainted(scope, name); else clearBinding(scope, name);
}
function bindPattern(pat, init, scope, isBlockLocal) {
  const curInit = unwrap(init);
  if (pat?.type === 'ObjectPattern' && curInit) {
    const initKey = exprKey(curInit);
    for (const p of pat.properties || []) {
      const bindings = [], propName = p.type === 'RestElement' ? null : propKeyName(p), propKey = initKey && propName ? `${initKey}.${propName}` : null;
      collectPatternBindings(p.type === 'RestElement' ? p.argument : p.value, scope, bindings);
      for (const { name: n, defaultTainted } of bindings) {
        if (isBlockLocal) { scope.locals.add(n); clearProps(scope, n); }
        if (defaultTainted) { markTainted(scope, n); continue; }
        if (propName && initKey && REQ_ROOTS.has(initKey)) { if (REQ_PROPS.has(propName)) markTainted(scope, n); else clearBinding(scope, n); }
        else if (propKey && scope.safe.has(propKey)) markSafe(scope, n);
        else if (propKey && scope.tainted.has(propKey)) markTainted(scope, n, scope.sanitized.get(propKey) || null);
        else bindTarget(n, curInit, scope);
      }
    }
    return;
  }
  const bindings = [];
  collectPatternBindings(pat, scope, bindings);
  for (const { name: n, defaultTainted } of bindings) {
    if (isBlockLocal) { scope.locals.add(n); clearProps(scope, n); }
    if (defaultTainted) markTainted(scope, n); else if (curInit) bindTarget(n, curInit, scope); else clearBinding(scope, n);
  }
}
function walkPatternDefaults(pat, scope, ctx) {
  if (!pat || typeof pat !== 'object') return;
  if (pat.type === 'AssignmentPattern') { walkNode(pat.right, scope, ctx); walkPatternDefaults(pat.left, scope, ctx); }
  else if (pat.type === 'RestElement') walkPatternDefaults(pat.argument, scope, ctx);
  else if (pat.type === 'ObjectPattern') (pat.properties || []).forEach((p) => walkPatternDefaults(p.type === 'RestElement' ? p.argument : p.value, scope, ctx));
  else if (pat.type === 'ArrayPattern') (pat.elements || []).forEach((el) => walkPatternDefaults(el, scope, ctx));
}
function inspectTemplate(node, scope, ctx) {
  if (!node.expressions?.length) return;
  const quasis = node.quasis.map((q) => (q.value?.cooked ?? q.value?.raw ?? ''));
  for (let i = 0, before = ''; i < node.expressions.length; i += 1) {
    before += quasis[i];
    const expr = node.expressions[i], context = detectTemplateContext(before, quasis.slice(i + 1).join('__EXPR__'));
    if (context && isTaintedExpr(expr, scope, context)) {
      const raw = typeof expr.start === 'number' && typeof expr.end === 'number' ? ctx.code.slice(expr.start, expr.end).trim().slice(0, 80) : (exprKey(expr) || expr.type);
      ctx.findings.push({ ruleId: RULE_ID, severity: 'warning', standing: 'advisory', line: expr.loc?.start?.line || 1, column: expr.loc?.start?.column || 0, context, expression: raw, message: `Unvalidated/unescaped value "${raw}" interpolated into ${context} template string` });
    }
    walkNode(expr, scope, ctx);
    before += '__EXPR__';
  }
}
function walkIf(stmt, scope, ctx) {
  const g = extractGuard(stmt.test);
  walkNode(stmt.test, scope, ctx);
  const cons = makeScope(scope), alt = makeScope(scope);
  if (g && !g.negated) g.targets.forEach((t) => markSafe(cons, t));
  if (g && g.negated) g.targets.forEach((t) => markSafe(alt, t));
  walkNode(stmt.consequent, cons, ctx);
  if (stmt.alternate) walkNode(stmt.alternate, alt, ctx);
  const consExits = alwaysExits(stmt.consequent), altExits = Boolean(stmt.alternate && alwaysExits(stmt.alternate));
  if (consExits && altExits) return;
  if (!consExits) mergeBranchTaint(cons, scope);
  if (!altExits) mergeBranchTaint(alt, scope);
  const isSafe = (b, exits, k) => exits || (b.safe.has(k) && !b.tainted.has(k) && !isLocalKey(b, k));
  for (const key of new Set([...(g ? g.targets : []), ...(consExits ? [] : [...cons.safe].filter((k) => !isLocalKey(cons, k))), ...(altExits ? [] : [...alt.safe].filter((k) => !isLocalKey(alt, k)))])) {
    if (isSafe(cons, consExits, key) && isSafe(alt, altExits, key)) markSafe(scope, key);
  }
}
function walkFunction(node, scope, ctx, safeParams) {
  const child = makeScope(scope);
  for (const p of node.params || []) {
    walkPatternDefaults(p, child, ctx);
    const bindings = [];
    collectPatternBindings(p, child, bindings);
    for (const { name: n, defaultTainted } of bindings) { child.locals.add(n); clearProps(child, n); if (safeParams && !defaultTainted) markSafe(child, n); else if (defaultTainted || !REQ_ROOTS.has(n)) markTainted(child, n); }
  }
  walkNode(node.body, child, ctx);
}
function walkNode(node, scope, ctx) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'IfStatement') { walkIf(node, scope, ctx); return; }
  if (node.type === 'Program') { for (const s of node.body || []) walkNode(s, scope, ctx); return; }
  if (node.type === 'BlockStatement') { const bs = makeScope(scope); for (const s of node.body || []) walkNode(s, bs, ctx); mergeBlockScope(bs, scope); return; }
  if (node.type === 'LabeledStatement') { const ls = makeScope(scope); walkNode(node.body, ls, ctx); mergeBranchTaint(ls, scope); return; }
  if (node.type === 'SwitchStatement') {
    walkNode(node.discriminant, scope, ctx);
    for (const sc of node.cases || []) { if (sc.test) walkNode(sc.test, scope, ctx); const cs = makeScope(scope); for (const st of sc.consequent || []) walkNode(st, cs, ctx); mergeBranchTaint(cs, scope); }
    return;
  }
  if (node.type === 'TryStatement') {
    const ts = makeScope(scope); walkNode(node.block, ts, ctx); mergeBranchTaint(ts, scope);
    if (node.handler) { const hs = makeScope(scope); if (node.handler.param) { walkPatternDefaults(node.handler.param, hs, ctx); bindPattern(node.handler.param, null, hs, true); } walkNode(node.handler.body, hs, ctx); mergeBranchTaint(hs, scope); }
    if (node.finalizer) walkNode(node.finalizer, scope, ctx); return;
  }
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') { walkFunction(node, scope, ctx, false); return; }
  if (node.type === 'VariableDeclaration') {
    const isBlockLocal = node.kind === 'let' || node.kind === 'const';
    for (const d of node.declarations || []) { walkPatternDefaults(d.id, scope, ctx); if (d.init) walkNode(d.init, scope, ctx); bindPattern(d.id, d.init, scope, isBlockLocal); } return;
  }
  if (node.type === 'ForOfStatement' || node.type === 'ForInStatement') {
    walkNode(node.right, scope, ctx);
    const ls = makeScope(scope), isDecl = node.left?.type === 'VariableDeclaration', pat = isDecl ? node.left.declarations?.[0]?.id : node.left;
    walkPatternDefaults(pat, ls, ctx); bindPattern(pat, node.right, ls, isDecl && (node.left.kind === 'let' || node.left.kind === 'const'));
    walkNode(node.body, ls, ctx); mergeBranchTaint(ls, scope); return;
  }
  if (node.type === 'ForStatement' || node.type === 'WhileStatement' || node.type === 'DoWhileStatement') {
    const ls = makeScope(scope);
    for (const part of node.type === 'ForStatement' ? [node.init, node.test, node.body, node.update] : (node.type === 'WhileStatement' ? [node.test, node.body] : [node.body, node.test])) walkNode(part, ls, ctx);
    mergeBranchTaint(ls, scope); return;
  }
  if (node.type === 'AssignmentExpression') {
    walkNode(node.right, scope, ctx);
    const key = exprKey(node.left);
    if (!key) { if (node.operator === '=') { walkPatternDefaults(node.left, scope, ctx); bindPattern(node.left, node.right, scope, false); } return; }
    if (node.operator === '=') bindTarget(key, node.right, scope); else if (NUMERIC_ASSIGN_OPS.has(node.operator)) markSafe(scope, key); else if (isTaintedExpr(node.right, scope)) markTainted(scope, key); return;
  }
  if (node.type === 'CallExpression') {
    walkNode(node.callee, scope, ctx);
    const c = unwrap(node.callee), isMem = c?.type === 'MemberExpression' && !c.computed;
    const isSafeIter = Boolean(isMem && ITER_METHODS.has(c.property?.name) && isSafeExpr(c.object, scope) && (!['reduce', 'reduceRight'].includes(c.property.name) || node.arguments.length < 2 || isSafeExpr(node.arguments[1], scope)));
    if (isMem && MUTATING_ARRAY_METHODS.has(c.property?.name)) { const k = exprKey(c.object); if (k && (node.arguments || []).some((a) => isTaintedExpr(a, scope))) markTainted(scope, k); }
    (node.arguments || []).forEach((arg, idx) => (isSafeIter && idx === 0 && (arg?.type === 'ArrowFunctionExpression' || arg?.type === 'FunctionExpression') ? walkFunction(arg, scope, ctx, true) : walkNode(arg, scope, ctx))); return;
  }
  if (node.type === 'TemplateLiteral') { inspectTemplate(node, scope, ctx); return; }
  for (const [key, val] of Object.entries(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    if (Array.isArray(val)) val.forEach((child) => walkNode(child, scope, ctx)); else if (val?.type) walkNode(val, scope, ctx);
  }
}
function analyzeDesignTemplateInjection(source, options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof source !== 'string') return { status: 'not_checked', checked: false, unparsed: true, reason: 'invalid_source', findings: [] };
  const parsed = parseSource(source, opts);
  if (!parsed.ok) return { status: 'not_checked', checked: false, unparsed: true, reason: parsed.reason, findings: [] };
  const ctx = { code: parsed.code, findings: [] };
  walkNode(parsed.program, makeScope(null), ctx);
  return { status: ctx.findings.length > 0 ? 'found' : 'clean', checked: true, unparsed: false, reason: null, findings: ctx.findings };
}
module.exports = { analyzeDesignTemplateInjection, RULE_ID, MAX_SOURCE_BYTES };
