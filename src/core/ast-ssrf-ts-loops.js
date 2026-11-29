'use strict';

/**
 * TypeScript -> ESTree normalizer for loops, `switch`, labels, `break` and
 * `continue`, used by `ast-ssrf-parse.js`. The produced shapes are exactly the
 * ones acorn emits, so `ast-ssrf-loops.js` has one definition to walk.
 */

function declList(list, sf, ts, norm, loc) {
  return {
    type: 'VariableDeclaration',
    declarations: list.declarations.map((d) => ({ type: 'VariableDeclarator', id: norm(d.name, sf, ts), init: norm(d.initializer, sf, ts), loc })),
    loc,
  };
}

function head(node, sf, ts, norm, loc) {
  if (!node) return null;
  if (ts.isVariableDeclarationList(node)) return declList(node, sf, ts, norm, loc);
  return norm(node, sf, ts);
}

function normalizeTsControlFlow(node, sf, ts, norm, loc) {
  const body = (n) => norm(n, sf, ts);
  if (ts.isForStatement(node)) {
    return { type: 'ForStatement', init: head(node.initializer, sf, ts, norm, loc), test: body(node.condition), update: body(node.incrementor), body: body(node.statement), loc };
  }
  if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
    return { type: ts.isForOfStatement(node) ? 'ForOfStatement' : 'ForInStatement', left: head(node.initializer, sf, ts, norm, loc), right: body(node.expression), body: body(node.statement), loc };
  }
  if (ts.isWhileStatement(node)) return { type: 'WhileStatement', test: body(node.expression), body: body(node.statement), loc };
  if (ts.isDoStatement(node)) return { type: 'DoWhileStatement', test: body(node.expression), body: body(node.statement), loc };
  if (ts.isLabeledStatement(node)) return { type: 'LabeledStatement', body: body(node.statement), loc };
  if (ts.isBreakStatement(node)) return { type: 'BreakStatement', loc };
  if (ts.isContinueStatement(node)) return { type: 'ContinueStatement', loc };
  if (ts.isSwitchStatement(node)) {
    const cases = node.caseBlock.clauses.map((c) => ({
      type: 'SwitchCase',
      test: ts.isCaseClause(c) ? body(c.expression) : null,
      consequent: c.statements.map(body).filter(Boolean),
    }));
    return { type: 'SwitchStatement', discriminant: body(node.expression), cases, loc };
  }
  return null;
}

module.exports = { normalizeTsControlFlow };
