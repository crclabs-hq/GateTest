'use strict';

/**
 * AST parser & minimal TypeScript→ESTree normalizer for `src/core/ast-ssrf.js`.
 *
 * Zero-dependency at require-time: `acorn` and `typescript` are loaded lazily
 * via static literal `require()` (or injected via `options.ts` / `options.parseIndex`).
 */

const path = require('path');
const { normalizeTsControlFlow, declKind } = require('./ast-ssrf-ts-loops');

const JS_EXTS = new Set(['.js', '.mjs', '.cjs']);
const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.jsx']);

let _acornCached;
function loadAcorn() {
  if (_acornCached !== undefined) return _acornCached;
  try { _acornCached = require('acorn'); } catch { _acornCached = null; }
  return _acornCached;
}

let _tsCached;
function loadTypeScript() {
  if (_tsCached !== undefined) return _tsCached;
  try { _tsCached = require('typescript'); } catch { _tsCached = null; }
  return _tsCached;
}

function tsLoc(sf, node) {
  const pos = typeof node.getStart === 'function' ? node.getStart(sf) : node.pos;
  const lc = sf.getLineAndCharacterOfPosition(pos);
  return { start: { line: lc.line + 1, column: lc.character } };
}

function normalizeTs(node, sf, ts) {
  if (!node) return null;
  const loc = tsLoc(sf, node);
  if (ts.isSourceFile(node)) {
    return { type: 'Program', body: node.statements.map((s) => normalizeTs(s, sf, ts)).filter(Boolean), loc };
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(node))) {
    return normalizeTs(node.expression, sf, ts);
  }
  if (ts.isIdentifier(node)) return { type: 'Identifier', name: node.text, loc };
  if (node.kind === ts.SyntaxKind.ThisKeyword) return { type: 'ThisExpression', loc };
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { type: 'Literal', value: node.text, loc };
  if (ts.isNumericLiteral(node)) return { type: 'Literal', value: Number(node.text), loc };
  if (ts.isTemplateExpression(node)) {
    const quasis = [{ value: { raw: node.head.rawText || node.head.text, cooked: node.head.text } }];
    const expressions = [];
    for (const sp of node.templateSpans) {
      expressions.push(normalizeTs(sp.expression, sf, ts));
      quasis.push({ value: { raw: sp.literal.rawText || sp.literal.text, cooked: sp.literal.text } });
    }
    return { type: 'TemplateLiteral', quasis, expressions, loc };
  }
  if (ts.isPropertyAccessExpression(node)) {
    return { type: 'MemberExpression', object: normalizeTs(node.expression, sf, ts), property: { type: 'Identifier', name: node.name.text, loc }, computed: false, loc };
  }
  if (ts.isElementAccessExpression(node)) {
    return { type: 'MemberExpression', object: normalizeTs(node.expression, sf, ts), property: normalizeTs(node.argumentExpression, sf, ts), computed: true, loc };
  }
  if (ts.isCallExpression(node)) {
    return { type: 'CallExpression', callee: normalizeTs(node.expression, sf, ts), arguments: node.arguments.map((a) => normalizeTs(a, sf, ts)), loc };
  }
  if (ts.isNewExpression(node)) {
    return { type: 'NewExpression', callee: normalizeTs(node.expression, sf, ts), arguments: (node.arguments || []).map((a) => normalizeTs(a, sf, ts)), loc };
  }
  if (ts.isAwaitExpression(node)) return { type: 'AwaitExpression', argument: normalizeTs(node.expression, sf, ts), loc };
  if (ts.isPrefixUnaryExpression(node)) {
    const op = node.operator === ts.SyntaxKind.ExclamationToken ? '!' : '';
    return { type: 'UnaryExpression', operator: op, argument: normalizeTs(node.operand, sf, ts), loc };
  }
  if (ts.isBinaryExpression(node)) {
    const op = ts.tokenToString(node.operatorToken.kind) || '';
    if (op === '=' || op === '+=') return { type: 'AssignmentExpression', operator: op, left: normalizeTs(node.left, sf, ts), right: normalizeTs(node.right, sf, ts), loc };
    if (op === '&&' || op === '||' || op === '??') return { type: 'LogicalExpression', operator: op, left: normalizeTs(node.left, sf, ts), right: normalizeTs(node.right, sf, ts), loc };
    return { type: 'BinaryExpression', operator: op, left: normalizeTs(node.left, sf, ts), right: normalizeTs(node.right, sf, ts), loc };
  }
  if (ts.isConditionalExpression(node)) {
    return { type: 'ConditionalExpression', test: normalizeTs(node.condition, sf, ts), consequent: normalizeTs(node.whenTrue, sf, ts), alternate: normalizeTs(node.whenFalse, sf, ts), loc };
  }
  if (ts.isObjectLiteralExpression(node)) {
    const properties = [];
    for (const p of node.properties) {
      if (ts.isPropertyAssignment(p)) {
        const key = ts.isIdentifier(p.name) ? { type: 'Identifier', name: p.name.text } : ts.isStringLiteral(p.name) ? { type: 'Literal', value: p.name.text } : null;
        if (key) properties.push({ type: 'Property', key, value: normalizeTs(p.initializer, sf, ts), loc: tsLoc(sf, p) });
      } else if (ts.isShorthandPropertyAssignment(p)) {
        const id = { type: 'Identifier', name: p.name.text, loc: tsLoc(sf, p) };
        properties.push({ type: 'Property', key: id, value: id, loc: tsLoc(sf, p) });
      }
    }
    return { type: 'ObjectExpression', properties, loc };
  }
  if (ts.isObjectBindingPattern(node)) {
    const properties = [];
    for (const el of node.elements) {
      const value = normalizeTs(el.name, sf, ts);
      const key = el.propertyName ? normalizeTs(el.propertyName, sf, ts) : value;
      properties.push({ type: 'Property', key, value, loc: tsLoc(sf, el) });
    }
    return { type: 'ObjectPattern', properties, loc };
  }
  if (ts.isArrayBindingPattern(node)) {
    return { type: 'ArrayPattern', elements: node.elements.map((e) => (ts.isBindingElement(e) ? normalizeTs(e.name, sf, ts) : null)), loc };
  }
  if (ts.isVariableStatement(node)) {
    return { type: 'VariableDeclaration', kind: declKind(node.declarationList, ts), declarations: node.declarationList.declarations.map((d) => ({ type: 'VariableDeclarator', id: normalizeTs(d.name, sf, ts), init: normalizeTs(d.initializer, sf, ts), loc: tsLoc(sf, d) })), loc };
  }
  if (ts.isExpressionStatement(node)) return { type: 'ExpressionStatement', expression: normalizeTs(node.expression, sf, ts), loc };
  if (ts.isBlock(node)) return { type: 'BlockStatement', body: node.statements.map((s) => normalizeTs(s, sf, ts)).filter(Boolean), loc };
  if (ts.isReturnStatement(node)) return { type: 'ReturnStatement', argument: normalizeTs(node.expression, sf, ts), loc };
  if (ts.isThrowStatement(node)) return { type: 'ThrowStatement', argument: normalizeTs(node.expression, sf, ts), loc };
  if (ts.isIfStatement(node)) {
    return { type: 'IfStatement', test: normalizeTs(node.expression, sf, ts), consequent: normalizeTs(node.thenStatement, sf, ts), alternate: normalizeTs(node.elseStatement, sf, ts), loc };
  }
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) {
    const params = (node.parameters || []).map((p) => normalizeTs(p.name, sf, ts)).filter(Boolean);
    const id = node.name && ts.isIdentifier(node.name) ? { type: 'Identifier', name: node.name.text } : null;
    return { type: ts.isArrowFunction(node) ? 'ArrowFunctionExpression' : 'FunctionDeclaration', id, params, body: normalizeTs(node.body, sf, ts), loc };
  }
  if (ts.isTryStatement(node)) {
    return { type: 'TryStatement', block: normalizeTs(node.tryBlock, sf, ts), handler: node.catchClause ? { body: normalizeTs(node.catchClause.block, sf, ts) } : null, finalizer: normalizeTs(node.finallyBlock, sf, ts), loc };
  }
  return normalizeTsControlFlow(node, sf, ts, normalizeTs, loc);
}

function parseProgram(code, filePath, options = {}) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (options.parseIndex && typeof options.parseIndex.parse === 'function') {
    const entry = options.parseIndex.parse(filePath, code);
    if (!entry.ok) return { ok: false, reason: entry.reason || 'parse_error' };
    if (entry.dialect === 'estree') return { ok: true, program: entry.ast };
    if (entry.dialect === 'typescript') {
      const ts = options.ts || loadTypeScript();
      if (!ts) return { ok: false, reason: 'parser_unavailable' };
      return { ok: true, program: normalizeTs(entry.ast, entry.ast, ts) };
    }
  }
  if (JS_EXTS.has(ext) || !ext) {
    const acorn = loadAcorn();
    if (!acorn) return { ok: false, reason: 'parser_unavailable' };
    const opts = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true };
    try {
      return { ok: true, program: acorn.parse(code, { ...opts, sourceType: ext === '.cjs' ? 'script' : 'module' }) };
    } catch {
      try { return { ok: true, program: acorn.parse(code, { ...opts, sourceType: 'script' }) }; } catch { return { ok: false, reason: 'parse_error' }; }
    }
  }
  if (TS_EXTS.has(ext)) {
    const ts = options.ts || loadTypeScript();
    if (!ts) return { ok: false, reason: 'parser_unavailable' };
    const kind = ext === '.tsx' ? ts.ScriptKind.TSX : ext === '.jsx' ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, true, kind);
    if (sf.parseDiagnostics && sf.parseDiagnostics.length > 0) return { ok: false, reason: 'parse_error' };
    return { ok: true, program: normalizeTs(sf, sf, ts) };
  }
  return { ok: false, reason: 'unsupported_language' };
}

module.exports = { parseProgram };
