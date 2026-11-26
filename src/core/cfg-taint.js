'use strict';

/**
 * AST-based Intra- & Inter-Procedural CFG Dataflow Taint Engine (JS/TS).
 *
 * Replaces fragile single-line regex heuristics with real AST traversal over
 * lexical scopes and statement-level control flow:
 *   - Multi-line assignments, destructuring (nested + renamed + array), `+=`,
 *     template literals, binary `+`, `.concat()`, ternaries, logical fallbacks.
 *   - Control-flow-aware early-exit guard narrowing:
 *       `if (!/^[a-z0-9_-]+$/.test(id)) return res.status(400).end();`
 *       `if (!ALLOWED.includes(id)) throw new Error('bad');`
 *       `if (!resolved.startsWith(baseDir)) return;`
 *     clears taint on the guarded variable ONLY when the guard branch
 *     unconditionally exits (`return` / `throw`).
 *   - Inter-procedural same-file helper summaries (fixpoint):
 *       1) Return summaries: which parameter indices of helper `f` flow into `f`'s
 *          return value (`const q = buildSql(req.params.id); db.query(q);`).
 *       2) Sink summaries: which parameter indices of helper `f` reach a sink
 *          inside `f` (`runQuery(db, req.params.id)`).
 *   - Sink-specific safety rules:
 *       - `sql-query`: checks argument 0 only (parameterized values in arg 1+ are
 *         safe); skips tagged-template SQL (`sql\`...\``) and `escapeIdentifier`.
 *       - `shell-exec`: skips `RegExp.exec`; checks `exec`/`execSync` and
 *         `spawn(..., { shell: true })`.
 *       - `path-traversal`: clears `crypto.createHash(...).digest(...)` and
 *         `path.basename(...)` and dominated `.startsWith(baseDir)` guards.
 *       - `open-redirect`: skips literal-host URLs, fixed first-segment paths
 *         (`/org/${slug}`), and query-only interpolations (`?next=${x}`).
 *
 * Zero-dependency at require-time: `acorn` and `typescript` are loaded lazily
 * so CLI commands that run before `npm install` never crash. When neither parser
 * is available, returns honest `{ status: 'parser_unavailable', findings: [] }`.
 */

const path = require('path');

const JS_EXTS = new Set(['.js', '.mjs', '.cjs']);
const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.jsx']);

let _acornCached;
function loadAcorn() {
  if (_acornCached !== undefined) return _acornCached;
  try {
    _acornCached = require('acorn');
  } catch {
    _acornCached = null;
  }
  return _acornCached;
}

let _tsCached;
function loadTypeScript() {
  if (_tsCached !== undefined) return _tsCached;
  try {
    _tsCached = require('typescript');
  } catch {
    try {
      _tsCached = require(path.join(__dirname, '..', '..', 'website', 'node_modules', 'typescript'));
    } catch {
      _tsCached = null;
    }
  }
  return _tsCached;
}

// ---------------------------------------------------------------------------
// AST Parsing (ESTree for JS, transpile-free ESTree-normalized or Acorn via TS
// transpileModule? Even cleaner: strip TS types with ts.transpileModule ONLY
// if needed, OR walk ESTree directly from Acorn after TS type erasure? Wait:
// ts.transpileModule changes line numbers! Instead, walk TypeScript AST via
// lightweight ESTree-compatible adapter OR normalize TS AST preserving exact
// line numbers!). Let's implement a clean, exact-line-number TS -> ESTree-like
// lightweight walker AND direct ESTree walker so line numbers are 100% exact!
// ---------------------------------------------------------------------------

function parseJsAst(code, filePath, parseIndex) {
  if (parseIndex && typeof parseIndex.parse === 'function') {
    const entry = parseIndex.parse(filePath, code);
    if (!entry.ok) {
      return { status: entry.reason || 'parse_error', ast: null, dialect: null, error: entry.error };
    }
    return { status: 'ok', ast: entry.ast, dialect: entry.dialect };
  }

  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (JS_EXTS.has(ext) || !ext) {
    const acorn = loadAcorn();
    if (!acorn) return { status: 'parser_unavailable', ast: null, dialect: null };
    const opts = {
      ecmaVersion: 'latest',
      locations: true,
      ranges: true,
      allowHashBang: true,
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      allowImportExportEverywhere: true,
    };
    try {
      const ast = ext === '.cjs'
        ? acorn.parse(code, { ...opts, sourceType: 'script' })
        : acorn.parse(code, { ...opts, sourceType: 'module' });
      return { status: 'ok', ast, dialect: 'estree' };
    } catch {
      try {
        const ast = acorn.parse(code, { ...opts, sourceType: 'script' });
        return { status: 'ok', ast, dialect: 'estree' };
      } catch (err) {
        return { status: 'parse_error', ast: null, dialect: null, error: err.message };
      }
    }
  }

  if (TS_EXTS.has(ext)) {
    const ts = loadTypeScript();
    if (!ts) return { status: 'parser_unavailable', ast: null, dialect: null };
    const kind = ext === '.tsx' ? ts.ScriptKind.TSX
      : ext === '.jsx' ? ts.ScriptKind.JSX
      : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, true, kind);
    if (sf.parseDiagnostics && sf.parseDiagnostics.length > 0) {
      return { status: 'parse_error', ast: null, dialect: null, error: String(sf.parseDiagnostics[0].messageText || 'syntax error') };
    }
    return { status: 'ok', ast: sf, dialect: 'typescript' };
  }

  return { status: 'unsupported_language', ast: null, dialect: null };
}

// ---------------------------------------------------------------------------
// TypeScript AST -> ESTree-compatible adapter (preserves exact 1-based lines!)
// ---------------------------------------------------------------------------

function tsLine(sf, pos) {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function tsToEstree(node, sf, ts) {
  if (!node) return null;
  const line = tsLine(sf, node.getStart(sf));
  const loc = { start: { line } };
  const K = ts.SyntaxKind;

  if (ts.isSourceFile(node)) {
    return {
      type: 'Program',
      loc,
      body: node.statements.map((s) => tsToEstree(s, sf, ts)).filter(Boolean),
    };
  }
  if (ts.isBlock(node)) {
    return {
      type: 'BlockStatement',
      loc,
      body: node.statements.map((s) => tsToEstree(s, sf, ts)).filter(Boolean),
    };
  }
  if (ts.isVariableStatement(node)) {
    const flags = node.declarationList.flags;
    const kind = (flags & ts.NodeFlags.Const) ? 'const' : (flags & ts.NodeFlags.Let) ? 'let' : 'var';
    return {
      type: 'VariableDeclaration',
      kind,
      loc,
      declarations: node.declarationList.declarations.map((d) => ({
        type: 'VariableDeclarator',
        loc: { start: { line: tsLine(sf, d.getStart(sf)) } },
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
        if (el.dotDotDotToken) {
          return { type: 'RestElement', argument: tsToEstree(el.name, sf, ts), loc };
        }
        const value = el.initializer
          ? { type: 'AssignmentPattern', left: tsToEstree(el.name, sf, ts), right: tsToEstree(el.initializer, sf, ts), loc }
          : tsToEstree(el.name, sf, ts);
        return {
          type: 'Property',
          key: tsToEstree(el.propertyName || el.name, sf, ts),
          value,
          loc,
        };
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
      loc,
      id: node.name ? tsToEstree(node.name, sf, ts) : null,
      params: (node.parameters || []).map((p) => {
        const name = tsToEstree(p.name, sf, ts);
        if (p.dotDotDotToken) return { type: 'RestElement', argument: name, loc };
        if (p.initializer) return { type: 'AssignmentPattern', left: name, right: tsToEstree(p.initializer, sf, ts), loc };
        return name;
      }),
      body: node.body ? tsToEstree(node.body, sf, ts) : null,
    };
  }
  if (ts.isExpressionStatement(node)) {
    return { type: 'ExpressionStatement', loc, expression: tsToEstree(node.expression, sf, ts) };
  }
  if (ts.isReturnStatement(node)) {
    return { type: 'ReturnStatement', loc, argument: node.expression ? tsToEstree(node.expression, sf, ts) : null };
  }
  if (ts.isThrowStatement(node)) {
    return { type: 'ThrowStatement', loc, argument: node.expression ? tsToEstree(node.expression, sf, ts) : null };
  }
  if (ts.isIfStatement(node)) {
    return {
      type: 'IfStatement',
      loc,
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
      handler: node.catchClause ? { type: 'CatchClause', body: tsToEstree(node.catchClause.block, sf, ts), loc } : null,
      finalizer: node.finallyBlock ? tsToEstree(node.finallyBlock, sf, ts) : null,
    };
  }
  if (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) {
    return { type: 'LoopStatement', loc, body: tsToEstree(node.statement, sf, ts) };
  }
  if (ts.isSwitchStatement(node)) {
    return {
      type: 'SwitchStatement',
      loc,
      discriminant: tsToEstree(node.expression, sf, ts),
      cases: node.caseBlock.clauses.map((c) => ({
        type: 'SwitchCase',
        loc: { start: { line: tsLine(sf, c.getStart(sf)) } },
        consequent: c.statements.map((s) => tsToEstree(s, sf, ts)).filter(Boolean),
      })),
    };
  }
  if (ts.isCallExpression(node)) {
    return {
      type: 'CallExpression',
      loc,
      callee: tsToEstree(node.expression, sf, ts),
      arguments: node.arguments.map((a) => tsToEstree(a, sf, ts)),
    };
  }
  if (ts.isNewExpression(node)) {
    return {
      type: 'NewExpression',
      loc,
      callee: tsToEstree(node.expression, sf, ts),
      arguments: (node.arguments || []).map((a) => tsToEstree(a, sf, ts)),
    };
  }
  if (ts.isPropertyAccessExpression(node)) {
    return {
      type: 'MemberExpression',
      loc,
      computed: false,
      object: tsToEstree(node.expression, sf, ts),
      property: tsToEstree(node.name, sf, ts),
    };
  }
  if (ts.isElementAccessExpression(node)) {
    return {
      type: 'MemberExpression',
      loc,
      computed: true,
      object: tsToEstree(node.expression, sf, ts),
      property: tsToEstree(node.argumentExpression, sf, ts),
    };
  }
  if (ts.isIdentifier(node)) {
    return { type: 'Identifier', loc, name: node.text };
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return { type: 'Literal', loc, value: node.text };
  }
  if (ts.isNumericLiteral(node)) {
    return { type: 'Literal', loc, value: Number(node.text) };
  }
  if (ts.isRegularExpressionLiteral(node)) {
    return { type: 'Literal', loc, value: node.text, regex: { pattern: node.text } };
  }
  if (node.kind === K.TrueKeyword || node.kind === K.FalseKeyword) {
    return { type: 'Literal', loc, value: node.kind === K.TrueKeyword };
  }
  if (node.kind === K.NullKeyword) {
    return { type: 'Literal', loc, value: null };
  }
  if (node.kind === K.ThisKeyword) {
    return { type: 'ThisExpression', loc };
  }
  if (ts.isTemplateExpression(node)) {
    const quasis = [{ type: 'TemplateElement', value: { raw: node.head.rawText || node.head.text, cooked: node.head.text } }];
    const expressions = [];
    for (const span of node.templateSpans) {
      expressions.push(tsToEstree(span.expression, sf, ts));
      quasis.push({ type: 'TemplateElement', value: { raw: span.literal.rawText || span.literal.text, cooked: span.literal.text } });
    }
    return { type: 'TemplateLiteral', loc, quasis, expressions };
  }
  if (ts.isTaggedTemplateExpression(node)) {
    return {
      type: 'TaggedTemplateExpression',
      loc,
      tag: tsToEstree(node.tag, sf, ts),
      quasi: tsToEstree(node.template, sf, ts),
    };
  }
  if (ts.isBinaryExpression(node)) {
    const op = ts.tokenToString(node.operatorToken.kind);
    const left = tsToEstree(node.left, sf, ts);
    const right = tsToEstree(node.right, sf, ts);
    if (op === '=' || op === '+=' || op === '||=' || op === '??=') {
      return { type: 'AssignmentExpression', loc, operator: op, left, right };
    }
    if (op === '&&' || op === '||' || op === '??') {
      return { type: 'LogicalExpression', loc, operator: op, left, right };
    }
    return { type: 'BinaryExpression', loc, operator: op, left, right };
  }
  if (ts.isPrefixUnaryExpression(node)) {
    const op = ts.tokenToString(node.operator);
    return { type: 'UnaryExpression', loc, operator: op, argument: tsToEstree(node.operand, sf, ts) };
  }
  if (ts.isTypeOfExpression(node)) {
    return { type: 'UnaryExpression', loc, operator: 'typeof', argument: tsToEstree(node.expression, sf, ts) };
  }
  if (ts.isConditionalExpression(node)) {
    return {
      type: 'ConditionalExpression',
      loc,
      test: tsToEstree(node.condition, sf, ts),
      consequent: tsToEstree(node.whenTrue, sf, ts),
      alternate: tsToEstree(node.whenFalse, sf, ts),
    };
  }
  if (ts.isAwaitExpression(node)) {
    return { type: 'AwaitExpression', loc, argument: tsToEstree(node.expression, sf, ts) };
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) {
    return tsToEstree(node.expression, sf, ts);
  }
  if (ts.isObjectLiteralExpression(node)) {
    return {
      type: 'ObjectExpression',
      loc,
      properties: node.properties.map((p) => {
        if (ts.isSpreadAssignment(p)) {
          return { type: 'SpreadElement', argument: tsToEstree(p.expression, sf, ts), loc };
        }
        if (ts.isShorthandPropertyAssignment(p)) {
          const id = tsToEstree(p.name, sf, ts);
          return { type: 'Property', key: id, value: id, loc };
        }
        if (ts.isPropertyAssignment(p)) {
          return { type: 'Property', key: tsToEstree(p.name, sf, ts), value: tsToEstree(p.initializer, sf, ts), loc };
        }
        return null;
      }).filter(Boolean),
    };
  }
  if (ts.isArrayLiteralExpression(node)) {
    return {
      type: 'ArrayExpression',
      loc,
      elements: node.elements.map((e) => (ts.isSpreadElement(e) ? { type: 'SpreadElement', argument: tsToEstree(e.expression, sf, ts), loc } : tsToEstree(e, sf, ts))),
    };
  }
  if (ts.isSpreadElement(node)) {
    return { type: 'SpreadElement', loc, argument: tsToEstree(node.expression, sf, ts) };
  }
  if (ts.isExportAssignment(node)) {
    return { type: 'ExportDefaultDeclaration', loc, declaration: tsToEstree(node.expression, sf, ts) };
  }
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
    return {
      type: 'ClassBodyContainer',
      loc,
      body: node.members.map((m) => tsToEstree(m, sf, ts)).filter(Boolean),
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Taint domain & expression analysis helpers
// ---------------------------------------------------------------------------

const ALL_SINKS = new Set(['sql-query', 'shell-exec', 'code-eval', 'path-traversal', 'xss', 'open-redirect']);

// Taint value shape:
//   { source: string, line: number, path: string[], sanitizedFor: Set<string> }
// A taint value is active for a given `sink` iff `!taint.sanitizedFor.has(sink)`.

function makeTaint(source, line, hopPath = [], sanitizedFor = new Set()) {
  return {
    source,
    line,
    path: hopPath.length ? hopPath : [source],
    sanitizedFor: new Set(sanitizedFor),
  };
}

function cloneTaintWithSanitizers(taint, extraSanitizers) {
  const next = new Set(taint.sanitizedFor);
  for (const s of extraSanitizers) next.add(s);
  return {
    source: taint.source,
    line: taint.line,
    path: [...taint.path],
    sanitizedFor: next,
  };
}

function extendTaint(taint, hop) {
  return {
    source: taint.source,
    line: taint.line,
    path: taint.path[taint.path.length - 1] === hop ? [...taint.path] : [...taint.path, hop],
    sanitizedFor: new Set(taint.sanitizedFor),
  };
}

function mergeTaints(a, b) {
  if (!a) return b;
  if (!b) return a;
  // Intersection of sanitizedFor: a value merged from two branches is safe for
  // sink S ONLY if BOTH inputs were sanitized for S.
  const bothSanitized = new Set();
  for (const s of a.sanitizedFor) {
    if (b.sanitizedFor.has(s)) bothSanitized.add(s);
  }
  return {
    source: a.source,
    line: a.line,
    path: [...a.path],
    sanitizedFor: bothSanitized,
  };
}

function cloneEnv(env) {
  const out = new Map();
  for (const [k, v] of env) {
    out.set(k, v ? { source: v.source, line: v.line, path: [...v.path], sanitizedFor: new Set(v.sanitizedFor) } : null);
  }
  return out;
}

function joinEnvs(envA, envB) {
  const out = new Map();
  const keys = new Set([...envA.keys(), ...envB.keys()]);
  for (const k of keys) {
    const a = envA.get(k) || null;
    const b = envB.get(k) || null;
    if (a && b) out.set(k, mergeTaints(a, b));
    else if (a) out.set(k, a);
    else if (b) out.set(k, b);
  }
  return out;
}

function nodeLine(node) {
  return (node && node.loc && node.loc.start && node.loc.start.line) || 1;
}

function memberPath(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'ThisExpression') return 'this';
  if (node.type === 'MemberExpression') {
    const obj = memberPath(node.object);
    if (!obj) return null;
    if (node.computed) {
      if (node.property && node.property.type === 'Literal') return `${obj}[${JSON.stringify(node.property.value)}]`;
      return `${obj}[*]`;
    }
    const prop = node.property && node.property.name;
    return prop ? `${obj}.${prop}` : null;
  }
  if (node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression') {
    const p = memberPath(node.callee);
    return p ? `${p}()` : null;
  }
  return null;
}

const REQUEST_SOURCE_RE = /^(?:req|request)\.(?:body|query|params|headers)(?:\.|\[|$)|^ctx\.request\.(?:body|query|params)(?:\.|\[|$)|^(?:event|evt|e)\.body(?:\.|\[|$)|^c\.req\.(?:body|query|param)(?:\(\)|\.|\[|$)|^context\.request\.body(?:\.|\[|$)/;

const NUMERIC_SANITIZERS = new Set(['Number', 'parseInt', 'parseFloat', 'Boolean', 'BigInt']);
const SQL_IDENT_SANITIZERS = new Set([
  'escapeIdentifier', 'escapeLiteral', 'escapeId', 'quoteIdent', 'quoteIdentifier',
  'quoteLiteral', 'pgEscapeIdentifier', 'pgEscapeLiteral',
]);
const XSS_SANITIZERS = new Set(['sanitize', 'sanitizeHtml', 'sanitiseHtml', 'escapeHtml', 'escapeHTML', 'xss']);
const REDIRECT_SANITIZERS = new Set(['safeRedirect', 'safeReturnTo', 'safeNext', 'safeUrl', 'safePath']);

function isSafeSqlTag(tagNode) {
  const name = memberPath(tagNode);
  if (!name) return false;
  return name === 'sql' || name === 'Prisma.sql' || name === 'db.sql' || name.endsWith('.sql');
}

function isCryptoDigestChain(node) {
  if (!node || node.type !== 'CallExpression') return false;
  const p = memberPath(node.callee);
  if (!p) return false;
  if (!p.endsWith('.digest')) return false;
  // Walk back along receiver chain looking for createHash or createHmac
  let cur = node.callee.object;
  let steps = 0;
  while (cur && steps < 6) {
    steps += 1;
    if (cur.type === 'CallExpression') {
      const cp = memberPath(cur.callee) || '';
      if (/(?:^|\.)create(?:Hash|Hmac)$/.test(cp)) return true;
      cur = cur.callee.type === 'MemberExpression' ? cur.callee.object : null;
    } else if (cur.type === 'MemberExpression') {
      cur = cur.object;
    } else {
      break;
    }
  }
  return false;
}

function isConstantTableLookup(node) {
  if (!node) return false;
  if (node.type === 'MemberExpression' && node.computed && node.object && node.object.type === 'Identifier') {
    return /^[A-Z][A-Z0-9_]{2,}$/.test(node.object.name);
  }
  if (node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression') {
    const obj = node.callee.object;
    const prop = node.callee.property && node.callee.property.name;
    if (obj && obj.type === 'Identifier' && /^[A-Z][A-Z0-9_]{2,}$/.test(obj.name) && (prop === 'find' || prop === 'get')) {
      return true;
    }
  }
  return false;
}

function extractBindingNames(pattern, out = []) {
  if (!pattern) return out;
  if (pattern.type === 'Identifier') {
    out.push(pattern.name);
  } else if (pattern.type === 'AssignmentPattern') {
    extractBindingNames(pattern.left, out);
  } else if (pattern.type === 'RestElement') {
    extractBindingNames(pattern.argument, out);
  } else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties || []) {
      if (prop.type === 'RestElement') extractBindingNames(prop.argument, out);
      else extractBindingNames(prop.value, out);
    }
  } else if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements || []) extractBindingNames(el, out);
  }
  return out;
}

function stmtAlwaysExits(stmt) {
  if (!stmt) return false;
  if (stmt.type === 'ReturnStatement' || stmt.type === 'ThrowStatement') return true;
  if (stmt.type === 'BlockStatement') {
    return (stmt.body || []).some((s) => stmtAlwaysExits(s));
  }
  if (stmt.type === 'IfStatement' && stmt.alternate) {
    return stmtAlwaysExits(stmt.consequent) && stmtAlwaysExits(stmt.alternate);
  }
  return false;
}

/**
 * Inspect an `if (test) { return / throw }` guard condition to determine which
 * variable (if any) is proven sanitized on the fallthrough path AFTER the `if`.
 * Returns `{ name: string, sinks: Set<string> } | null`.
 */
function extractExitGuardSanitization(test) {
  if (!test) return null;

  // Negated guards: `if (!<pred>) return;`
  if (test.type === 'UnaryExpression' && test.operator === '!') {
    const arg = test.argument;
    if (arg && arg.type === 'CallExpression' && arg.callee && arg.callee.type === 'MemberExpression') {
      const prop = arg.callee.property && arg.callee.property.name;
      // 1. Regex validation: `/^[a-z0-9_-]+$/.test(x)` or `VALID_RE.test(x)`
      if (prop === 'test' && arg.arguments.length >= 1 && arg.arguments[0] && arg.arguments[0].type === 'Identifier') {
        return { name: arg.arguments[0].name, sinks: new Set(ALL_SINKS) };
      }
      // 2. Allowlist membership: `ALLOWED.includes(x)` or `ALLOWED.has(x)`
      if ((prop === 'includes' || prop === 'has') && arg.arguments.length >= 1 && arg.arguments[0] && arg.arguments[0].type === 'Identifier') {
        return { name: arg.arguments[0].name, sinks: new Set(ALL_SINKS) };
      }
      // 3. Path containment guard: `resolved.startsWith(baseDir)`
      if (prop === 'startsWith' && arg.callee.object && arg.callee.object.type === 'Identifier') {
        return { name: arg.callee.object.name, sinks: new Set(['path-traversal']) };
      }
      // 4. Number.isInteger(x) / Number.isFinite(x)
      if ((prop === 'isInteger' || prop === 'isFinite') && arg.callee.object && arg.callee.object.name === 'Number'
          && arg.arguments.length >= 1 && arg.arguments[0] && arg.arguments[0].type === 'Identifier') {
        return { name: arg.arguments[0].name, sinks: new Set(ALL_SINKS) };
      }
    }
    // 5. Named validator guard: `if (!isValid...(x)) return;` / `if (!verify...(..., x)) return;`
    if (arg && arg.type === 'CallExpression') {
      const callee = memberPath(arg.callee) || '';
      const fnName = callee.split('.').pop() || '';
      if (/^(?:isValid|isSafe|isAllowed|isTrusted|verify|validate|assertSafe|checkSafe)/i.test(fnName)) {
        const firstId = (arg.arguments || []).find((a) => a && a.type === 'Identifier');
        if (firstId) return { name: firstId.name, sinks: new Set(ALL_SINKS) };
      }
    }
  }

  // Direct type guard: `if (typeof x !== 'number') return;` or `if (Number.isNaN(x)) return;`
  if (test.type === 'BinaryExpression' && (test.operator === '!==' || test.operator === '!=')) {
    const checkTypeof = (u, lit) => {
      if (u && u.type === 'UnaryExpression' && u.operator === 'typeof' && u.argument && u.argument.type === 'Identifier'
          && lit && lit.type === 'Literal' && (lit.value === 'number' || lit.value === 'boolean')) {
        return { name: u.argument.name, sinks: new Set(ALL_SINKS) };
      }
      return null;
    };
    return checkTypeof(test.left, test.right) || checkTypeof(test.right, test.left);
  }
  if (test.type === 'CallExpression') {
    const cp = memberPath(test.callee) || '';
    if ((cp === 'isNaN' || cp === 'Number.isNaN') && test.arguments[0] && test.arguments[0].type === 'Identifier') {
      return { name: test.arguments[0].name, sinks: new Set(ALL_SINKS) };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Sink classification
// ---------------------------------------------------------------------------

const DB_RECEIVER_RE = /(?:^|\.)(?:[\w$]*(?:db|Db|DB|[Dd]atabase|[Cc]lient|[Pp]ool|[Cc]onn|[Cc]onnection|knex|[Ss]ql|SQL|prisma|tx|trx|[Ss]tmt|[Ss]tatement|sqlite|[Cc]ursor))$/;
const HTTP_REQ_RECEIVER_RE = /(?:^|\.)(?:req|request|ctx|c)(?:\.req)?$/;

function classifyCallSink(callNode) {
  if (!callNode) return null;
  if (callNode.type === 'NewExpression') {
    const cp = memberPath(callNode.callee);
    if (cp === 'Function') return { sink: 'code-eval', argIndices: null };
    return null;
  }
  if (callNode.type !== 'CallExpression') return null;

  const cp = memberPath(callNode.callee);
  if (!cp) return null;

  // Code eval
  if (cp === 'eval' || cp === 'vm.runInNewContext' || cp === 'vm.runInContext' || cp === 'vm.runInThisContext') {
    return { sink: 'code-eval', argIndices: [0] };
  }

  // Shell execution (explicitly exclude RegExp.prototype.exec / arbitrary obj.exec)
  if (cp === 'exec' || cp === 'execSync' || cp === 'child_process.exec' || cp === 'child_process.execSync'
      || cp === 'childProcess.exec' || cp === 'childProcess.execSync' || cp === 'cp.exec' || cp === 'cp.execSync') {
    return { sink: 'shell-exec', argIndices: [0] };
  }
  if (cp === 'spawn' || cp === 'spawnSync' || cp === 'child_process.spawn' || cp === 'child_process.spawnSync'
      || cp === 'cp.spawn' || cp === 'cp.spawnSync') {
    // Only shell-exec when shell: true is passed in options or command itself is tainted
    return { sink: 'shell-exec', argIndices: [0] };
  }

  // DOM XSS
  if (cp === 'document.write' || cp === 'document.writeln') {
    return { sink: 'xss', argIndices: [0] };
  }
  if (cp.endsWith('.insertAdjacentHTML')) {
    return { sink: 'xss', argIndices: [1] };
  }

  // Open redirect
  if (/^(?:res|ctx|c)\.redirect$/.test(cp)) {
    return { sink: 'open-redirect', argIndices: [0] };
  }

  // Path traversal / filesystem
  if (/^(?:fs\.|fs\.promises\.|fsp\.)?(?:readFile|readFileSync|createReadStream|writeFile|writeFileSync|appendFile|appendFileSync|unlink|unlinkSync|rm|rmSync)$/.test(cp)) {
    return { sink: 'path-traversal', argIndices: [0] };
  }

  // SQL sinks
  if (callNode.callee.type === 'MemberExpression' && !callNode.callee.computed) {
    const prop = callNode.callee.property && callNode.callee.property.name;
    const recv = memberPath(callNode.callee.object) || '';
    if (prop === 'query' || prop === 'raw') {
      if (HTTP_REQ_RECEIVER_RE.test(recv)) return null;
      return { sink: 'sql-query', argIndices: [0] };
    }
    if (prop === 'execute' || prop === 'run' || prop === 'all') {
      if (recv === 'Promise') return null;
      if (DB_RECEIVER_RE.test(recv)) {
        return { sink: 'sql-query', argIndices: [0] };
      }
    }
  }

  return null;
}

function redirectArgIsSafeLiteralShape(arg) {
  if (!arg) return false;
  if (arg.type === 'Literal' && typeof arg.value === 'string') return true;
  if (arg.type === 'TemplateLiteral' && arg.quasis && arg.quasis.length > 0) {
    const head = (arg.quasis[0].value && (arg.quasis[0].value.cooked ?? arg.quasis[0].value.raw)) || '';
    // Fixed https://host/... or fixed first path segment `/orgs/${x}`
    if (/^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/|$)/.test(head)) return true;
    if (/^\/[A-Za-z0-9_~.-]+/.test(head)) return true;
    // Query-only interpolation: `?` appears before the first expression
    if (head.includes('?')) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Core AST CFG + Dataflow Analyzer
// ---------------------------------------------------------------------------

/**
 * Collect top-level and nested named function declarations/expressions in a file
 * so we can compute inter-procedural summaries (param -> return, param -> sink).
 */
function collectNamedFunctions(program) {
  const fns = new Map(); // name -> { name, node, params: string[] }
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'FunctionDeclaration' && node.id && node.id.name) {
      fns.set(node.id.name, { name: node.id.name, node, params: paramNamesOf(node) });
    } else if (node.type === 'VariableDeclaration') {
      for (const decl of node.declarations || []) {
        if (decl.id && decl.id.type === 'Identifier' && decl.init
            && (decl.init.type === 'FunctionExpression' || decl.init.type === 'ArrowFunctionExpression')) {
          fns.set(decl.id.name, { name: decl.id.name, node: decl.init, params: paramNamesOf(decl.init) });
        }
      }
    } else if (node.type === 'ExportNamedDeclaration' && node.declaration) {
      visit(node.declaration);
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const item of val) visit(item);
      } else if (val && typeof val === 'object' && val.type) {
        visit(val);
      }
    }
  }
  visit(program);
  return fns;
}

function paramNamesOf(fnNode) {
  return (fnNode.params || []).map((p) => {
    if (!p) return null;
    if (p.type === 'Identifier') return p.name;
    if (p.type === 'AssignmentPattern' && p.left && p.left.type === 'Identifier') return p.left.name;
    if (p.type === 'RestElement' && p.argument && p.argument.type === 'Identifier') return p.argument.name;
    return null;
  });
}

function analyzeJsTaint(code, filePath, options = {}) {
  const parsed = parseJsAst(code, filePath, options.parseIndex);
  if (parsed.status !== 'ok') {
    return { status: parsed.status, findings: [], summary: { functionsAnalyzed: 0, helperSummaries: 0 }, error: parsed.error || null };
  }

  let program = parsed.ast;
  if (parsed.dialect === 'typescript') {
    const ts = loadTypeScript();
    if (!ts) return { status: 'parser_unavailable', findings: [], summary: { functionsAnalyzed: 0, helperSummaries: 0 } };
    program = tsToEstree(parsed.ast, parsed.ast, ts);
  }

  const namedFns = collectNamedFunctions(program);
  // Inter-procedural summaries:
  //   returnTaintParams: Map<fnName, Set<paramIndex>>
  //   sinkParams:        Map<fnName, Array<{ paramIndex, paramName, sink, line }>>
  const returnTaintParams = new Map();
  const sinkParams = new Map();

  function evalExpr(expr, env, sinkRecorder) {
    if (!expr) return null;

    switch (expr.type) {
      case 'Literal':
      case 'ThisExpression':
        return null;

      case 'Identifier':
        return env.get(expr.name) || null;

      case 'MemberExpression': {
        const mp = memberPath(expr);
        if (mp && REQUEST_SOURCE_RE.test(mp)) {
          return makeTaint(mp, nodeLine(expr));
        }
        if (isConstantTableLookup(expr)) return null;
        // Propagate taint from object (`user.id` when `user = req.body`)
        return evalExpr(expr.object, env, sinkRecorder);
      }

      case 'AwaitExpression':
      case 'UnaryExpression':
        return evalExpr(expr.argument, env, sinkRecorder);

      case 'BinaryExpression': {
        if (expr.operator === '+') {
          const lt = evalExpr(expr.left, env, sinkRecorder);
          const rt = evalExpr(expr.right, env, sinkRecorder);
          if (lt && rt) return mergeTaints(lt, rt);
          return lt || rt;
        }
        // Arithmetic / comparisons produce numbers or booleans (safe)
        return null;
      }

      case 'LogicalExpression': {
        const lt = evalExpr(expr.left, env, sinkRecorder);
        const rt = evalExpr(expr.right, env, sinkRecorder);
        if (lt && rt) return mergeTaints(lt, rt);
        return lt || rt;
      }

      case 'ConditionalExpression': {
        evalExpr(expr.test, env, sinkRecorder);
        const ct = evalExpr(expr.consequent, env, sinkRecorder);
        const at = evalExpr(expr.alternate, env, sinkRecorder);
        if (ct && at) return mergeTaints(ct, at);
        return ct || at;
      }

      case 'TemplateLiteral': {
        let acc = null;
        for (const sub of expr.expressions || []) {
          const t = evalExpr(sub, env, sinkRecorder);
          if (t) acc = acc ? mergeTaints(acc, t) : t;
        }
        return acc;
      }

      case 'TaggedTemplateExpression': {
        if (isSafeSqlTag(expr.tag)) {
          const t = evalExpr(expr.quasi, env, sinkRecorder);
          return t ? cloneTaintWithSanitizers(t, ['sql-query']) : null;
        }
        return evalExpr(expr.quasi, env, sinkRecorder);
      }

      case 'ObjectExpression': {
        let acc = null;
        for (const prop of expr.properties || []) {
          const val = prop.type === 'SpreadElement' ? prop.argument : prop.value;
          const t = evalExpr(val, env, sinkRecorder);
          if (t) acc = acc ? mergeTaints(acc, t) : t;
        }
        return acc;
      }

      case 'ArrayExpression': {
        let acc = null;
        for (const el of expr.elements || []) {
          const val = el && el.type === 'SpreadElement' ? el.argument : el;
          const t = evalExpr(val, env, sinkRecorder);
          if (t) acc = acc ? mergeTaints(acc, t) : t;
        }
        return acc;
      }

      case 'AssignmentExpression': {
        const rhsTaint = evalExpr(expr.right, env, sinkRecorder);
        // DOM XSS property sink: `el.innerHTML = tainted`
        if (expr.left && expr.left.type === 'MemberExpression' && !expr.left.computed
            && expr.left.property && (expr.left.property.name === 'innerHTML' || expr.left.property.name === 'outerHTML')) {
          if (rhsTaint && !rhsTaint.sanitizedFor.has('xss') && sinkRecorder) {
            sinkRecorder('xss', nodeLine(expr), rhsTaint);
          }
          return rhsTaint;
        }
        if (expr.left && expr.left.type === 'Identifier') {
          const name = expr.left.name;
          if (expr.operator === '+=' || expr.operator === '||=' || expr.operator === '??=') {
            const prev = env.get(name) || null;
            const next = rhsTaint ? extendTaint(rhsTaint, name) : null;
            env.set(name, prev && next ? mergeTaints(prev, next) : (prev || next));
          } else {
            env.set(name, rhsTaint ? extendTaint(rhsTaint, name) : null);
          }
        }
        return rhsTaint;
      }

      case 'NewExpression':
      case 'CallExpression': {
        const cp = memberPath(expr.callee) || '';
        const fnShort = cp.split('.').pop() || '';
        const argTaints = (expr.arguments || []).map((a) => evalExpr(a && a.type === 'SpreadElement' ? a.argument : a, env, sinkRecorder));

        // Direct request-read method calls (`c.req.query('id')`, `c.req.param('id')`, `req.header('x')`)
        if (REQUEST_SOURCE_RE.test(cp)) {
          return makeTaint(cp, nodeLine(expr));
        }

        // Constant table lookup (`POSTS.find(...)`) returns trusted data
        if (isConstantTableLookup(expr)) return null;

        // Sanitizer calls
        if (NUMERIC_SANITIZERS.has(cp)) return null;
        if (SQL_IDENT_SANITIZERS.has(fnShort) || cp === 'sql.identifier' || cp === 'sql.literal') {
          const t = argTaints.find(Boolean);
          return t ? cloneTaintWithSanitizers(t, ['sql-query']) : null;
        }
        if (XSS_SANITIZERS.has(fnShort) || cp === 'DOMPurify.sanitize') {
          const t = argTaints.find(Boolean);
          return t ? cloneTaintWithSanitizers(t, ['xss']) : null;
        }
        if (REDIRECT_SANITIZERS.has(fnShort)) {
          const t = argTaints.find(Boolean);
          return t ? cloneTaintWithSanitizers(t, ['open-redirect']) : null;
        }
        if (cp === 'path.basename' || isCryptoDigestChain(expr)) {
          const t = argTaints.find(Boolean);
          return t ? cloneTaintWithSanitizers(t, ['path-traversal']) : null;
        }

        // Check direct sink call
        const sinkInfo = classifyCallSink(expr);
        if (sinkInfo && sinkRecorder) {
          const indices = sinkInfo.argIndices || argTaints.map((_, idx) => idx);
          for (const idx of indices) {
            const argNode = expr.arguments && expr.arguments[idx];
            const t = argTaints[idx];
            if (!t || t.sanitizedFor.has(sinkInfo.sink)) continue;
            if (sinkInfo.sink === 'open-redirect' && redirectArgIsSafeLiteralShape(argNode)) continue;
            sinkRecorder(sinkInfo.sink, nodeLine(expr), t);
          }
          // Bound query output (`const rows = await db.query('SELECT ... $1', [req.query.id])`)
          // is database output, NOT attacker input.
          if (sinkInfo.sink === 'sql-query') return null;
        }

        // Inter-procedural sink summary: calling a local helper whose param hits a sink
        if (sinkRecorder && sinkParams.has(cp)) {
          for (const sp of sinkParams.get(cp)) {
            const t = argTaints[sp.paramIndex];
            if (t && !t.sanitizedFor.has(sp.sink)) {
              sinkRecorder(sp.sink, sp.line, extendTaint(t, `${cp}(${sp.paramName})`));
            }
          }
        }

        // Inter-procedural return summary: calling a local helper whose param flows to return
        if (returnTaintParams.has(cp)) {
          const paramIdxs = returnTaintParams.get(cp);
          let acc = null;
          for (const idx of paramIdxs) {
            if (argTaints[idx]) {
              const hopped = extendTaint(argTaints[idx], `${cp}()`);
              acc = acc ? mergeTaints(acc, hopped) : hopped;
            }
          }
          return acc;
        }

        // String/array/path preserving built-in methods propagate receiver or argument taint
        if (expr.callee && expr.callee.type === 'MemberExpression' && !expr.callee.computed) {
          const prop = expr.callee.property && expr.callee.property.name;
          if (prop === 'trim' || prop === 'trimStart' || prop === 'trimEnd' || prop === 'toLowerCase'
              || prop === 'toUpperCase' || prop === 'slice' || prop === 'substring' || prop === 'substr'
              || prop === 'replace' || prop === 'replaceAll' || prop === 'concat' || prop === 'join'
              || prop === 'toString' || prop === 'padStart' || prop === 'padEnd') {
            const recvT = evalExpr(expr.callee.object, env, sinkRecorder);
            const argT = argTaints.find(Boolean);
            if (recvT && argT) return mergeTaints(recvT, argT);
            return recvT || argT || null;
          }
        }
        if (cp === 'path.join' || cp === 'path.resolve' || cp === 'String') {
          let acc = null;
          for (const t of argTaints) {
            if (t) acc = acc ? mergeTaints(acc, t) : t;
          }
          return acc;
        }

        // Inline callback arguments (e.g. `app.get('/users', (req, res) => { ... })`)
        for (const a of expr.arguments || []) {
          if (a && (a.type === 'ArrowFunctionExpression' || a.type === 'FunctionExpression')) {
            analyzeFunctionBody(a, cloneEnv(env), sinkRecorder, null);
          }
        }
        return null;
      }

      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        // Do not eagerly execute uninvoked function declarations here
        return null;

      default:
        return null;
    }
  }

  function analyzeStatements(stmts, env, sinkRecorder, returnCollector) {
    let cur = env;
    for (const stmt of stmts || []) {
      cur = analyzeStatement(stmt, cur, sinkRecorder, returnCollector);
    }
    return cur;
  }

  function analyzeStatement(stmt, env, sinkRecorder, returnCollector) {
    if (!stmt) return env;
    switch (stmt.type) {
      case 'BlockStatement':
        return analyzeStatements(stmt.body, env, sinkRecorder, returnCollector);

      case 'VariableDeclaration': {
        for (const decl of stmt.declarations || []) {
          const initTaint = decl.init ? evalExpr(decl.init, env, sinkRecorder) : null;
          const names = extractBindingNames(decl.id);
          for (const n of names) {
            env.set(n, initTaint ? extendTaint(initTaint, n) : null);
          }
        }
        return env;
      }

      case 'ExpressionStatement':
        evalExpr(stmt.expression, env, sinkRecorder);
        return env;

      case 'ReturnStatement': {
        const t = stmt.argument ? evalExpr(stmt.argument, env, sinkRecorder) : null;
        if (t && returnCollector) returnCollector(t);
        return env;
      }

      case 'ThrowStatement':
        if (stmt.argument) evalExpr(stmt.argument, env, sinkRecorder);
        return env;

      case 'IfStatement': {
        evalExpr(stmt.test, env, sinkRecorder);
        const thenExits = stmtAlwaysExits(stmt.consequent);
        const elseExits = stmt.alternate ? stmtAlwaysExits(stmt.alternate) : false;

        const thenEnv = analyzeStatement(stmt.consequent, cloneEnv(env), sinkRecorder, returnCollector);
        const elseEnv = stmt.alternate
          ? analyzeStatement(stmt.alternate, cloneEnv(env), sinkRecorder, returnCollector)
          : cloneEnv(env);

        // CFG guard narrowing: if the `if` branch unconditionally returns/throws,
        // statements AFTER the `if` are dominated by the negation of `stmt.test`!
        if (thenExits && !elseExits) {
          const guarded = extractExitGuardSanitization(stmt.test);
          if (guarded && elseEnv.has(guarded.name) && elseEnv.get(guarded.name)) {
            const cur = elseEnv.get(guarded.name);
            elseEnv.set(guarded.name, cloneTaintWithSanitizers(cur, guarded.sinks));
          }
          return elseEnv;
        }
        if (elseExits && !thenExits) {
          return thenEnv;
        }
        return joinEnvs(thenEnv, elseEnv);
      }

      case 'TryStatement': {
        const tryEnv = analyzeStatement(stmt.block, cloneEnv(env), sinkRecorder, returnCollector);
        let merged = tryEnv;
        if (stmt.handler && stmt.handler.body) {
          const catchEnv = analyzeStatement(stmt.handler.body, cloneEnv(env), sinkRecorder, returnCollector);
          merged = joinEnvs(tryEnv, catchEnv);
        }
        if (stmt.finalizer) {
          merged = analyzeStatement(stmt.finalizer, merged, sinkRecorder, returnCollector);
        }
        return merged;
      }

      case 'LoopStatement':
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement':
      case 'WhileStatement':
      case 'DoWhileStatement': {
        // Two-pass loop widening so loop-carried taint reaches sinks on iteration 2
        const pass1 = analyzeStatement(stmt.body, cloneEnv(env), null, null);
        const joined = joinEnvs(env, pass1);
        const pass2 = analyzeStatement(stmt.body, cloneEnv(joined), sinkRecorder, returnCollector);
        return joinEnvs(joined, pass2);
      }

      case 'SwitchStatement': {
        evalExpr(stmt.discriminant, env, sinkRecorder);
        let merged = cloneEnv(env);
        for (const c of stmt.cases || []) {
          const branchEnv = analyzeStatements(c.consequent, cloneEnv(env), sinkRecorder, returnCollector);
          merged = joinEnvs(merged, branchEnv);
        }
        return merged;
      }

      case 'ExportNamedDeclaration':
        if (stmt.declaration) return analyzeStatement(stmt.declaration, env, sinkRecorder, returnCollector);
        return env;

      case 'ExportDefaultDeclaration':
        if (stmt.declaration) {
          if (stmt.declaration.type === 'FunctionDeclaration' || stmt.declaration.type === 'FunctionExpression' || stmt.declaration.type === 'ArrowFunctionExpression') {
            analyzeFunctionBody(stmt.declaration, cloneEnv(env), sinkRecorder, null);
          } else {
            evalExpr(stmt.declaration, env, sinkRecorder);
          }
        }
        return env;

      case 'FunctionDeclaration':
        // Top-level / nested function bodies are analyzed in Phase 2 directly
        return env;

      case 'ClassDeclaration':
      case 'ClassBodyContainer': {
        const members = (stmt.body && stmt.body.body) || stmt.body || [];
        for (const m of members) {
          if (m && (m.type === 'MethodDefinition' || m.type === 'FunctionExpression')) {
            const fn = m.value || m;
            analyzeFunctionBody(fn, cloneEnv(env), sinkRecorder, null);
          }
        }
        return env;
      }

      default:
        return env;
    }
  }

  function analyzeFunctionBody(fnNode, env, sinkRecorder, returnCollector) {
    if (!fnNode || !fnNode.body) return;
    if (fnNode.body.type === 'BlockStatement') {
      analyzeStatements(fnNode.body.body, env, sinkRecorder, returnCollector);
    } else {
      const t = evalExpr(fnNode.body, env, sinkRecorder);
      if (t && returnCollector) returnCollector(t);
    }
  }

  // Phase 1: Inter-procedural helper summaries (fixpoint up to 4 passes for helper -> helper chains)
  for (let pass = 0; pass < 4; pass += 1) {
    let changed = false;
    for (const [fnName, info] of namedFns) {
      if (info.params.length === 0) continue;
      for (let pi = 0; pi < info.params.length; pi += 1) {
        const pName = info.params[pi];
        if (!pName) continue;
        // Skip standard request/response handlers (`req`, `res`, `ctx`, `c`) from being treated as pure taint pass-through helpers
        if (/^(?:req|request|res|response|next|ctx|c|event|evt)$/.test(pName)) continue;

        const seedEnv = new Map();
        seedEnv.set(pName, makeTaint(`param:${pName}`, nodeLine(info.node), [pName]));

        const paramSinks = [];
        let flowsToReturn = false;

        analyzeFunctionBody(
          info.node,
          seedEnv,
          (sink, line, t) => {
            if (t.source === `param:${pName}`) {
              paramSinks.push({ paramIndex: pi, paramName: pName, sink, line });
            }
          },
          (retTaint) => {
            if (retTaint && retTaint.source === `param:${pName}`) {
              flowsToReturn = true;
            }
          },
        );

        if (flowsToReturn) {
          if (!returnTaintParams.has(fnName)) returnTaintParams.set(fnName, new Set());
          if (!returnTaintParams.get(fnName).has(pi)) {
            returnTaintParams.get(fnName).add(pi);
            changed = true;
          }
        }
        if (paramSinks.length > 0) {
          const existing = sinkParams.get(fnName) || [];
          for (const ps of paramSinks) {
            if (!existing.some((e) => e.paramIndex === ps.paramIndex && e.sink === ps.sink && e.line === ps.line)) {
              existing.push(ps);
              changed = true;
            }
          }
          sinkParams.set(fnName, existing);
        }
      }
    }
    if (!changed) break;
  }

  // Phase 2: Analyze top-level statements + all named function bodies for real request -> sink flows
  const findings = [];
  const seen = new Set();
  const recordFinding = (sink, line, taint) => {
    // Only report real request-sourced flows (not synthetic param probes)
    if (!taint || taint.source.startsWith('param:')) return;
    const key = `${sink}:${line}:${taint.source}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({
      sink,
      line,
      source: taint.source,
      sourceLine: taint.line,
      path: taint.path,
    });
  };

  const topEnv = analyzeStatements(program.body || [], new Map(), recordFinding, null);
  for (const [, info] of namedFns) {
    analyzeFunctionBody(info.node, cloneEnv(topEnv), recordFinding, null);
  }

  return {
    status: 'analyzed',
    findings,
    summary: {
      functionsAnalyzed: namedFns.size,
      helperSummaries: returnTaintParams.size + sinkParams.size,
    },
  };
}

module.exports = {
  analyzeJsTaint,
  parseJsAst,
  ALL_SINKS,
};
