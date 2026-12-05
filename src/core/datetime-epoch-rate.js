'use strict';

const { parseProgram } = require('./ast-ssrf-parse');
const { tokenizePython } = require('./ast-python-lexer');

/**
 * AST/token detector for division by an absolute Unix epoch timestamp instead
 * of an elapsed duration (GT-F.263 / KI 200: "a rate divided by epoch").
 *
 * Dividing a count by `Date.now()`, `new Date().getTime()`, `time.time()`, or
 * a constant-scaled form like `(Date.now() / 1000)` yields a near-zero rate
 * (~1e-12 or ~1e-9) because the denominator is the timestamp since 1970 rather
 * than `(Date.now() - startTime)`.
 *
 * Zero regexes: uses the canonical JS/TS ESTree parser (`ast-ssrf-parse.js`)
 * and Python 3 lexical tokenizer (`ast-python-lexer.js`).
 */

function unwrapJsExpr(node) {
  let cur = node;
  while (cur && typeof cur === 'object') {
    if (
      cur.type === 'ParenthesizedExpression' ||
      cur.type === 'TSAsExpression' ||
      cur.type === 'TSTypeAssertion' ||
      cur.type === 'TSNonNullExpression' ||
      cur.type === 'ChainExpression'
    ) {
      cur = cur.expression;
      continue;
    }
    break;
  }
  return cur;
}

function isNumericLiteral(node) {
  const cur = unwrapJsExpr(node);
  if (!cur) return false;
  if (cur.type === 'Literal' && typeof cur.value === 'number') return true;
  if (
    cur.type === 'UnaryExpression' &&
    (cur.operator === '+' || cur.operator === '-') &&
    cur.argument &&
    cur.argument.type === 'Literal' &&
    typeof cur.argument.value === 'number'
  ) {
    return true;
  }
  return false;
}

function jsEpochLabel(node) {
  const cur = unwrapJsExpr(node);
  if (!cur) return null;

  if (cur.type === 'CallExpression' && Array.isArray(cur.arguments) && cur.arguments.length === 0) {
    const callee = unwrapJsExpr(cur.callee);
    if (callee && callee.type === 'MemberExpression' && !callee.computed && callee.property && callee.property.type === 'Identifier') {
      const obj = unwrapJsExpr(callee.object);
      if (obj && obj.type === 'Identifier' && obj.name === 'Date' && callee.property.name === 'now') {
        return 'Date.now()';
      }
      if (
        obj &&
        obj.type === 'NewExpression' &&
        obj.callee &&
        obj.callee.type === 'Identifier' &&
        obj.callee.name === 'Date' &&
        Array.isArray(obj.arguments) &&
        obj.arguments.length === 0 &&
        callee.property.name === 'getTime'
      ) {
        return 'new Date().getTime()';
      }
    }
    return null;
  }

  if (cur.type === 'BinaryExpression' && (cur.operator === '/' || cur.operator === '*')) {
    if (isNumericLiteral(cur.right)) return jsEpochLabel(cur.left);
    if (cur.operator === '*' && isNumericLiteral(cur.left)) return jsEpochLabel(cur.right);
  }

  return null;
}

function walkJsAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range' || key === 'parent') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const child of val) walkJsAst(child, visit);
    } else if (val && typeof val.type === 'string') {
      walkJsAst(val, visit);
    }
  }
}

/**
 * Find JS/TS AST divisions where the denominator is an absolute Unix epoch call
 * (or constant unit-scaled epoch call) without subtracting a start timestamp.
 * @param {string} text
 * @param {string} [filePath='source.ts']
 * @returns {Array<{ line: number, expression: string }>}
 */
function findJsEpochDivisions(text, filePath = 'source.js') {
  if (!text || (!text.includes('Date.now') && !text.includes('getTime'))) return [];
  const parsed = parseProgram(text, filePath);
  if (!parsed || !parsed.ok || !parsed.program) return [];

  const hits = [];
  walkJsAst(parsed.program, (node) => {
    const isDiv =
      (node.type === 'BinaryExpression' && node.operator === '/') ||
      (node.type === 'AssignmentExpression' && node.operator === '/=');
    if (!isDiv) return;
    const label = jsEpochLabel(node.right);
    if (!label) return;
    const line = (node.right && node.right.loc && node.right.loc.start && node.right.loc.start.line) ||
      (node.loc && node.loc.start && node.loc.start.line) || 1;
    hits.push({ line, expression: label });
  });
  return hits;
}

function matchPyEpochCall(tokens, idx) {
  const t0 = tokens[idx];
  const t1 = tokens[idx + 1];
  const t2 = tokens[idx + 2];
  const t3 = tokens[idx + 3];
  const t4 = tokens[idx + 4];
  if (
    t0 && t0.type === 'ident' && t0.value === 'time' &&
    t1 && t1.type === 'punct' && t1.value === '.' &&
    t2 && t2.type === 'ident' && (t2.value === 'time' || t2.value === 'time_ns') &&
    t3 && t3.type === 'punct' && t3.value === '(' &&
    t4 && t4.type === 'punct' && t4.value === ')'
  ) {
    return { expression: `time.${t2.value}()`, end: idx + 5 };
  }
  return null;
}

function pyInnerEpochLabel(slice) {
  let start = 0;
  let end = slice.length;
  while (
    end - start >= 2 &&
    slice[start].type === 'punct' && slice[start].value === '(' &&
    slice[end - 1].type === 'punct' && slice[end - 1].value === ')'
  ) {
    let depth = 0;
    let wrapsAll = true;
    for (let k = start; k < end - 1; k += 1) {
      if (slice[k].type === 'punct' && slice[k].value === '(') depth += 1;
      else if (slice[k].type === 'punct' && slice[k].value === ')') depth -= 1;
      if (depth === 0) { wrapsAll = false; break; }
    }
    if (!wrapsAll) break;
    start += 1;
    end -= 1;
  }

  const inner = slice.slice(start, end);
  const direct = matchPyEpochCall(inner, 0);
  if (direct) {
    if (direct.end === inner.length) return direct.expression;
    if (
      direct.end + 2 === inner.length &&
      (inner[direct.end].type === 'punct' || inner[direct.end].type === 'op') &&
      (inner[direct.end].value === '/' || inner[direct.end].value === '//' || inner[direct.end].value === '*') &&
      inner[direct.end + 1].type === 'number'
    ) {
      return direct.expression;
    }
  }
  if (
    inner.length === 7 &&
    inner[0].type === 'number' &&
    inner[1].type === 'punct' && inner[1].value === '*'
  ) {
    const rhs = matchPyEpochCall(inner, 2);
    if (rhs && rhs.end === inner.length) return rhs.expression;
  }
  return null;
}

/**
 * Find Python token-level divisions where the denominator is `time.time()` or
 * `time.time_ns()` (bare or constant-scaled in parens) without subtracting a
 * start timestamp.
 * @param {string} text
 * @returns {Array<{ line: number, expression: string }>}
 */
function findPyEpochDivisions(text) {
  if (!text || !text.includes('time.time')) return [];
  const tokens = tokenizePython(text);
  const hits = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type !== 'punct' && tok.type !== 'op') continue;
    if (tok.value !== '/' && tok.value !== '//' && tok.value !== '/=' && tok.value !== '//=') continue;

    const direct = matchPyEpochCall(tokens, i + 1);
    if (direct) {
      hits.push({ line: tok.line, expression: direct.expression });
      continue;
    }

    const next = tokens[i + 1];
    if (next && next.type === 'punct' && next.value === '(') {
      let depth = 0;
      let closeIdx = -1;
      for (let j = i + 1; j < tokens.length; j += 1) {
        if (tokens[j].type === 'punct' && tokens[j].value === '(') depth += 1;
        else if (tokens[j].type === 'punct' && tokens[j].value === ')') {
          depth -= 1;
          if (depth === 0) { closeIdx = j; break; }
        }
      }
      if (closeIdx > i + 1) {
        const label = pyInnerEpochLabel(tokens.slice(i + 1, closeIdx + 1));
        if (label) hits.push({ line: tok.line, expression: label });
      }
    }
  }
  return hits;
}

module.exports = { findJsEpochDivisions, findPyEpochDivisions };
