'use strict';

/**
 * AST-based Intra- & Inter-Procedural CFG Dataflow Taint Engine (JS/TS).
 *
 * Replaces fragile single-line regex heuristics with real AST traversal over
 * lexical scopes and statement-level control flow, supporting multi-line
 * assignments, nested destructuring, early-exit sanitizer guard narrowing,
 * and fixpoint inter-procedural helper return & sink summaries.
 *
 * Zero-dependency at require-time: `acorn` and `typescript` are loaded lazily
 * so CLI commands that run before `npm install` never crash.
 */

const path = require('path');
const { tsToEstree } = require('./ts-estree-adapter');
const {
  ALL_SINKS,
  REQUEST_SOURCE_RE,
  NUMERIC_SANITIZERS,
  SQL_IDENT_SANITIZERS,
  XSS_SANITIZERS,
  REDIRECT_SANITIZERS,
  makeTaint,
  cloneTaintWithSanitizers,
  extendTaint,
  mergeTaints,
  cloneEnv,
  joinEnvs,
  nodeLine,
  memberPath,
  isSafeSqlTag,
  isCryptoDigestChain,
  isConstantTableLookup,
  extractBindingNames,
  stmtAlwaysExits,
  extractExitGuardSanitization,
  classifyCallSink,
  redirectArgIsSafeLiteralShape,
} = require('./cfg-taint-domain');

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
  try {
    _tsCached = require('typescript');
  } catch {
    _tsCached = null;
  }
  return _tsCached;
}

function parseJsAst(code, filePath, parseIndex, tsOverride = null) {
  if (parseIndex && typeof parseIndex.parse === 'function') {
    const entry = parseIndex.parse(filePath, code);
    if (!entry.ok) return { status: entry.reason || 'parse_error', ast: null, dialect: null, error: entry.error };
    return { status: 'ok', ast: entry.ast, dialect: entry.dialect };
  }

  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (JS_EXTS.has(ext) || !ext) {
    const acorn = loadAcorn();
    if (!acorn) return { status: 'parser_unavailable', ast: null, dialect: null };
    const opts = {
      ecmaVersion: 'latest', locations: true, ranges: true,
      allowHashBang: true, allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true, allowImportExportEverywhere: true,
    };
    try {
      const ast = ext === '.cjs'
        ? acorn.parse(code, { ...opts, sourceType: 'script' })
        : acorn.parse(code, { ...opts, sourceType: 'module' });
      return { status: 'ok', ast, dialect: 'estree' };
    } catch {
      try {
        return { status: 'ok', ast: acorn.parse(code, { ...opts, sourceType: 'script' }), dialect: 'estree' };
      } catch (err) {
        return { status: 'parse_error', ast: null, dialect: null, error: err.message };
      }
    }
  }

  if (TS_EXTS.has(ext)) {
    const ts = tsOverride || loadTypeScript();
    if (!ts) return { status: 'parser_unavailable', ast: null, dialect: null };
    const kind = ext === '.tsx' ? ts.ScriptKind.TSX : ext === '.jsx' ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, true, kind);
    if (sf.parseDiagnostics && sf.parseDiagnostics.length > 0) {
      return { status: 'parse_error', ast: null, dialect: null, error: String(sf.parseDiagnostics[0].messageText || 'syntax error') };
    }
    return { status: 'ok', ast: sf, dialect: 'typescript' };
  }

  return { status: 'unsupported_language', ast: null, dialect: null };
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

function collectNamedFunctions(program) {
  const fns = new Map();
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
      if (Array.isArray(val)) for (const item of val) visit(item);
      else if (val && typeof val === 'object' && val.type) visit(val);
    }
  }
  visit(program);
  return fns;
}

const PROPAGATING_METHODS = new Set([
  'trim', 'trimStart', 'trimEnd', 'toLowerCase', 'toUpperCase', 'slice',
  'substring', 'substr', 'replace', 'replaceAll', 'concat', 'join',
  'toString', 'padStart', 'padEnd',
]);

function evalCallOrNew(expr, env, ctx, sinkRecorder) {
  const cp = memberPath(expr.callee) || '';
  const fnShort = cp.split('.').pop() || '';
  const argTaints = (expr.arguments || []).map((a) => evalExpr(a && a.type === 'SpreadElement' ? a.argument : a, env, ctx, sinkRecorder));

  if (REQUEST_SOURCE_RE.test(cp)) return makeTaint(cp, nodeLine(expr));
  if (isConstantTableLookup(expr)) return null;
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
    if (sinkInfo.sink === 'sql-query') return null;
  }

  if (sinkRecorder && ctx.sinkParams.has(cp)) {
    for (const sp of ctx.sinkParams.get(cp)) {
      const t = argTaints[sp.paramIndex];
      if (t && !t.sanitizedFor.has(sp.sink)) {
        sinkRecorder(sp.sink, sp.line, extendTaint(t, `${cp}(${sp.paramName})`));
      }
    }
  }

  if (ctx.returnTaintParams.has(cp)) {
    let acc = null;
    for (const idx of ctx.returnTaintParams.get(cp)) {
      if (argTaints[idx]) {
        const hopped = extendTaint(argTaints[idx], `${cp}()`);
        acc = acc ? mergeTaints(acc, hopped) : hopped;
      }
    }
    return acc;
  }

  if (expr.callee && expr.callee.type === 'MemberExpression' && !expr.callee.computed) {
    const prop = expr.callee.property && expr.callee.property.name;
    if (PROPAGATING_METHODS.has(prop)) {
      const recvT = evalExpr(expr.callee.object, env, ctx, sinkRecorder);
      const argT = argTaints.find(Boolean);
      return recvT && argT ? mergeTaints(recvT, argT) : (recvT || argT || null);
    }
  }
  if (cp === 'path.join' || cp === 'path.resolve' || cp === 'String') {
    let acc = null;
    for (const t of argTaints) if (t) acc = acc ? mergeTaints(acc, t) : t;
    return acc;
  }

  for (const a of expr.arguments || []) {
    if (a && (a.type === 'ArrowFunctionExpression' || a.type === 'FunctionExpression')) {
      analyzeFunctionBody(a, cloneEnv(env), ctx, sinkRecorder, null);
    }
  }
  return null;
}

function isQuoteDoublingCall(expr) {
  if (!expr || expr.type !== 'CallExpression' || !expr.callee || expr.callee.type !== 'MemberExpression') return false;
  const prop = expr.callee.property && expr.callee.property.name;
  if (prop !== 'replace' && prop !== 'replaceAll') return false;
  const args = expr.arguments || [];
  if (args.length < 2) return false;
  const a0 = args[0];
  const a1 = args[1];
  const targetsQuote = (a0 && a0.type === 'Literal' && a0.value === '"')
    || (a0 && a0.type === 'Literal' && a0.regex && (a0.regex.pattern === '"' || a0.regex.pattern === '/"/g'));
  const doublesQuote = a1 && a1.type === 'Literal' && a1.value === '""';
  return Boolean(targetsQuote && doublesQuote);
}

function evalExpr(expr, env, ctx, sinkRecorder) {
  if (!expr) return null;
  switch (expr.type) {
    case 'Literal':
    case 'ThisExpression':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      return null;
    case 'Identifier':
      return env.get(expr.name) || null;
    case 'MemberExpression': {
      const mp = memberPath(expr);
      if (mp && REQUEST_SOURCE_RE.test(mp)) return makeTaint(mp, nodeLine(expr));
      if (isConstantTableLookup(expr)) return null;
      return evalExpr(expr.object, env, ctx, sinkRecorder);
    }
    case 'AwaitExpression':
    case 'UnaryExpression':
      return evalExpr(expr.argument, env, ctx, sinkRecorder);
    case 'BinaryExpression': {
      if (expr.operator !== '+') return null;
      const lt = evalExpr(expr.left, env, ctx, sinkRecorder);
      const rt = evalExpr(expr.right, env, ctx, sinkRecorder);
      return lt && rt ? mergeTaints(lt, rt) : (lt || rt);
    }
    case 'LogicalExpression': {
      const lt = evalExpr(expr.left, env, ctx, sinkRecorder);
      const rt = evalExpr(expr.right, env, ctx, sinkRecorder);
      return lt && rt ? mergeTaints(lt, rt) : (lt || rt);
    }
    case 'ConditionalExpression': {
      evalExpr(expr.test, env, ctx, sinkRecorder);
      const ct = evalExpr(expr.consequent, env, ctx, sinkRecorder);
      const at = evalExpr(expr.alternate, env, ctx, sinkRecorder);
      return ct && at ? mergeTaints(ct, at) : (ct || at);
    }
    case 'TemplateLiteral': {
      let acc = null;
      const exprs = expr.expressions || [];
      const quasis = expr.quasis || [];
      for (let i = 0; i < exprs.length; i += 1) {
        const sub = exprs[i];
        let t = evalExpr(sub, env, ctx, sinkRecorder);
        if (t && isQuoteDoublingCall(sub)) {
          const prevRaw = (quasis[i] && quasis[i].value && (quasis[i].value.cooked ?? quasis[i].value.raw)) || '';
          const nextRaw = (quasis[i + 1] && quasis[i + 1].value && (quasis[i + 1].value.cooked ?? quasis[i + 1].value.raw)) || '';
          if (prevRaw.endsWith('"') && nextRaw.startsWith('"')) {
            t = cloneTaintWithSanitizers(t, ['sql-query']);
          }
        }
        if (t) acc = acc ? mergeTaints(acc, t) : t;
      }
      return acc;
    }
    case 'TaggedTemplateExpression': {
      const t = evalExpr(expr.quasi, env, ctx, sinkRecorder);
      return isSafeSqlTag(expr.tag) && t ? cloneTaintWithSanitizers(t, ['sql-query']) : t;
    }
    case 'ObjectExpression': {
      let acc = null;
      for (const prop of expr.properties || []) {
        const t = evalExpr(prop.type === 'SpreadElement' ? prop.argument : prop.value, env, ctx, sinkRecorder);
        if (t) acc = acc ? mergeTaints(acc, t) : t;
      }
      return acc;
    }
    case 'ArrayExpression': {
      let acc = null;
      for (const el of expr.elements || []) {
        const t = evalExpr(el && el.type === 'SpreadElement' ? el.argument : el, env, ctx, sinkRecorder);
        if (t) acc = acc ? mergeTaints(acc, t) : t;
      }
      return acc;
    }
    case 'AssignmentExpression': {
      const rhsTaint = evalExpr(expr.right, env, ctx, sinkRecorder);
      if (expr.left && expr.left.type === 'MemberExpression' && !expr.left.computed
          && expr.left.property && (expr.left.property.name === 'innerHTML' || expr.left.property.name === 'outerHTML')) {
        if (rhsTaint && !rhsTaint.sanitizedFor.has('xss') && sinkRecorder) sinkRecorder('xss', nodeLine(expr), rhsTaint);
        return rhsTaint;
      }
      if (expr.left && expr.left.type === 'Identifier') {
        const name = expr.left.name;
        const next = rhsTaint ? extendTaint(rhsTaint, name) : null;
        if (expr.operator === '+=' || expr.operator === '||=' || expr.operator === '??=') {
          const prev = env.get(name) || null;
          env.set(name, prev && next ? mergeTaints(prev, next) : (prev || next));
        } else {
          env.set(name, next);
        }
      }
      return rhsTaint;
    }
    case 'NewExpression':
    case 'CallExpression':
      return evalCallOrNew(expr, env, ctx, sinkRecorder);
    default:
      return null;
  }
}

function analyzeStatements(stmts, env, ctx, sinkRecorder, returnCollector) {
  let cur = env;
  for (const stmt of stmts || []) cur = analyzeStatement(stmt, cur, ctx, sinkRecorder, returnCollector);
  return cur;
}

function analyzeStatement(stmt, env, ctx, sinkRecorder, returnCollector) {
  if (!stmt) return env;
  switch (stmt.type) {
    case 'BlockStatement':
      return analyzeStatements(stmt.body, env, ctx, sinkRecorder, returnCollector);
    case 'VariableDeclaration': {
      for (const decl of stmt.declarations || []) {
        const initTaint = decl.init ? evalExpr(decl.init, env, ctx, sinkRecorder) : null;
        for (const n of extractBindingNames(decl.id)) env.set(n, initTaint ? extendTaint(initTaint, n) : null);
      }
      return env;
    }
    case 'ExpressionStatement':
      evalExpr(stmt.expression, env, ctx, sinkRecorder);
      return env;
    case 'ReturnStatement': {
      const t = stmt.argument ? evalExpr(stmt.argument, env, ctx, sinkRecorder) : null;
      if (t && returnCollector) returnCollector(t);
      return env;
    }
    case 'ThrowStatement':
      if (stmt.argument) evalExpr(stmt.argument, env, ctx, sinkRecorder);
      return env;
    case 'IfStatement': {
      evalExpr(stmt.test, env, ctx, sinkRecorder);
      const thenExits = stmtAlwaysExits(stmt.consequent);
      const elseExits = stmt.alternate ? stmtAlwaysExits(stmt.alternate) : false;
      const thenEnv = analyzeStatement(stmt.consequent, cloneEnv(env), ctx, sinkRecorder, returnCollector);
      const elseEnv = stmt.alternate ? analyzeStatement(stmt.alternate, cloneEnv(env), ctx, sinkRecorder, returnCollector) : cloneEnv(env);
      if (thenExits && !elseExits) {
        const guarded = extractExitGuardSanitization(stmt.test);
        if (guarded && elseEnv.get(guarded.name)) {
          elseEnv.set(guarded.name, cloneTaintWithSanitizers(elseEnv.get(guarded.name), guarded.sinks));
        }
        return elseEnv;
      }
      if (elseExits && !thenExits) return thenEnv;
      return joinEnvs(thenEnv, elseEnv);
    }
    case 'TryStatement': {
      let merged = analyzeStatement(stmt.block, cloneEnv(env), ctx, sinkRecorder, returnCollector);
      if (stmt.handler && stmt.handler.body) {
        merged = joinEnvs(merged, analyzeStatement(stmt.handler.body, cloneEnv(env), ctx, sinkRecorder, returnCollector));
      }
      if (stmt.finalizer) merged = analyzeStatement(stmt.finalizer, merged, ctx, sinkRecorder, returnCollector);
      return merged;
    }
    case 'LoopStatement':
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement':
    case 'WhileStatement':
    case 'DoWhileStatement': {
      const pass1 = analyzeStatement(stmt.body, cloneEnv(env), ctx, null, null);
      const joined = joinEnvs(env, pass1);
      return joinEnvs(joined, analyzeStatement(stmt.body, cloneEnv(joined), ctx, sinkRecorder, returnCollector));
    }
    case 'SwitchStatement': {
      evalExpr(stmt.discriminant, env, ctx, sinkRecorder);
      let merged = cloneEnv(env);
      for (const c of stmt.cases || []) {
        merged = joinEnvs(merged, analyzeStatements(c.consequent, cloneEnv(env), ctx, sinkRecorder, returnCollector));
      }
      return merged;
    }
    case 'ExportNamedDeclaration':
      return stmt.declaration ? analyzeStatement(stmt.declaration, env, ctx, sinkRecorder, returnCollector) : env;
    case 'ExportDefaultDeclaration':
      if (stmt.declaration) {
        if (stmt.declaration.type === 'FunctionDeclaration' || stmt.declaration.type === 'FunctionExpression' || stmt.declaration.type === 'ArrowFunctionExpression') {
          analyzeFunctionBody(stmt.declaration, cloneEnv(env), ctx, sinkRecorder, null);
        } else {
          evalExpr(stmt.declaration, env, ctx, sinkRecorder);
        }
      }
      return env;
    case 'ClassDeclaration':
    case 'ClassBodyContainer': {
      const members = (stmt.body && stmt.body.body) || stmt.body || [];
      for (const m of members) {
        if (m && (m.type === 'MethodDefinition' || m.type === 'FunctionExpression')) {
          analyzeFunctionBody(m.value || m, cloneEnv(env), ctx, sinkRecorder, null);
        }
      }
      return env;
    }
    default:
      return env;
  }
}

function analyzeFunctionBody(fnNode, env, ctx, sinkRecorder, returnCollector) {
  if (!fnNode || !fnNode.body) return;
  if (fnNode.body.type === 'BlockStatement') {
    analyzeStatements(fnNode.body.body, env, ctx, sinkRecorder, returnCollector);
  } else {
    const t = evalExpr(fnNode.body, env, ctx, sinkRecorder);
    if (t && returnCollector) returnCollector(t);
  }
}

function buildHelperSummaries(namedFns, ctx) {
  for (let pass = 0; pass < 4; pass += 1) {
    let changed = false;
    for (const [fnName, info] of namedFns) {
      for (let pi = 0; pi < info.params.length; pi += 1) {
        const pName = info.params[pi];
        if (!pName || /^(?:req|request|res|response|next|ctx|c|event|evt)$/.test(pName)) continue;
        const seedEnv = new Map([[pName, makeTaint(`param:${pName}`, nodeLine(info.node), [pName])]]);
        const paramSinks = [];
        let flowsToReturn = false;
        analyzeFunctionBody(
          info.node, seedEnv, ctx,
          (sink, line, t) => { if (t.source === `param:${pName}`) paramSinks.push({ paramIndex: pi, paramName: pName, sink, line }); },
          (retTaint) => { if (retTaint && retTaint.source === `param:${pName}`) flowsToReturn = true; },
        );
        if (flowsToReturn) {
          if (!ctx.returnTaintParams.has(fnName)) ctx.returnTaintParams.set(fnName, new Set());
          if (!ctx.returnTaintParams.get(fnName).has(pi)) { ctx.returnTaintParams.get(fnName).add(pi); changed = true; }
        }
        if (paramSinks.length > 0) {
          const existing = ctx.sinkParams.get(fnName) || [];
          for (const ps of paramSinks) {
            if (!existing.some((e) => e.paramIndex === ps.paramIndex && e.sink === ps.sink && e.line === ps.line)) {
              existing.push(ps); changed = true;
            }
          }
          ctx.sinkParams.set(fnName, existing);
        }
      }
    }
    if (!changed) break;
  }
}

function analyzeJsTaint(code, filePath, options = {}) {
  const ts = options.ts || loadTypeScript();
  const parsed = parseJsAst(code, filePath, options.parseIndex, ts);
  if (parsed.status !== 'ok') {
    return { status: parsed.status, findings: [], summary: { functionsAnalyzed: 0, helperSummaries: 0 }, error: parsed.error || null };
  }

  let program = parsed.ast;
  if (parsed.dialect === 'typescript') {
    if (!ts) return { status: 'parser_unavailable', findings: [], summary: { functionsAnalyzed: 0, helperSummaries: 0 } };
    program = tsToEstree(parsed.ast, parsed.ast, ts);
  }

  const namedFns = collectNamedFunctions(program);
  const ctx = { returnTaintParams: new Map(), sinkParams: new Map() };
  buildHelperSummaries(namedFns, ctx);

  const findings = [];
  const seen = new Set();
  const recordFinding = (sink, line, taint) => {
    if (!taint || taint.source.startsWith('param:')) return;
    const key = `${sink}:${line}:${taint.source}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ sink, line, source: taint.source, sourceLine: taint.line, path: taint.path });
  };

  const topEnv = analyzeStatements(program.body || [], new Map(), ctx, recordFinding, null);
  for (const [, info] of namedFns) {
    analyzeFunctionBody(info.node, cloneEnv(topEnv), ctx, recordFinding, null);
  }

  return {
    status: 'analyzed',
    findings,
    summary: { functionsAnalyzed: namedFns.size, helperSummaries: ctx.returnTaintParams.size + ctx.sinkParams.size },
  };
}

module.exports = { analyzeJsTaint, parseJsAst, ALL_SINKS };
