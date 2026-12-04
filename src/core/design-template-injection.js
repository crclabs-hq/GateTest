'use strict';
/**
 * AST analyzer for HTML/CSS design-data template injection (GT-F.147).
 * Uses Acorn + Node's `stripTypeScriptTypes`; reports `clean` / `found` / `not_checked`.
 */
const path = require('path');

const RULE_ID = 'security:design-template-injection';
const TS_EXTS = new Set(['.ts', '.mts', '.cts']);
const REQ_ROOTS = new Set('req request ctx'.split(' '));
const REQ_PROPS = new Set('query body params headers cookies'.split(' '));
const DESIGN_ROOTS = new Set('req request ctx params props theme design config tokens designTokens styles styleConfig input data query body searchParams url'.split(' '));
const SAFE_FUNCS = new Set('escapeHtml escapeHTML escHtml escHTML htmlEscape escapeHtmlAttr escapeAttr escapeAttribute escapeCss escapeCSS cssEscape encodeURIComponent encodeURI sanitizeHtml sanitizeHTML sanitizeUrl sanitizeURL sanitizeCss sanitizeCSS sanitizeFont sanitizeColor validateFont validateColor validateCss validateUrl Number parseInt parseFloat Boolean'.split(' '));
const SAFE_MEMBER_CALLS = new Set('CSS.escape DOMPurify.sanitize purify.sanitize he.encode he.escape validator.escape _.escape lodash.escape Number.parseInt Number.parseFloat Math.round Math.floor Math.ceil Math.abs Math.min Math.max Math.trunc'.split(' '));
const SAFE_CHAIN_METHODS = new Set('trim toLowerCase toUpperCase toString toFixed slice'.split(' '));
const NUMERIC_BIN_OPS = new Set(['-', '*', '/', '%', '**', '<<', '>>', '>>>', '&', '|', '^', '===', '!==', '==', '!=', '<', '<=', '>', '>=']);
const EXIT_STMTS = new Set(['ReturnStatement', 'ThrowStatement', 'BreakStatement', 'ContinueStatement']);
const GUARD_METHODS = new Set(['has', 'includes', 'test']);
const VALIDATOR_FN_RE = /^(?:validate|isValid|isSafe|isAllowed)[A-Z_]/;
const INLINE_STYLE_RE = /\bstyle\s*=\s*(?:"[^"]*|'[^']*)$/i;
const CSS_IMPORT_RE = /@import\s+(?:url\s*\()?[^;\n]*$/i;
const CSS_PROP_RE = /(?:^|[\s;{])(?:--[a-zA-Z0-9_-]+|font-family|font-size|background(?:-image|-color)?|color|content|src|cursor|animation|transition)\s*:\s*[^;{}]*$/i;

let _acorn;
let _stripTs;
function getParsers() {
  if (_acorn === undefined) { try { _acorn = require('acorn'); } catch { _acorn = null; } }
  if (_stripTs === undefined) { try { const m = require('module'); _stripTs = typeof m.stripTypeScriptTypes === 'function' ? m.stripTypeScriptTypes : null; } catch { _stripTs = null; } }
  return { acorn: _acorn, stripTs: _stripTs };
}
function parseWithAcorn(code, ext) {
  const { acorn } = getParsers();
  if (!acorn) return { ok: false, reason: 'parser_unavailable' };
  const opts = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true };
  try { return { ok: true, code, program: acorn.parse(code, { ...opts, sourceType: ext === '.cjs' ? 'script' : 'module' }) }; }
  catch { try { return { ok: true, code, program: acorn.parse(code, { ...opts, sourceType: 'script' }) }; } catch { return { ok: false, reason: 'parse_error' }; } }
}
function parseSource(source, options) {
  const filePath = String(options.filePath || options.filename || '');
  const ext = path.extname(filePath).toLowerCase();
  if (typeof options.parseIndex?.parse === 'function') {
    const entry = options.parseIndex.parse(filePath, source);
    if (entry?.ok && entry.dialect === 'estree' && entry.ast) return { ok: true, code: source, program: entry.ast };
  }
  const { stripTs } = getParsers();
  if (TS_EXTS.has(ext)) {
    if (!stripTs) return { ok: false, reason: 'parser_unavailable' };
    try { return parseWithAcorn(stripTs(source, { mode: 'strip' }), ext); } catch { return { ok: false, reason: 'parse_error' }; }
  }
  const direct = parseWithAcorn(source, ext);
  if (direct.ok || ext || !stripTs) return direct;
  try { return parseWithAcorn(stripTs(source, { mode: 'strip' }), '.ts'); } catch { return direct; }
}
function unwrap(node) {
  let cur = node;
  while (cur && (cur.type === 'ChainExpression' || cur.type === 'AwaitExpression')) cur = cur.expression || cur.argument;
  return cur;
}
function exprKey(node) {
  const cur = unwrap(node);
  if (!cur) return null;
  if (cur.type === 'Identifier') return cur.name;
  if (cur.type !== 'MemberExpression') return null;
  const obj = exprKey(cur.object);
  if (!obj) return null;
  if (!cur.computed && cur.property?.type === 'Identifier') return `${obj}.${cur.property.name}`;
  return cur.computed && cur.property?.type === 'Literal' ? `${obj}.${cur.property.value}` : null;
}
function collectPatternNames(pat, out) {
  if (!pat) return;
  if (pat.type === 'Identifier') out.push(pat.name);
  else if (pat.type === 'AssignmentPattern') collectPatternNames(pat.left, out);
  else if (pat.type === 'RestElement') collectPatternNames(pat.argument, out);
  else if (pat.type === 'ObjectPattern') (pat.properties || []).forEach((p) => collectPatternNames(p.type === 'RestElement' ? p.argument : p.value, out));
  else if (pat.type === 'ArrayPattern') (pat.elements || []).forEach((el) => collectPatternNames(el, out));
}

function isDirectTaintSource(node) {
  const cur = unwrap(node);
  if (!cur) return false;
  if (cur.type === 'MemberExpression') {
    const key = exprKey(cur);
    if (!key) return isDirectTaintSource(cur.object);
    const parts = key.split('.');
    return (REQ_ROOTS.has(parts[0]) && (REQ_PROPS.has(parts[1]) || parts[1] === 'request')) || parts.includes('searchParams') || DESIGN_ROOTS.has(parts[0]);
  }
  if (cur.type === 'CallExpression' && cur.callee?.type === 'MemberExpression') {
    const prop = !cur.callee.computed ? (cur.callee.property?.name || '') : '';
    const obj = cur.callee.object;
    const objKey = exprKey(obj) || '';
    const isParams = objKey.endsWith('searchParams') || (obj?.type === 'MemberExpression' && obj.property?.name === 'searchParams');
    return ((prop === 'get' || prop === 'getAll') && (isParams || objKey === 'headers' || objKey === 'cookies'))
      || ((prop === 'get' || prop === 'header' || prop === 'param') && REQ_ROOTS.has(objKey));
  }
  return false;
}
function extractGuard(node) {
  const cur = unwrap(node);
  if (!cur) return null;
  if (cur.type === 'UnaryExpression' && cur.operator === '!') {
    const inner = extractGuard(cur.argument);
    return inner ? { negated: !inner.negated, targets: inner.targets } : null;
  }
  if (cur.type === 'CallExpression' && cur.arguments.length >= 1) {
    const target = exprKey(cur.arguments[0]);
    const c = unwrap(cur.callee);
    if (target && ((c?.type === 'Identifier' && VALIDATOR_FN_RE.test(c.name))
      || (c?.type === 'MemberExpression' && !c.computed && GUARD_METHODS.has(c.property?.name)))) {
      return { negated: false, targets: [target] };
    }
  }
  if (cur.type === 'BinaryExpression' && /^(?:===?|!==?)$/.test(cur.operator)) {
    const target = cur.right.type === 'Literal' ? exprKey(cur.left) : (cur.left.type === 'Literal' ? exprKey(cur.right) : null);
    return target ? { negated: cur.operator.startsWith('!'), targets: [target] } : null;
  }
  if (cur.type === 'LogicalExpression') {
    const [l, r, pickNeg] = [extractGuard(cur.left), extractGuard(cur.right), cur.operator === '||'];
    const direct = [...(l && l.negated === pickNeg ? l.targets : []), ...(r && r.negated === pickNeg ? r.targets : [])];
    if (direct.length) return { negated: pickNeg, targets: [...new Set(direct)] };
    if (l && r && l.negated !== pickNeg && r.negated !== pickNeg && l.targets[0] === r.targets[0]) return { negated: !pickNeg, targets: l.targets };
  }
  return null;
}
function isSafeExpr(node, scope) {
  const cur = unwrap(node);
  if (!cur) return false;
  if (cur.type === 'Literal') return true;
  if (cur.type === 'TemplateLiteral') return cur.expressions.every((e) => isSafeExpr(e, scope));
  if (cur.type === 'Identifier') return scope.safe.has(cur.name);
  if (cur.type === 'MemberExpression') return (!cur.computed && cur.property?.name === 'length') || scope.safe.has(exprKey(cur));
  if (cur.type === 'UnaryExpression') return ['+', '-', '~', '!'].includes(cur.operator);
  if (cur.type === 'BinaryExpression') return cur.operator === '+' ? isSafeExpr(cur.left, scope) && isSafeExpr(cur.right, scope) : NUMERIC_BIN_OPS.has(cur.operator);
  if (cur.type === 'LogicalExpression') {
    const g = cur.operator === '&&' ? extractGuard(cur.left) : null;
    return cur.operator === '&&' ? isSafeExpr(cur.right, scope) || Boolean(g && !g.negated && g.targets.includes(exprKey(cur.right))) : isSafeExpr(cur.left, scope) && isSafeExpr(cur.right, scope);
  }
  if (cur.type === 'ConditionalExpression') {
    if (isSafeExpr(cur.consequent, scope) && isSafeExpr(cur.alternate, scope)) return true;
    const g = extractGuard(cur.test);
    return Boolean(g && ((!g.negated && g.targets.includes(exprKey(cur.consequent)) && isSafeExpr(cur.alternate, scope)) || (g.negated && g.targets.includes(exprKey(cur.alternate)) && isSafeExpr(cur.consequent, scope))));
  }
  if (cur.type === 'CallExpression') {
    const c = unwrap(cur.callee);
    if (c && ((c.type === 'Identifier' && SAFE_FUNCS.has(c.name)) || SAFE_MEMBER_CALLS.has(exprKey(c)))) return true;
    return Boolean(c?.type === 'MemberExpression' && !c.computed && SAFE_CHAIN_METHODS.has(c.property?.name) && isSafeExpr(c.object, scope));
  }
  return false;
}
function isTaintedExpr(node, scope) {
  const cur = unwrap(node);
  if (!cur || isSafeExpr(cur, scope)) return false;
  if (isDirectTaintSource(cur)) return true;
  if (cur.type === 'Identifier') return scope.tainted.has(cur.name);
  if (cur.type === 'MemberExpression') return isTaintedExpr(cur.object, scope);
  if (cur.type === 'LogicalExpression') return cur.operator === '&&' ? isTaintedExpr(cur.right, scope) : isTaintedExpr(cur.left, scope) || isTaintedExpr(cur.right, scope);
  if (cur.type === 'ConditionalExpression') return isTaintedExpr(cur.consequent, scope) || isTaintedExpr(cur.alternate, scope);
  if (cur.type === 'BinaryExpression') return cur.operator === '+' && (isTaintedExpr(cur.left, scope) || isTaintedExpr(cur.right, scope));
  if (cur.type === 'TemplateLiteral') return cur.expressions.some((e) => isTaintedExpr(e, scope));
  if (cur.type === 'NewExpression') return (cur.arguments || []).some((a) => isTaintedExpr(a, scope));
  if (cur.type === 'CallExpression') return (cur.callee?.type === 'MemberExpression' && isTaintedExpr(cur.callee.object, scope)) || (cur.arguments || []).some((a) => isTaintedExpr(a, scope));
  return false;
}
function detectTemplateContext(before, full) {
  const lastLt = before.lastIndexOf('<');
  if (lastLt > before.lastIndexOf('>')) {
    const tag = before.slice(lastLt);
    const m = /^<(link|meta|script|style)\b/i.exec(tag);
    if (m) return `html-${m[1].toLowerCase()}-attr`;
    if (/^<[a-zA-Z][\w:-]*\b/.test(tag) && INLINE_STYLE_RE.test(tag)) return 'html-inline-style';
  }
  const low = before.toLowerCase();
  if (low.lastIndexOf('<style') > low.lastIndexOf('</style')) return 'html-style-block';
  if (low.lastIndexOf('<script') > low.lastIndexOf('</script')) return 'html-script-block';
  if (CSS_IMPORT_RE.test(before)) return 'css-import';
  const opens = (before.match(/\{/g) || []).length;
  return opens > (before.match(/\}/g) || []).length && full.includes('}') && CSS_PROP_RE.test(before) ? 'css-declaration' : null;
}
function exitsOrReassignsSafe(stmt, targets, scope) {
  if (!stmt) return false;
  if (EXIT_STMTS.has(stmt.type)) return true;
  if (stmt.type === 'ExpressionStatement' && stmt.expression?.type === 'AssignmentExpression') return targets.includes(exprKey(stmt.expression.left)) && isSafeExpr(stmt.expression.right, scope);
  return stmt.type === 'BlockStatement' && (stmt.body || []).some((s) => exitsOrReassignsSafe(s, targets, scope));
}
function bindTarget(name, init, scope) {
  if (isSafeExpr(init, scope)) { scope.safe.add(name); scope.tainted.delete(name); }
  else if (isTaintedExpr(init, scope)) { scope.tainted.add(name); scope.safe.delete(name); }
}
function inspectTemplate(node, scope, ctx) {
  if (!node.expressions?.length) return;
  const quasis = node.quasis.map((q) => (q.value?.cooked ?? q.value?.raw ?? ''));
  const full = quasis.join('__EXPR__');
  let before = '';
  for (let i = 0; i < node.expressions.length; i += 1) {
    before += quasis[i];
    const expr = node.expressions[i];
    const context = detectTemplateContext(before, full);
    if (context && isTaintedExpr(expr, scope)) {
      const raw = typeof expr.start === 'number' && typeof expr.end === 'number' ? ctx.code.slice(expr.start, expr.end).trim().slice(0, 80) : (exprKey(expr) || expr.type);
      ctx.findings.push({
        ruleId: RULE_ID, severity: 'warning', standing: 'advisory',
        line: expr.loc?.start?.line || 1, column: expr.loc?.start?.column || 0,
        context, expression: raw, message: `Unvalidated/unescaped value "${raw}" interpolated into ${context} template string`,
      });
    }
    walkNode(expr, scope, ctx);
  }
}
function walkIf(stmt, scope, ctx) {
  const g = extractGuard(stmt.test);
  walkNode(stmt.test, scope, ctx);
  const cons = { tainted: new Set(scope.tainted), safe: new Set(scope.safe) };
  if (g && !g.negated) g.targets.forEach((t) => cons.safe.add(t));
  walkNode(stmt.consequent, cons, ctx);
  if (stmt.alternate) {
    const alt = { tainted: new Set(scope.tainted), safe: new Set(scope.safe) };
    if (g && g.negated) g.targets.forEach((t) => alt.safe.add(t));
    walkNode(stmt.alternate, alt, ctx);
  }
  if (g && g.negated && exitsOrReassignsSafe(stmt.consequent, g.targets, scope)) g.targets.forEach((t) => scope.safe.add(t));
  else if (g && !g.negated && stmt.alternate && exitsOrReassignsSafe(stmt.alternate, g.targets, scope)) g.targets.forEach((t) => scope.safe.add(t));
}
function walkNode(node, scope, ctx) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'Program' || node.type === 'BlockStatement') {
    for (const s of node.body || []) (s?.type === 'IfStatement' ? walkIf(s, scope, ctx) : walkNode(s, scope, ctx));
    return;
  }
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
    const child = { tainted: new Set(scope.tainted), safe: new Set(scope.safe) };
    const params = [];
    (node.params || []).forEach((p) => collectPatternNames(p, params));
    params.forEach((n) => { child.tainted.add(n); child.safe.delete(n); });
    walkNode(node.body, child, ctx);
    return;
  }
  if (node.type === 'VariableDeclarator' && node.init) {
    walkNode(node.init, scope, ctx);
    const names = [];
    collectPatternNames(node.id, names);
    names.forEach((n) => bindTarget(n, node.init, scope));
    return;
  }
  if (node.type === 'AssignmentExpression') {
    walkNode(node.right, scope, ctx);
    const key = exprKey(node.left);
    if (key && node.left.type === 'Identifier') bindTarget(key, node.right, scope);
    else if (key && isSafeExpr(node.right, scope)) scope.safe.add(key);
    else if (key && isTaintedExpr(node.right, scope)) scope.safe.delete(key);
    return;
  }
  if (node.type === 'TemplateLiteral') { inspectTemplate(node, scope, ctx); return; }
  for (const [key, val] of Object.entries(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    if (Array.isArray(val)) val.forEach((child) => walkNode(child, scope, ctx));
    else if (val?.type) walkNode(val, scope, ctx);
  }
}
function analyzeDesignTemplateInjection(source, options = {}) {
  if (typeof source !== 'string') return { status: 'not_checked', checked: false, unparsed: true, reason: 'invalid_source', findings: [] };
  const parsed = parseSource(source, options);
  if (!parsed.ok) return { status: 'not_checked', checked: false, unparsed: true, reason: parsed.reason, findings: [] };
  const ctx = { code: parsed.code, findings: [] };
  walkNode(parsed.program, { tainted: new Set(), safe: new Set() }, ctx);
  return { status: ctx.findings.length > 0 ? 'found' : 'clean', checked: true, unparsed: false, reason: null, findings: ctx.findings };
}
module.exports = { analyzeDesignTemplateInjection, RULE_ID };
