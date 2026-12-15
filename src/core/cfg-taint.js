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

const { tsToEstree } = require('./ts-estree-adapter');
const { TYPESCRIPT_MISSING_REASON } = require('./typescript-parser');
const {
  isLeadingSlashReplaceExpr, collectStructuralRedirectSanitizers, analyzeJsStructuralPatterns,
  isParameterizedSqlConfigExpr, forkEnv, mergeEnvs, updateBindingMeta, invalidateCallMeta, clearParamMeta, extractAllowlistExitGuard,
} = require('./cfg-taint-patterns');
const { analyzeJsExtraPatterns } = require('./cfg-taint-extra');
const { splitMinified } = require('./minified-source');
const { analyzeJsStructuralProvers } = require('./cfg-taint-structural');
const { urlSourceEntry, extractPositiveGuardSanitization, extractNegatedRedirectGuard, analyzeJsWebSinks, hasCfgWebSinkCandidate, applyCfgTaintResult, emitCfgNotChecked } = require('./cfg-taint-web-sinks');
const {
  ALL_SINKS, REQUEST_SOURCE_RE, NUMERIC_SANITIZERS, SQL_IDENT_SANITIZERS, XSS_SANITIZERS, REDIRECT_SANITIZERS,
  makeTaint, cloneTaintWithSanitizers, extendTaint, mergeTaints, nodeLine, memberPath,
  isSafeSqlTag, isCryptoDigestChain, isConstantTableLookup, extractBindingNames, stmtAlwaysExits,
  extractExitGuardSanitization, classifyCallSink, redirectArgIsSafeLiteralShape, isRefererHeaderCall,
  isRequestSourceCall, collectNamedFunctions, isQuoteDoublingCall, loadTypeScript, parseJsAst,
} = require('./cfg-taint-domain');

const MAX_AST_DEPTH = 128;

const PROPAGATING_METHODS = new Set([
  'trim', 'trimStart', 'trimEnd', 'toLowerCase', 'toUpperCase', 'slice',
  'substring', 'substr', 'replace', 'replaceAll', 'concat', 'join',
  'toString', 'padStart', 'padEnd',
]);

function evalCallOrNew(expr, env, ctx, sinkRecorder) {
  const cp = memberPath(expr.callee) || '';
  const fnShort = cp.split('.').pop() || '';
  const argTaints = (expr.arguments || []).map((a) => evalExpr(a && a.type === 'SpreadElement' ? a.argument : a, env, ctx, sinkRecorder));
  invalidateCallMeta(expr, cp, env);

  if (REQUEST_SOURCE_RE.test(cp) || isRequestSourceCall(expr)) {
    const t = makeTaint(cp, nodeLine(expr));
    if (isRefererHeaderCall(expr)) t.isReferer = true;
    return t;
  }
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
  if (REDIRECT_SANITIZERS.has(fnShort) || (ctx.structuralRedirectSanitizers && ctx.structuralRedirectSanitizers.has(fnShort))) {
    const t = argTaints.find(Boolean);
    return t ? cloneTaintWithSanitizers(t, ['open-redirect']) : null;
  }
  if (isLeadingSlashReplaceExpr(expr)) {
    const recvT = evalExpr(expr.callee.object, env, ctx, sinkRecorder);
    return recvT ? cloneTaintWithSanitizers(recvT, ['open-redirect']) : null;
  }
  if (cp === 'path.basename' || isCryptoDigestChain(expr)) {
    const t = argTaints.find(Boolean);
    return t ? cloneTaintWithSanitizers(t, ['path-traversal']) : null;
  }

  const sinkInfo = classifyCallSink(expr);
  if (sinkInfo && sinkRecorder) {
    const isHighLevelRedirect = /^(?:res|ctx|c)\.redirect$/.test(cp);
    const indices = sinkInfo.argIndices || argTaints.map((_, idx) => idx);
    for (const idx of indices) {
      const argNode = expr.arguments && expr.arguments[idx];
      const t = argTaints[idx];
      if (!t || t.sanitizedFor.has(sinkInfo.sink)) continue;
      if (sinkInfo.sink === 'sql-query' && isParameterizedSqlConfigExpr(argNode, env, (e, p) => evalExpr(e, p, ctx, null))) continue;
      if (sinkInfo.sink === 'open-redirect' && redirectArgIsSafeLiteralShape(argNode)) continue;
      if (sinkInfo.sink === 'open-redirect' && t.isReferer && isHighLevelRedirect) continue;
      if (sinkInfo.sink === 'open-redirect' && t.isReferer && t.encodedUrl) continue;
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
  if (cp === 'path.join' || cp === 'path.resolve' || cp === 'String' || cp === 'url.format' || cp === 'encodeUrl' || cp === 'encodeURI' || cp === 'decodeURI') {
    let acc = null;
    for (const t of argTaints) if (t) acc = acc ? mergeTaints(acc, t) : t;
    if (acc && (cp === 'encodeUrl' || cp === 'encodeURI') && acc.isReferer) {
      return { ...acc, sanitizedFor: new Set(acc.sanitizedFor), encodedUrl: true };
    }
    return acc;
  }

  for (const a of expr.arguments || []) {
    if (a && (a.type === 'ArrowFunctionExpression' || a.type === 'FunctionExpression')) {
      if (!ctx.analyzedFns || !ctx.analyzedFns.has(a)) {
        if (ctx.analyzedFns) ctx.analyzedFns.add(a);
        analyzeFunctionBody(a, forkEnv(env), ctx, sinkRecorder, null);
      }
    }
  }
  return null;
}

function evalExpr(expr, env, ctx, sinkRecorder) {
  if (!expr) return null;
  if (ctx.depth >= MAX_AST_DEPTH) { ctx.depthExceeded = true; return null; }
  ctx.depth += 1;
  try { return evalExprInner(expr, env, ctx, sinkRecorder); } finally { ctx.depth -= 1; }
}
function evalExprInner(expr, env, ctx, sinkRecorder) {
  switch (expr.type) {
    case 'Literal':
    case 'ThisExpression':
      return null;
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      if (sinkRecorder && ctx.analyzedFns && !ctx.analyzedFns.has(expr)) {
        ctx.analyzedFns.add(expr);
        analyzeFunctionBody(expr, forkEnv(env), ctx, sinkRecorder, null);
      }
      return null;
    case 'Identifier':
      return env.get(expr.name) || null;
    case 'MemberExpression': {
      const mp = memberPath(expr);
      if (mp && REQUEST_SOURCE_RE.test(mp)) return makeTaint(mp, nodeLine(expr));
      if (isConstantTableLookup(expr)) return null;
      return evalExpr(expr.object, env, ctx, sinkRecorder);
    }
    case 'ChainExpression':
      return evalExpr(expr.expression, env, ctx, sinkRecorder);
    case 'AwaitExpression':
    case 'YieldExpression':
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
      if (expr.left?.type === 'MemberExpression' && expr.left.object?.type === 'Identifier') { env.sqlConfigVars?.delete(expr.left.object.name); env.staticArrayVars?.delete(expr.left.object.name); }
      if (expr.left && expr.left.type === 'MemberExpression' && !expr.left.computed && expr.left.property) {
        const propName = expr.left.property.name;
        if (propName === 'innerHTML' || propName === 'outerHTML') {
          if (rhsTaint && !rhsTaint.sanitizedFor.has('xss') && sinkRecorder) sinkRecorder('xss', nodeLine(expr), rhsTaint);
          return rhsTaint;
        }
        if (expr.operator === '=' && expr.left.object && expr.left.object.type === 'Identifier'
            && (propName === 'pathname' || propName === 'path' || propName === 'href')) {
          const existing = env.get(expr.left.object.name);
          if (existing && (!rhsTaint || rhsTaint.sanitizedFor.has('open-redirect'))) {
            env.set(expr.left.object.name, cloneTaintWithSanitizers(existing, ['open-redirect']));
          }
        }
      }
      if (expr.left && expr.left.type === 'Identifier') {
        const name = expr.left.name;
        updateBindingMeta(env, name, expr.operator === '=' ? expr.right : null, (e, p) => evalExpr(e, p, ctx, null));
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
  if (ctx.depth >= MAX_AST_DEPTH) { ctx.depthExceeded = true; return env; }
  ctx.depth += 1;
  try { return analyzeStatementInner(stmt, env, ctx, sinkRecorder, returnCollector); } finally { ctx.depth -= 1; }
}
function analyzeStatementInner(stmt, env, ctx, sinkRecorder, returnCollector) {
  switch (stmt.type) {
    case 'BlockStatement':
      return analyzeStatements(stmt.body, env, ctx, sinkRecorder, returnCollector);
    case 'VariableDeclaration': {
      for (const decl of stmt.declarations || []) {
        const initTaint = decl.init ? evalExpr(decl.init, env, ctx, sinkRecorder) : null;
        const names = extractBindingNames(decl.id);
        updateBindingMeta(env, decl.id?.type === 'Identifier' ? decl.id.name : null, decl.init, (e, p) => evalExpr(e, p, ctx, null), names);
        for (const n of names) {
          env.set(n, initTaint ? extendTaint(initTaint, n) : null);
          const ue = urlSourceEntry(decl.init);
          if (ue) (env.urlSourceOf || (env.urlSourceOf = new Map())).set(n, ue);
          else env.urlSourceOf?.delete(n);
        }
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
      const thenInit = forkEnv(env);
      const posGuard = extractPositiveGuardSanitization(stmt.test, env.urlSourceOf, env);
      if (posGuard) for (const nm of (posGuard.names || [posGuard.name])) if (thenInit.get(nm)) thenInit.set(nm, cloneTaintWithSanitizers(thenInit.get(nm), posGuard.sinks));
      const thenEnv = analyzeStatement(stmt.consequent, thenInit, ctx, sinkRecorder, returnCollector);
      const elseEnv = stmt.alternate ? analyzeStatement(stmt.alternate, forkEnv(env), ctx, sinkRecorder, returnCollector) : forkEnv(env);
      if (thenExits && !elseExits) {
        const guarded = extractExitGuardSanitization(stmt.test) || extractNegatedRedirectGuard(stmt.test, env.urlSourceOf, env) || extractAllowlistExitGuard(stmt.test, env.staticArrayVars);
        if (guarded) for (const nm of (guarded.names || [guarded.name])) if (elseEnv.get(nm)) elseEnv.set(nm, cloneTaintWithSanitizers(elseEnv.get(nm), guarded.sinks));
        return elseEnv;
      }
      if (elseExits && !thenExits) return thenEnv;
      return mergeEnvs(thenEnv, elseEnv);
    }
    case 'TryStatement': {
      let merged = analyzeStatement(stmt.block, forkEnv(env), ctx, sinkRecorder, returnCollector);
      if (stmt.handler && stmt.handler.body) {
        merged = mergeEnvs(merged, analyzeStatement(stmt.handler.body, forkEnv(env), ctx, sinkRecorder, returnCollector));
      }
      if (stmt.finalizer) merged = analyzeStatement(stmt.finalizer, merged, ctx, sinkRecorder, returnCollector);
      return merged;
    }
    case 'LabeledStatement':
      return analyzeStatement(stmt.body, env, ctx, sinkRecorder, returnCollector);
    case 'LoopStatement':
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement':
    case 'WhileStatement':
    case 'DoWhileStatement': {
      const pass1 = analyzeStatement(stmt.body, forkEnv(env), ctx, null, null);
      const joined = mergeEnvs(env, pass1);
      return mergeEnvs(joined, analyzeStatement(stmt.body, forkEnv(joined), ctx, sinkRecorder, returnCollector));
    }
    case 'SwitchStatement': {
      evalExpr(stmt.discriminant, env, ctx, sinkRecorder);
      let merged = forkEnv(env);
      for (const c of stmt.cases || []) {
        merged = mergeEnvs(merged, analyzeStatements(c.consequent, forkEnv(env), ctx, sinkRecorder, returnCollector));
      }
      return merged;
    }
    case 'ExportNamedDeclaration':
      return stmt.declaration ? analyzeStatement(stmt.declaration, env, ctx, sinkRecorder, returnCollector) : env;
    case 'ExportDefaultDeclaration':
      if (stmt.declaration) {
        if (stmt.declaration.type === 'FunctionDeclaration' || stmt.declaration.type === 'FunctionExpression' || stmt.declaration.type === 'ArrowFunctionExpression') {
          if (!ctx.analyzedFns || !ctx.analyzedFns.has(stmt.declaration)) {
            if (ctx.analyzedFns) ctx.analyzedFns.add(stmt.declaration);
            analyzeFunctionBody(stmt.declaration, forkEnv(env), ctx, sinkRecorder, null);
          }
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
          const fn = m.value || m;
          if (!ctx.analyzedFns || !ctx.analyzedFns.has(fn)) {
            if (ctx.analyzedFns) ctx.analyzedFns.add(fn);
            analyzeFunctionBody(fn, forkEnv(env), ctx, sinkRecorder, null);
          }
        } else if (m && m.type === 'PropertyDefinition' && m.value) {
          evalExpr(m.value, env, ctx, sinkRecorder);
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
  clearParamMeta(fnNode, env);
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

const CFG_REQ_CALL_RE = /\b(?:parseurl|(?:req|request)\.(?:get|header)|ctx\.get|c\.req\.header)\s*\(/;

function analyzeJsTaint(code, filePath, options = {}) {
  // A minified or generated bundle is NOT CHECKED, never a finding at "line 1" (src/core/minified-source.js).
  const split = splitMinified(code);
  if (split.reason) return { status: 'not_checked_minified', findings: [], summary: { functionsAnalyzed: 0, helperSummaries: 0 }, error: split.reason };
  code = split.code; // over-long lines are blanked, the rest is analysed
  const tsOpt = options.ts || (options.parseIndex && options.parseIndex._ts) || null;
  const parsed = parseJsAst(code, filePath, options.parseIndex, tsOpt);
  if (parsed.status !== 'ok') return { status: parsed.status, findings: [], summary: { functionsAnalyzed: 0, helperSummaries: 0 }, error: parsed.error || null };

  let program = parsed.ast;
  if (parsed.dialect === 'typescript') {
    const ts = tsOpt || loadTypeScript();
    if (!ts) return { status: 'parser_unavailable', findings: [], summary: { functionsAnalyzed: 0, helperSummaries: 0 }, error: TYPESCRIPT_MISSING_REASON };
    program = tsToEstree(parsed.ast, parsed.ast, ts);
  }

  const webOnly = options.webOnly === true;
  const runDataflow = !webOnly || CFG_REQ_CALL_RE.test(code);
  const namedFns = collectNamedFunctions(program);
  const structuralRedirectSanitizers = collectStructuralRedirectSanitizers(namedFns);
  const ctx = { returnTaintParams: new Map(), sinkParams: new Map(), structuralRedirectSanitizers, analyzedFns: null, depth: 0, depthExceeded: false };
  if (runDataflow) buildHelperSummaries(namedFns, ctx);
  ctx.analyzedFns = new WeakSet();

  const findings = [];
  const seen = new Set();
  const recordFinding = (sink, line, taint) => {
    if (!taint || taint.source.startsWith('param:')) return;
    const key = `${sink}:${line}:${taint.source}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ sink, line, source: taint.source, sourceLine: taint.line, path: taint.path });
  };

  if (runDataflow) {
    const topEnv = analyzeStatements(program.body || [], new Map(), ctx, recordFinding, null);
    for (const [, info] of namedFns) {
      if (ctx.analyzedFns.has(info.node)) continue;
      ctx.analyzedFns.add(info.node);
      analyzeFunctionBody(info.node, forkEnv(topEnv), ctx, recordFinding, null);
    }
  }
  const passOpts = webOnly ? { webOnly: true } : null;
  const passes = webOnly
    ? [() => analyzeJsStructuralPatterns(program, namedFns, code, passOpts), () => analyzeJsStructuralProvers(program, code, passOpts), () => analyzeJsWebSinks(program, ctx.structuralRedirectSanitizers)]
    : [() => analyzeJsStructuralPatterns(program, namedFns, code), () => analyzeJsExtraPatterns(program, code), () => analyzeJsStructuralProvers(program, code), () => analyzeJsWebSinks(program, ctx.structuralRedirectSanitizers)];
  const extraFindings = [];
  for (const runPass of passes) { try { extraFindings.push(...runPass()); } catch (err) { if (err instanceof RangeError) ctx.depthExceeded = true; else throw err; } }
  for (const pf of extraFindings) {
    const key = `${pf.sink}:${pf.line}:${pf.source}`;
    if (!seen.has(key)) { seen.add(key); findings.push(pf); }
    else if (pf.proven) for (const f of findings) if (f.structural && `${f.sink}:${f.line}:${f.source}` === key) f.proven = true;
  }

  const notChecked = split.skippedLines.map((n) => `${filePath}:${n} code line over 1000 characters (minified) was not analysed`);
  if (ctx.depthExceeded) notChecked.push(`${filePath}: AST nesting exceeded maximum depth (${MAX_AST_DEPTH}); deeper branches were not analysed`);
  return {
    status: 'analyzed',
    findings,
    summary: { functionsAnalyzed: namedFns.size, helperSummaries: ctx.returnTaintParams.size + ctx.sinkParams.size, skippedLongLines: split.skippedLines, depthExceeded: ctx.depthExceeded },
    // Doctrine 6: a line this run did not read is said so, file:line, wherever the report is read.
    notChecked,
  };
}

module.exports = { analyzeJsTaint, parseJsAst, ALL_SINKS, hasCfgWebSinkCandidate, applyCfgTaintResult, emitCfgNotChecked };
