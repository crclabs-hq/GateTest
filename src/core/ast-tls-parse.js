'use strict';

/**
 * Lazy AST parser for JS/TS TLS security analysis (`src/core/ast-tls-bypass.js`).
 * Zero-dependency at require-time: loads `acorn`, `acorn-jsx`, `typescript`, or
 * Node's built-in `module.stripTypeScriptTypes` lazily on demand.
 */

const path = require('path');
const { stripTypeScriptWithSourceMap, resolveOriginalLocation } = require('./ts-strip-sourcemap');

const JS_EXTS = new Set(['.js', '.mjs', '.cjs']);
const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.jsx']);

let _acorn;
let _ts;

function loadAcorn() {
  if (_acorn === undefined) { try { _acorn = require('acorn'); } catch { _acorn = null; } }
  return _acorn;
}
function loadTypeScript() {
  if (_ts === undefined) { try { _ts = require('typescript'); } catch { _ts = null; } }
  return _ts;
}

function tsLoc(sf, node) {
  const pos = typeof node.getStart === 'function' ? node.getStart(sf) : node.pos;
  const lc = sf.getLineAndCharacterOfPosition(pos);
  return { start: { line: lc.line + 1, column: lc.character } };
}

function normalizeTs(node, sf, ts) {
  if (!node || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isTypeLiteralNode(node)) return null;
  const loc = tsLoc(sf, node);
  if (ts.isSourceFile(node)) return { type: 'Program', body: node.statements.map((s) => normalizeTs(s, sf, ts)).filter(Boolean), loc };
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)
    || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(node))) return normalizeTs(node.expression, sf, ts);
  if (ts.isIdentifier(node)) return { type: 'Identifier', name: node.text, loc };
  if (node.kind === ts.SyntaxKind.TrueKeyword) return { type: 'Literal', value: true, loc };
  if (node.kind === ts.SyntaxKind.FalseKeyword) return { type: 'Literal', value: false, loc };
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { type: 'Literal', value: node.text, loc };
  if (ts.isNumericLiteral(node)) return { type: 'Literal', value: Number(node.text), loc };
  if (ts.isPropertyAccessExpression(node)) {
    return { type: 'MemberExpression', object: normalizeTs(node.expression, sf, ts), property: { type: 'Identifier', name: node.name.text, loc }, computed: false, loc };
  }
  if (ts.isElementAccessExpression(node)) {
    return { type: 'MemberExpression', object: normalizeTs(node.expression, sf, ts), property: normalizeTs(node.argumentExpression, sf, ts), computed: true, loc };
  }
  if (ts.isCallExpression(node)) return { type: 'CallExpression', callee: normalizeTs(node.expression, sf, ts), arguments: node.arguments.map((a) => normalizeTs(a, sf, ts)), loc };
  if (ts.isNewExpression(node)) return { type: 'NewExpression', callee: normalizeTs(node.expression, sf, ts), arguments: (node.arguments || []).map((a) => normalizeTs(a, sf, ts)), loc };
  if (ts.isAwaitExpression(node)) return { type: 'AwaitExpression', argument: normalizeTs(node.expression, sf, ts), loc };
  if (ts.isPrefixUnaryExpression(node)) {
    const op = node.operator === ts.SyntaxKind.ExclamationToken ? '!' : node.operator === ts.SyntaxKind.PlusToken ? '+' : node.operator === ts.SyntaxKind.MinusToken ? '-' : '';
    return { type: 'UnaryExpression', operator: op, argument: normalizeTs(node.operand, sf, ts), loc };
  }
  if (ts.isBinaryExpression(node)) {
    const op = ts.tokenToString(node.operatorToken.kind) || '';
    const type = op === '=' ? 'AssignmentExpression' : 'BinaryExpression';
    return { type, operator: op, left: normalizeTs(node.left, sf, ts), right: normalizeTs(node.right, sf, ts), loc };
  }
  if (ts.isObjectLiteralExpression(node)) {
    const properties = [];
    for (const p of node.properties) {
      if (ts.isPropertyAssignment(p)) {
        const computed = ts.isComputedPropertyName(p.name);
        const key = computed ? normalizeTs(p.name.expression, sf, ts)
          : ts.isIdentifier(p.name) ? { type: 'Identifier', name: p.name.text }
            : ts.isStringLiteral(p.name) ? { type: 'Literal', value: p.name.text } : null;
        if (key) properties.push({ type: 'Property', key, value: normalizeTs(p.initializer, sf, ts), computed, loc: tsLoc(sf, p) });
      } else if (ts.isShorthandPropertyAssignment(p)) {
        const id = { type: 'Identifier', name: p.name.text, loc: tsLoc(sf, p) };
        properties.push({ type: 'Property', key: id, value: id, computed: false, loc: tsLoc(sf, p) });
      }
    }
    return { type: 'ObjectExpression', properties, loc };
  }
  if (ts.isObjectBindingPattern(node)) {
    return {
      type: 'ObjectPattern',
      properties: node.elements.map((el) => ({
        type: 'Property',
        key: el.propertyName ? normalizeTs(el.propertyName, sf, ts) : normalizeTs(el.name, sf, ts),
        value: normalizeTs(el.name, sf, ts),
        computed: false,
        loc: tsLoc(sf, el),
      })),
      loc,
    };
  }
  if (ts.isVariableStatement(node)) {
    return {
      type: 'VariableDeclaration',
      declarations: node.declarationList.declarations.map((d) => ({ type: 'VariableDeclarator', id: normalizeTs(d.name, sf, ts), init: normalizeTs(d.initializer, sf, ts), loc: tsLoc(sf, d) })),
      loc,
    };
  }
  if (ts.isExpressionStatement(node)) return { type: 'ExpressionStatement', expression: normalizeTs(node.expression, sf, ts), loc };
  if (ts.isBlock(node)) return { type: 'BlockStatement', body: node.statements.map((s) => normalizeTs(s, sf, ts)).filter(Boolean), loc };
  if (ts.isReturnStatement(node)) return { type: 'ReturnStatement', argument: normalizeTs(node.expression, sf, ts), loc };
  if (ts.isIfStatement(node)) return { type: 'IfStatement', test: normalizeTs(node.expression, sf, ts), consequent: normalizeTs(node.thenStatement, sf, ts), alternate: normalizeTs(node.elseStatement, sf, ts), loc };
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node) || (ts.isConstructorDeclaration && ts.isConstructorDeclaration(node))) {
    return { type: 'FunctionBodyWrapper', body: normalizeTs(node.body, sf, ts), loc };
  }
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) return { type: 'ClassBodyWrapper', body: node.members.map((m) => normalizeTs(m, sf, ts)).filter(Boolean), loc };
  if (ts.isPropertyDeclaration(node)) return { type: 'ClassPropWrapper', value: normalizeTs(node.initializer, sf, ts), loc };
  if (ts.isTryStatement(node)) return { type: 'TryStatement', block: normalizeTs(node.tryBlock, sf, ts), handler: node.catchClause ? { body: normalizeTs(node.catchClause.block, sf, ts) } : null, finalizer: normalizeTs(node.finallyBlock, sf, ts), loc };
  if (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isWhileStatement(node)) return { type: 'LoopWrapper', body: normalizeTs(node.statement, sf, ts), loc };
  if (ts.isExportAssignment(node)) return { type: 'ExportDefaultDeclaration', declaration: normalizeTs(node.expression, sf, ts), loc };
  if (ts.isArrayLiteralExpression(node)) return { type: 'ArrayExpression', elements: node.elements.map((e) => normalizeTs(e, sf, ts)), loc };
  if (ts.isConditionalExpression(node)) return { type: 'ConditionalExpression', test: normalizeTs(node.condition, sf, ts), consequent: normalizeTs(node.whenTrue, sf, ts), alternate: normalizeTs(node.whenFalse, sf, ts), loc };
  return null;
}

function parseWithAcorn(code, ext) {
  const acorn = loadAcorn();
  if (!acorn) return { ok: false, reason: 'parser_unavailable' };
  const opts = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true };
  try {
    return { ok: true, program: acorn.parse(code, { ...opts, sourceType: ext === '.cjs' ? 'script' : 'module' }) };
  } catch {
    try { return { ok: true, program: acorn.parse(code, { ...opts, sourceType: 'script' }) }; } catch { return { ok: false, reason: 'parse_error' }; }
  }
}

function remapAstLocations(root, sourceMap) {
  if (!root || !sourceMap) return root;
  const visitedNodes = new WeakSet();
  const visitedLocs = new WeakSet();
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || visitedNodes.has(node)) continue;
    visitedNodes.add(node);
    if (node.loc && typeof node.loc === 'object' && !visitedLocs.has(node.loc)) {
      visitedLocs.add(node.loc);
      if (node.loc.start) node.loc.start = resolveOriginalLocation(sourceMap, node.loc.start);
      if (node.loc.end) node.loc.end = resolveOriginalLocation(sourceMap, node.loc.end);
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (let i = val.length - 1; i >= 0; i -= 1) {
          if (val[i] && typeof val[i] === 'object' && !visitedNodes.has(val[i])) stack.push(val[i]);
        }
      } else if (val && typeof val === 'object' && val.type && !visitedNodes.has(val)) {
        stack.push(val);
      }
    }
  }
  return root;
}

function parseProgram(code, filePath, options = {}) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (JS_EXTS.has(ext) || !ext) {
    const parsed = parseWithAcorn(code, ext);
    return parsed.ok ? { ...parsed, sourceMap: null } : parsed;
  }
  if (TS_EXTS.has(ext)) {
    const ts = options.ts === null ? null : (options.ts || loadTypeScript());
    if (ts) {
      const kind = ext === '.tsx' ? ts.ScriptKind.TSX : ext === '.jsx' ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
      const sf = ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, true, kind);
      if (sf.parseDiagnostics && sf.parseDiagnostics.length > 0) return { ok: false, reason: 'parse_error' };
      return { ok: true, program: normalizeTs(sf, sf, ts), sourceMap: null };
    }
    if (ext === '.ts' || ext === '.mts' || ext === '.cts') {
      const stripped = stripTypeScriptWithSourceMap(code);
      if (!stripped.ok) return { ok: false, reason: stripped.reason };
      const parsed = parseWithAcorn(stripped.code, ext);
      if (!parsed.ok) return parsed;
      if (stripped.sourceMap) remapAstLocations(parsed.program, stripped.sourceMap);
      return { ok: true, program: parsed.program, sourceMap: stripped.sourceMap };
    }
    return { ok: false, reason: 'parser_unavailable' };
  }
  return { ok: false, reason: 'unsupported_language' };
}

module.exports = { parseProgram };
