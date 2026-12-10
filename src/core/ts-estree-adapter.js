'use strict';

/**
 * TypeScript AST -> ESTree-compatible adapter preserving exact 1-based line numbers.
 * Used by `src/core/cfg-taint.js` so TypeScript, TSX, and JSX files share the exact
 * same CFG dataflow & sanitizer narrowing engine as JavaScript files.
 */

function tsLoc(sf, node) {
  const prefix = sf.__gtPrefixLen || 0;
  const rawStart = node.getStart(sf);
  const rawEnd = node.getEnd();
  const lc = sf.getLineAndCharacterOfPosition(rawStart);
  const start = Math.max(0, rawStart - prefix);
  const end = Math.max(start, rawEnd - prefix);
  const column = lc.line === 0 ? Math.max(0, lc.character - prefix) : lc.character;
  return { loc: { start: { line: lc.line + 1, column } }, start, end };
}

/**
 * The loop head, for the binding index only: not enumerable, so the walkers that
 * treat a LoopStatement as a body are unchanged.
 */
function withLoopHead(loop, node, sf, ts) {
  const each = ts.isForOfStatement(node) || ts.isForInStatement(node);
  if (!each && !ts.isForStatement(node)) return loop;
  const init = node.initializer && ts.isVariableDeclarationList(node.initializer)
    ? {
      type: 'VariableDeclaration',
      kind: (node.initializer.flags & ts.NodeFlags.BlockScoped) ? 'let' : 'var',
      declarations: node.initializer.declarations.map((d) => ({ type: 'VariableDeclarator', id: tsToEstree(d.name, sf, ts), init: d.initializer ? tsToEstree(d.initializer, sf, ts) : null })),
    }
    : tsToEstree(node.initializer, sf, ts);
  const rest = each ? [tsToEstree(node.expression, sf, ts)] : [tsToEstree(node.incrementor, sf, ts)];
  Object.defineProperty(loop, 'tsHead', { value: [init, ...rest] });
  Object.defineProperty(loop, 'tsEach', { value: each });
  return loop;
}

/** The catch parameter, for the binding index only, as the loop head is. */
function withCatchParam(clause, node, sf, ts) {
  const name = node.variableDeclaration && node.variableDeclaration.name;
  return Object.defineProperty(clause, 'param', { value: name ? tsToEstree(name, sf, ts) : null });
}

function adaptParams(params, sf, ts) {
  return (params || []).map((p) => {
    const pSpan = tsLoc(sf, p);
    const name = tsToEstree(p.name, sf, ts);
    if (p.dotDotDotToken) return { type: 'RestElement', argument: name, ...pSpan };
    if (p.initializer) return { type: 'AssignmentPattern', left: name, right: tsToEstree(p.initializer, sf, ts), ...pSpan };
    return name;
  });
}

function tsToEstree(node, sf, ts) {
  if (!node) return null;
  const span = tsLoc(sf, node);
  const { loc } = span;
  const K = ts.SyntaxKind;

  if (ts.isSourceFile(node)) {
    return { type: 'Program', ...span, body: node.statements.map((s) => tsToEstree(s, sf, ts)).filter(Boolean) };
  }
  if (ts.isBlock(node)) {
    return { type: 'BlockStatement', ...span, body: node.statements.map((s) => tsToEstree(s, sf, ts)).filter(Boolean) };
  }
  if (ts.isVariableStatement(node)) {
    const flags = node.declarationList.flags;
    const kind = (flags & ts.NodeFlags.Const) ? 'const' : (flags & ts.NodeFlags.Let) ? 'let' : 'var';
    return {
      type: 'VariableDeclaration',
      kind,
      ...span,
      declarations: node.declarationList.declarations.map((d) => ({
        type: 'VariableDeclarator',
        ...tsLoc(sf, d),
        id: tsToEstree(d.name, sf, ts),
        init: d.initializer ? tsToEstree(d.initializer, sf, ts) : null,
      })),
    };
  }
  if (ts.isObjectBindingPattern(node)) {
    return {
      type: 'ObjectPattern',
      loc,
      properties: node.elements.map((el) => {
        if (el.dotDotDotToken) return { type: 'RestElement', argument: tsToEstree(el.name, sf, ts), loc };
        const value = el.initializer
          ? { type: 'AssignmentPattern', left: tsToEstree(el.name, sf, ts), right: tsToEstree(el.initializer, sf, ts), loc }
          : tsToEstree(el.name, sf, ts);
        return { type: 'Property', key: tsToEstree(el.propertyName || el.name, sf, ts), value, loc };
      }),
    };
  }
  if (ts.isArrayBindingPattern(node)) {
    return {
      type: 'ArrayPattern',
      loc,
      elements: node.elements.map((el) => (ts.isOmittedExpression(el) ? null : tsToEstree(el.name, sf, ts))),
    };
  }
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) {
    const type = ts.isFunctionDeclaration(node)
      ? 'FunctionDeclaration'
      : ts.isArrowFunction(node) ? 'ArrowFunctionExpression' : 'FunctionExpression';
    return {
      type,
      ...span,
      id: node.name ? tsToEstree(node.name, sf, ts) : null,
      generator: Boolean(node.asteriskToken),
      params: adaptParams(node.parameters, sf, ts),
      body: node.body ? tsToEstree(node.body, sf, ts) : null,
    };
  }
  if (ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
    const methodKind = ts.isConstructorDeclaration(node) ? 'constructor' : ts.isGetAccessorDeclaration(node) ? 'get' : 'set';
    const computed = Boolean(node.name && ts.isComputedPropertyName(node.name));
    const key = ts.isConstructorDeclaration(node)
      ? { type: 'Identifier', ...span, name: methodKind }
      : (computed ? tsToEstree(node.name.expression, sf, ts) : tsToEstree(node.name, sf, ts));
    const isStatic = Boolean((node.modifiers || []).some((m) => m.kind === K.StaticKeyword));
    const value = { type: 'FunctionExpression', ...span, id: null, generator: false, params: adaptParams(node.parameters, sf, ts), body: node.body ? tsToEstree(node.body, sf, ts) : null };
    return { type: 'MethodDefinition', ...span, kind: methodKind, key, computed, static: isStatic, value };
  }
  if (ts.isExpressionStatement(node)) return { type: 'ExpressionStatement', ...span, expression: tsToEstree(node.expression, sf, ts) };
  if (ts.isReturnStatement(node)) return { type: 'ReturnStatement', ...span, argument: node.expression ? tsToEstree(node.expression, sf, ts) : null };
  if (ts.isThrowStatement(node)) return { type: 'ThrowStatement', ...span, argument: node.expression ? tsToEstree(node.expression, sf, ts) : null };
  if (ts.isIfStatement(node)) {
    return {
      type: 'IfStatement',
      ...span,
      test: tsToEstree(node.expression, sf, ts),
      consequent: tsToEstree(node.thenStatement, sf, ts),
      alternate: node.elseStatement ? tsToEstree(node.elseStatement, sf, ts) : null,
    };
  }
  if (ts.isTryStatement(node)) {
    return {
      type: 'TryStatement',
      loc,
      block: tsToEstree(node.tryBlock, sf, ts),
      handler: node.catchClause ? withCatchParam({ type: 'CatchClause', body: tsToEstree(node.catchClause.block, sf, ts), loc }, node.catchClause, sf, ts) : null,
      finalizer: node.finallyBlock ? tsToEstree(node.finallyBlock, sf, ts) : null,
    };
  }
  if (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) {
    return withLoopHead({ type: 'LoopStatement', loc, body: tsToEstree(node.statement, sf, ts) }, node, sf, ts);
  }
  if (ts.isLabeledStatement(node)) {
    return { type: 'LabeledStatement', loc, label: tsToEstree(node.label, sf, ts), body: tsToEstree(node.statement, sf, ts) };
  }
  if (ts.isBreakStatement(node)) {
    return { type: 'BreakStatement', loc, label: node.label ? tsToEstree(node.label, sf, ts) : null };
  }
  if (ts.isContinueStatement(node)) {
    return { type: 'ContinueStatement', loc, label: node.label ? tsToEstree(node.label, sf, ts) : null };
  }
  if (ts.isSwitchStatement(node)) {
    return {
      type: 'SwitchStatement',
      loc,
      discriminant: tsToEstree(node.expression, sf, ts),
      cases: node.caseBlock.clauses.map((c) => ({
        type: 'SwitchCase',
        loc: tsLoc(sf, c).loc,
        consequent: c.statements.map((s) => tsToEstree(s, sf, ts)).filter(Boolean),
      })),
    };
  }
  if (ts.isCallExpression(node)) {
    return { type: 'CallExpression', ...span, callee: tsToEstree(node.expression, sf, ts), arguments: node.arguments.map((a) => tsToEstree(a, sf, ts)) };
  }
  if (ts.isNewExpression(node)) {
    return { type: 'NewExpression', ...span, callee: tsToEstree(node.expression, sf, ts), arguments: (node.arguments || []).map((a) => tsToEstree(a, sf, ts)) };
  }
  if (ts.isPropertyAccessExpression(node)) {
    return { type: 'MemberExpression', ...span, computed: false, object: tsToEstree(node.expression, sf, ts), property: tsToEstree(node.name, sf, ts) };
  }
  if (ts.isElementAccessExpression(node)) {
    return { type: 'MemberExpression', ...span, computed: true, object: tsToEstree(node.expression, sf, ts), property: tsToEstree(node.argumentExpression, sf, ts) };
  }
  if (ts.isIdentifier(node)) return { type: 'Identifier', ...span, name: node.text };
  if (ts.isStringLiteral(node)) return { type: 'Literal', ...span, value: node.text };
  if (ts.isNoSubstitutionTemplateLiteral(node)) {
    const value = { raw: node.rawText ?? node.text, cooked: node.text };
    return { type: 'TemplateLiteral', ...span, quasis: [{ type: 'TemplateElement', ...span, value, tail: true }], expressions: [] };
  }
  if (ts.isNumericLiteral(node)) return { type: 'Literal', ...span, value: Number(node.text) };
  if (ts.isRegularExpressionLiteral(node)) return { type: 'Literal', ...span, value: node.text, regex: { pattern: node.text } };
  if (node.kind === K.TrueKeyword || node.kind === K.FalseKeyword) return { type: 'Literal', ...span, value: node.kind === K.TrueKeyword };
  if (node.kind === K.NullKeyword) return { type: 'Literal', ...span, value: null };
  if (node.kind === K.ThisKeyword) return { type: 'ThisExpression', ...span };
  if (ts.isMetaProperty(node)) {
    const metaName = node.keywordToken === K.ImportKeyword ? 'import' : 'new';
    return {
      type: 'MetaProperty',
      ...span,
      meta: { type: 'Identifier', loc, name: metaName },
      property: tsToEstree(node.name, sf, ts),
    };
  }
  if (ts.isTemplateExpression(node)) {
    const quasis = [{ type: 'TemplateElement', ...tsLoc(sf, node.head), value: { raw: node.head.rawText ?? node.head.text, cooked: node.head.text }, tail: false }];
    const expressions = [];
    for (let i = 0; i < node.templateSpans.length; i += 1) {
      const s = node.templateSpans[i];
      expressions.push(tsToEstree(s.expression, sf, ts));
      quasis.push({ type: 'TemplateElement', ...tsLoc(sf, s.literal), value: { raw: s.literal.rawText ?? s.literal.text, cooked: s.literal.text }, tail: i === node.templateSpans.length - 1 });
    }
    return { type: 'TemplateLiteral', ...span, quasis, expressions };
  }
  if (ts.isTaggedTemplateExpression(node)) {
    return { type: 'TaggedTemplateExpression', ...span, tag: tsToEstree(node.tag, sf, ts), quasi: tsToEstree(node.template, sf, ts) };
  }
  if (ts.isBinaryExpression(node)) {
    const op = ts.tokenToString(node.operatorToken.kind);
    const left = tsToEstree(node.left, sf, ts);
    const right = tsToEstree(node.right, sf, ts);
    if (op === ',') {
      const expressions = left && left.type === 'SequenceExpression' ? [...left.expressions, right] : [left, right];
      return { type: 'SequenceExpression', ...span, expressions };
    }
    if (op === '=' || op === '+=' || op === '||=' || op === '??=') return { type: 'AssignmentExpression', ...span, operator: op, left, right };
    if (op === '&&' || op === '||' || op === '??') return { type: 'LogicalExpression', ...span, operator: op, left, right };
    return { type: 'BinaryExpression', ...span, operator: op, left, right };
  }
  if (ts.isPrefixUnaryExpression(node)) {
    return { type: 'UnaryExpression', ...span, operator: ts.tokenToString(node.operator), argument: tsToEstree(node.operand, sf, ts) };
  }
  if (ts.isTypeOfExpression(node)) return { type: 'UnaryExpression', ...span, operator: 'typeof', argument: tsToEstree(node.expression, sf, ts) };
  if (ts.isConditionalExpression(node)) {
    return { type: 'ConditionalExpression', ...span, test: tsToEstree(node.condition, sf, ts), consequent: tsToEstree(node.whenTrue, sf, ts), alternate: tsToEstree(node.whenFalse, sf, ts) };
  }
  if (ts.isAwaitExpression(node)) return { type: 'AwaitExpression', ...span, argument: tsToEstree(node.expression, sf, ts) };
  if (ts.isYieldExpression(node)) {
    return { type: 'YieldExpression', ...span, argument: node.expression ? tsToEstree(node.expression, sf, ts) : null, delegate: Boolean(node.asteriskToken) };
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) {
    return tsToEstree(node.expression, sf, ts);
  }
  if (ts.isObjectLiteralExpression(node)) {
    const object = {
      type: 'ObjectExpression',
      ...span,
      properties: node.properties.map((p) => {
        const pSpan = tsLoc(sf, p);
        if (ts.isSpreadAssignment(p)) return { type: 'SpreadElement', argument: tsToEstree(p.expression, sf, ts), ...pSpan };
        if (ts.isShorthandPropertyAssignment(p)) {
          const id = tsToEstree(p.name, sf, ts);
          return { type: 'Property', key: id, value: id, ...pSpan };
        }
        if (ts.isPropertyAssignment(p)) return { type: 'Property', key: tsToEstree(p.name, sf, ts), value: tsToEstree(p.initializer, sf, ts), ...pSpan };
        return null;
      }).filter(Boolean),
    };
    // For the binding index only, like the loop head: the walkers keep the shape they always had.
    const methods = node.properties.filter((p) => p.body && ts.isMethodDeclaration(p)).map((p) => ({ type: 'Property', key: tsToEstree(p.name, sf, ts), value: tsToEstree(p, sf, ts), ...tsLoc(sf, p) }));
    Object.defineProperty(object, 'tsMethods', { value: methods });
    return object;
  }
  if (ts.isArrayLiteralExpression(node)) {
    return {
      type: 'ArrayExpression',
      ...span,
      elements: node.elements.map((e) => (ts.isSpreadElement(e) ? { type: 'SpreadElement', argument: tsToEstree(e.expression, sf, ts), ...tsLoc(sf, e) } : tsToEstree(e, sf, ts))),
    };
  }
  if (ts.isSpreadElement(node)) return { type: 'SpreadElement', ...span, argument: tsToEstree(node.expression, sf, ts) };
  if (ts.isExportAssignment(node)) return { type: 'ExportDefaultDeclaration', ...span, declaration: tsToEstree(node.expression, sf, ts) };
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
    return { type: 'ClassBodyContainer', loc, body: node.members.map((m) => tsToEstree(m, sf, ts)).filter(Boolean) };
  }
  return null;
}

module.exports = { tsToEstree };
