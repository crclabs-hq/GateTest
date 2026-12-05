'use strict';

/**
 * Deterministic Offline C# / .NET Security Prover (`csharp-ast-prover.js`).
 * Five scope-aware C# provers built on the O(n) `tokenizeCSharp` lexer:
 * `csharp-sql-injection` (CWE-89), `csharp-command-injection` (CWE-78),
 * `csharp-xxe-unsafe-xml` (CWE-611), `csharp-unsafe-deserialization` (CWE-502),
 * and `csharp-path-traversal` (CWE-22). Zero external deps, fail-closed.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const {
  tokenizeCSharp, buildPairMap, splitCallArgs, splitTopLevelPlus,
  evalConstantString, isPureConstantExpr, buildBraceScopes,
} = require('./csharp-ast-lexer');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

const CSHARP_PROVER_RULES = Object.freeze([
  Object.freeze({ ruleId: 'csharp-sql-injection', cwe: 'CWE-89', status: 'BLOCKED', severity: 'error', title: 'Dynamic SQL query via string interpolation, concatenation, or string.Format', remediation: 'Use parameterized SQL (@param) with cmd.Parameters.AddWithValue() or EF Core FromSqlInterpolated.' }),
  Object.freeze({ ruleId: 'csharp-command-injection', cwe: 'CWE-78', status: 'BLOCKED', severity: 'error', title: 'Non-literal arguments passed to shell-backed Process.Start or ProcessStartInfo', remediation: 'Invoke the target binary directly without a shell and pass arguments via ProcessStartInfo.ArgumentList.Add().' }),
  Object.freeze({ ruleId: 'csharp-xxe-unsafe-xml', cwe: 'CWE-611', status: 'BLOCKED', severity: 'error', title: 'Unsafe XML DTD processing or external XmlUrlResolver enabled without XXE hardening', remediation: 'Set DtdProcessing = DtdProcessing.Prohibit and XmlResolver = null.' }),
  Object.freeze({ ruleId: 'csharp-unsafe-deserialization', cwe: 'CWE-502', status: 'BLOCKED', severity: 'error', title: 'Unsafe .NET binary/SOAP/LOS deserializer or permissive TypeNameHandling used', remediation: 'Use System.Text.Json.JsonSerializer or TypeNameHandling.None.' }),
  Object.freeze({ ruleId: 'csharp-path-traversal', cwe: 'CWE-22', status: 'BLOCKED', severity: 'error', title: 'Dynamic Path.Combine passed to File I/O without Path.GetFullPath + StartsWith containment', remediation: 'Canonicalize with Path.GetFullPath() and enforce target.StartsWith(baseFull) before File I/O.' }),
]);
const RULE_MAP = Object.freeze(Object.fromEntries(CSHARP_PROVER_RULES.map((r) => [r.ruleId, r])));

const SQL_KEYWORD_RE = /\b(?:SELECT\b[\s\S]*\bFROM|SELECT\s+\*|INSERT\s+INTO|UPDATE\s+[\w[\].]+\s+SET|DELETE\s+FROM|DROP\s+(?:TABLE|DATABASE|VIEW)|ALTER\s+TABLE|UNION\s+(?:ALL\s+)?SELECT|MERGE\s+INTO|EXEC(?:UTE)?\s+\w|WHERE\s+[\w[\].]+)/i;
const SQL_COMMAND_CTORS = new Set(['SqlCommand', 'NpgsqlCommand', 'MySqlCommand', 'SqliteCommand', 'OleDbCommand', 'OdbcCommand', 'OracleCommand', 'DbCommand']);
const SQL_RAW_METHODS = new Set(['ExecuteSqlRaw', 'ExecuteSqlRawAsync', 'FromSqlRaw']);
const SHELL_EXECUTABLES = new Set(['cmd', 'cmd.exe', 'sh', 'bash', 'zsh', 'dash', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']);
const UNSAFE_DESER_TYPES = new Set(['NetDataContractSerializer', 'SoapFormatter', 'LosFormatter']);
const UNSAFE_TYPE_NAME_MODES = new Set(['All', 'Auto', 'Objects']);
const FILE_IO_PREFIXES = ['Read', 'Write', 'Open'];

function emitFinding(findings, seen, ruleId, filePath, line, message) {
  const key = `${ruleId}:${line}`;
  if (seen.has(key)) return;
  seen.add(key);
  const meta = RULE_MAP[ruleId];
  findings.push({ ruleId: meta.ruleId, cwe: meta.cwe, status: meta.status, severity: meta.severity, file: filePath, line, message, remediation: meta.remediation });
}

const isShellExe = (raw) => typeof raw === 'string' && SHELL_EXECUTABLES.has(raw.trim().toLowerCase().split(/[/\\]/).pop());
const isFileIoMethod = (name) => FILE_IO_PREFIXES.some((p) => name.startsWith(p));
const isDynamicInterp = (str, cs) => { const toks = tokenizeCSharp(str); return toks.length > 0 && !isPureConstantExpr(toks, cs); };
const isEqualityNeighbor = (tokens, bIdx, aIdx, sIdx, eIdx) => {
  const b = bIdx >= sIdx ? tokens[bIdx].value : '';
  const a = aIdx < eIdx ? tokens[aIdx].value : '';
  return b === '==' || b === '!=' || a === '==' || a === '!=';
};
const callArgsAt = (exprTokens, openIdx) => {
  const subPairs = buildPairMap(exprTokens);
  return subPairs[openIdx] > openIdx ? splitCallArgs(exprTokens, openIdx, subPairs[openIdx], subPairs) : null;
};

function isSqlDynamicExpr(exprTokens, state) {
  if (!exprTokens || exprTokens.length === 0) return false;
  if (exprTokens.length === 1 && exprTokens[0].type === 'ident') return state.taintedSql.has(exprTokens[0].value);
  if (exprTokens.length === 1 && exprTokens[0].type === 'string' && exprTokens[0].interpolated) {
    const t = exprTokens[0];
    return t.interpolations.length > 0 && SQL_KEYWORD_RE.test(t.value) && t.interpolations.some((e) => isDynamicInterp(e, state.constStrings));
  }
  if (exprTokens.length >= 5 && (exprTokens[0].value === 'string' || exprTokens[0].value === 'String')
      && exprTokens[1].value === '.' && (exprTokens[2].value === 'Format' || exprTokens[2].value === 'Concat') && exprTokens[3].value === '(') {
    const args = callArgsAt(exprTokens, 3);
    if (args && exprTokens[2].value === 'Format' && args.length >= 2) {
      const fmtIdx = evalConstantString(args[0], state.constStrings) !== null ? 0 : 1;
      const fmt = args[fmtIdx] ? evalConstantString(args[fmtIdx], state.constStrings) : null;
      if (fmt && SQL_KEYWORD_RE.test(fmt)) return args.slice(fmtIdx + 1).some((a) => !isPureConstantExpr(a, state.constStrings));
    }
    if (args && exprTokens[2].value === 'Concat' && args.length >= 2) {
      let joined = ''; let hasDyn = false;
      for (const a of args) { const s = evalConstantString(a, state.constStrings); if (s !== null) joined += s; else hasDyn = true; }
      return hasDyn && SQL_KEYWORD_RE.test(joined);
    }
  }
  const parts = splitTopLevelPlus(exprTokens);
  if (parts.length < 2) return false;
  let staticText = ''; let hasDynamic = false; let hasSqlPart = false;
  for (const p of parts) {
    if (p.length === 1 && p[0].type === 'string' && p[0].interpolated) {
      staticText += p[0].value;
      if (p[0].interpolations.some((e) => isDynamicInterp(e, state.constStrings))) hasDynamic = true;
      continue;
    }
    const c = evalConstantString(p, state.constStrings);
    if (c !== null) staticText += c;
    else { hasDynamic = true; if (p.length === 1 && p[0].type === 'ident' && state.taintedSql.has(p[0].value)) hasSqlPart = true; }
  }
  return hasDynamic && (hasSqlPart || SQL_KEYWORD_RE.test(staticText));
}

function isDynamicPathCombineExpr(exprTokens, state) {
  if (!exprTokens || exprTokens.length === 0) return false;
  if (exprTokens.length === 1 && exprTokens[0].type === 'ident') return state.taintedPaths.has(exprTokens[0].value);
  if (exprTokens.length >= 5 && exprTokens[0].value === 'Path' && exprTokens[1].value === '.'
      && exprTokens[2].value === 'GetFullPath' && exprTokens[3].value === '(') {
    const inner = callArgsAt(exprTokens, 3);
    if (inner && inner.length >= 1) return isDynamicPathCombineExpr(inner[0], state);
  }
  for (let i = 0; i + 3 < exprTokens.length; i += 1) {
    if (exprTokens[i].value === 'Path' && exprTokens[i + 1].value === '.' && exprTokens[i + 2].value === 'Combine' && exprTokens[i + 3].value === '(') {
      const args = callArgsAt(exprTokens, i + 3);
      if (args && args.length >= 2 && args.slice(1).some((a) => !isPureConstantExpr(a, state.constStrings))) return true;
    }
  }
  return false;
}

function readExprUntilEnd(tokens, startIdx, endIdx, pairs) {
  let i = startIdx;
  while (i < endIdx) {
    const v = tokens[i].value;
    if ((v === '(' || v === '[' || v === '{') && pairs[i] > i && pairs[i] < endIdx) { i = pairs[i] + 1; continue; }
    if (v === ';' || v === ',' || v === ')' || v === '}') break;
    i += 1;
  }
  return { expr: tokens.slice(startIdx, i), end: i };
}

function readReceiverChain(tokens, dotIdx, scopeStart) {
  let cur = dotIdx - 1;
  if (cur < scopeStart || tokens[cur].type !== 'ident') return '';
  const parts = [tokens[cur].value];
  while (cur - 2 >= scopeStart && tokens[cur - 1].value === '.' && tokens[cur - 2].type === 'ident') {
    parts.unshift(tokens[cur - 2].value); cur -= 2;
  }
  return parts.join('.');
}

const findAssignedVarBefore = (tokens, eqIdx, scopeStart) => (
  eqIdx - 1 >= scopeStart && tokens[eqIdx - 1].type === 'ident' && !(eqIdx - 2 >= scopeStart && tokens[eqIdx - 2].value === '.')
    ? tokens[eqIdx - 1].value : null
);

function inspectInitializerProps(tokens, openBrace, closeBrace, pairs) {
  const props = new Map();
  for (let i = openBrace + 1; i < closeBrace;) {
    if (tokens[i].type === 'ident' && i + 1 < closeBrace && tokens[i + 1].value === '=') {
      const { expr, end } = readExprUntilEnd(tokens, i + 2, closeBrace, pairs);
      props.set(tokens[i].value, { expr, line: tokens[i].line });
      i = end + 1; continue;
    }
    if ((tokens[i].value === '(' || tokens[i].value === '[' || tokens[i].value === '{') && pairs[i] > i && pairs[i] < closeBrace) {
      i = pairs[i] + 1; continue;
    }
    i += 1;
  }
  return props;
}

function isNewXmlUrlResolver(exprTokens) {
  for (let i = 0; i + 1 < exprTokens.length; i += 1) {
    if (exprTokens[i].value === 'new' && (exprTokens[i + 1].value === 'XmlUrlResolver'
        || (i + 3 < exprTokens.length && exprTokens[i + 3].value === 'XmlUrlResolver'))) return true;
  }
  return false;
}

function handlePropertyAssign(tokens, i, startIdx, expr, state, filePath, findings, seen) {
  const prev = tokens[i - 1];
  const propName = prev.value;
  const recv = readReceiverChain(tokens, i - 2, startIdx);
  if (propName === 'CommandText' && isSqlDynamicExpr(expr, state)) {
    emitFinding(findings, seen, 'csharp-sql-injection', filePath, prev.line, `${recv || 'Command'}.CommandText assigned dynamic SQL expression`);
  }
  if ((propName === 'FileName' || propName === 'Arguments') && recv) {
    const info = state.psiState.get(recv) || { isShell: false, hasDynamicArgs: false, dynLine: prev.line };
    if (propName === 'FileName') { const v = evalConstantString(expr, state.constStrings); if (v !== null) info.isShell = isShellExe(v); }
    else if (!isPureConstantExpr(expr, state.constStrings)) { info.hasDynamicArgs = true; info.dynLine = prev.line; }
    state.psiState.set(recv, info);
    if (info.isShell && info.hasDynamicArgs) {
      emitFinding(findings, seen, 'csharp-command-injection', filePath, info.dynLine, `ProcessStartInfo "${recv}" invokes shell executable with non-literal Arguments`);
    }
  }
  if ((propName === 'XmlResolver' || propName === 'DtdProcessing') && recv) {
    const xInfo = state.xmlVars.get(recv) || { hasResolver: false, resolverLine: prev.line, hasNullResolver: false, hasProhibit: false };
    if (propName === 'XmlResolver') {
      if (isNewXmlUrlResolver(expr)) { xInfo.hasResolver = true; xInfo.hasNullResolver = false; xInfo.resolverLine = prev.line; }
      else if (expr.length === 1 && expr[0].value === 'null') xInfo.hasNullResolver = true;
    } else if (expr.some((tk) => tk.value === 'Prohibit')) xInfo.hasProhibit = true;
    state.xmlVars.set(recv, xInfo);
  }
}

function handleNewExpr(tokens, i, startIdx, endIdx, pairs, state, filePath, findings, seen) {
  let typeIdx = i + 1;
  while (typeIdx + 2 < endIdx && tokens[typeIdx + 1].value === '.' && tokens[typeIdx + 2].type === 'ident') typeIdx += 2;
  const typeName = tokens[typeIdx].value;
  const lhsVar = (i >= startIdx + 2 && tokens[i - 1].value === '=') ? findAssignedVarBefore(tokens, i - 1, startIdx) : null;
  let cursor = typeIdx + 1;
  let ctorArgs = [];
  if (cursor < endIdx && tokens[cursor].value === '(' && pairs[cursor] > cursor && pairs[cursor] < endIdx) {
    ctorArgs = splitCallArgs(tokens, cursor, pairs[cursor], pairs);
    cursor = pairs[cursor] + 1;
  }
  const initProps = (cursor < endIdx && tokens[cursor].value === '{' && pairs[cursor] > cursor && pairs[cursor] < endIdx)
    ? inspectInitializerProps(tokens, cursor, pairs[cursor], pairs) : null;

  if (SQL_COMMAND_CTORS.has(typeName)) {
    if (ctorArgs.length >= 1 && isSqlDynamicExpr(ctorArgs[0], state)) emitFinding(findings, seen, 'csharp-sql-injection', filePath, tokens[i].line, `new ${typeName}() constructed with dynamic SQL expression`);
    if (initProps && initProps.has('CommandText') && isSqlDynamicExpr(initProps.get('CommandText').expr, state)) emitFinding(findings, seen, 'csharp-sql-injection', filePath, initProps.get('CommandText').line, `${typeName} initializer assigns dynamic SQL to CommandText`);
  } else if (typeName === 'ProcessStartInfo') {
    let isShell = ctorArgs.length >= 1 && isShellExe(evalConstantString(ctorArgs[0], state.constStrings));
    let hasDynamicArgs = ctorArgs.length >= 2 && !isPureConstantExpr(ctorArgs[1], state.constStrings);
    let dynLine = tokens[i].line;
    if (initProps) {
      if (initProps.has('FileName')) { const v = evalConstantString(initProps.get('FileName').expr, state.constStrings); if (v !== null) isShell = isShellExe(v); }
      if (initProps.has('Arguments') && !isPureConstantExpr(initProps.get('Arguments').expr, state.constStrings)) { hasDynamicArgs = true; dynLine = initProps.get('Arguments').line; }
    }
    if (lhsVar) state.psiState.set(lhsVar, { isShell, hasDynamicArgs, dynLine });
    if (isShell && hasDynamicArgs) emitFinding(findings, seen, 'csharp-command-injection', filePath, dynLine, 'ProcessStartInfo invokes shell executable with non-literal Arguments');
  } else if (typeName === 'XmlDocument' || typeName === 'XmlTextReader' || typeName === 'XmlReaderSettings') {
    const xInfo = { hasResolver: false, resolverLine: tokens[i].line, hasNullResolver: false, hasProhibit: false };
    if (initProps) {
      if (initProps.has('XmlResolver')) {
        const r = initProps.get('XmlResolver');
        if (isNewXmlUrlResolver(r.expr)) { xInfo.hasResolver = true; xInfo.resolverLine = r.line; }
        else if (r.expr.length === 1 && r.expr[0].value === 'null') xInfo.hasNullResolver = true;
      }
      if (initProps.has('DtdProcessing') && initProps.get('DtdProcessing').expr.some((tk) => tk.value === 'Prohibit')) xInfo.hasProhibit = true;
    }
    if (lhsVar) state.xmlVars.set(lhsVar, xInfo);
    else if (xInfo.hasResolver && !xInfo.hasNullResolver && !xInfo.hasProhibit) emitFinding(findings, seen, 'csharp-xxe-unsafe-xml', filePath, xInfo.resolverLine, `${typeName} assigns XmlUrlResolver without DtdProcessing.Prohibit or XmlResolver = null`);
  } else if (typeName === 'BinaryFormatter') {
    if (lhsVar) state.binaryFormatters.add(lhsVar);
    if (cursor + 2 < endIdx && tokens[cursor].value === '.' && (tokens[cursor + 1].value === 'Deserialize' || tokens[cursor + 1].value === 'UnsafeDeserialize') && tokens[cursor + 2].value === '(') {
      emitFinding(findings, seen, 'csharp-unsafe-deserialization', filePath, tokens[cursor + 1].line, 'BinaryFormatter.Deserialize is vulnerable to unsafe deserialization');
    }
  } else if (UNSAFE_DESER_TYPES.has(typeName)) {
    if (lhsVar) state.unsafeDeserVars.add(lhsVar);
    emitFinding(findings, seen, 'csharp-unsafe-deserialization', filePath, tokens[i].line, `${typeName} performs unsafe polymorphic deserialization`);
  }
}

function analyzeRange(tokens, startIdx, endIdx, pairs, filePath, findings, seen) {
  const state = {
    constStrings: new Map(), taintedSql: new Set(), taintedPaths: new Set(),
    binaryFormatters: new Set(), unsafeDeserVars: new Set(), psiState: new Map(),
    xmlVars: new Map(), firstGetFullPathIdx: -1, firstStartsWithIdx: -1,
  };
  for (let i = startIdx; i + 1 < endIdx; i += 1) {
    if (tokens[i].type === 'ident' && tokens[i + 1].type === 'ident') {
      if (tokens[i].value === 'BinaryFormatter') state.binaryFormatters.add(tokens[i + 1].value);
      if (UNSAFE_DESER_TYPES.has(tokens[i].value)) state.unsafeDeserVars.add(tokens[i + 1].value);
    }
  }

  for (let i = startIdx; i < endIdx; i += 1) {
    const t = tokens[i];
    const next = i + 1 < endIdx ? tokens[i + 1] : null;
    const next2 = i + 2 < endIdx ? tokens[i + 2] : null;
    const prev = i > startIdx ? tokens[i - 1] : null;

    if (t.value === 'Path' && next && next.value === '.' && next2 && next2.value === 'GetFullPath'
        && i + 3 < endIdx && tokens[i + 3].value === '(' && state.firstGetFullPathIdx < 0) state.firstGetFullPathIdx = i;
    if (t.value === '.' && next && next.value === 'StartsWith' && next2 && next2.value === '('
        && state.firstStartsWithIdx < 0) state.firstStartsWithIdx = i;

    if ((t.value === '=' || t.value === '+=') && prev && prev.type === 'ident') {
      const lhsVar = findAssignedVarBefore(tokens, i, startIdx);
      const { expr } = readExprUntilEnd(tokens, i + 1, endIdx, pairs);
      if (lhsVar) {
        if (t.value === '=') {
          const c = evalConstantString(expr, state.constStrings);
          if (c !== null) { state.constStrings.set(lhsVar, c); state.taintedSql.delete(lhsVar); }
          else { state.constStrings.delete(lhsVar); if (isSqlDynamicExpr(expr, state)) state.taintedSql.add(lhsVar); else state.taintedSql.delete(lhsVar); }
          if (isDynamicPathCombineExpr(expr, state)) state.taintedPaths.add(lhsVar); else state.taintedPaths.delete(lhsVar);
        } else {
          const prevStatic = state.constStrings.get(lhsVar) || '';
          const addStatic = evalConstantString(expr, state.constStrings);
          if (addStatic !== null && state.constStrings.has(lhsVar)) state.constStrings.set(lhsVar, prevStatic + addStatic);
          else if (state.taintedSql.has(lhsVar) || SQL_KEYWORD_RE.test(prevStatic) || isSqlDynamicExpr(expr, state)) { state.constStrings.delete(lhsVar); state.taintedSql.add(lhsVar); }
        }
      }
      if (i >= startIdx + 2 && tokens[i - 2].value === '.') handlePropertyAssign(tokens, i, startIdx, expr, state, filePath, findings, seen);
    }

    if (t.value === 'DtdProcessing' && next && next.value === '.' && next2 && next2.value === 'Parse' && !isEqualityNeighbor(tokens, i - 1, i + 3, startIdx, endIdx)) {
      emitFinding(findings, seen, 'csharp-xxe-unsafe-xml', filePath, t.line, 'DtdProcessing.Parse enables XML DTD parsing and external entity expansion (XXE)');
    }
    if (t.value === 'TypeNameHandling' && next && next.value === '.' && next2 && UNSAFE_TYPE_NAME_MODES.has(next2.value) && !isEqualityNeighbor(tokens, i - 1, i + 3, startIdx, endIdx)) {
      emitFinding(findings, seen, 'csharp-unsafe-deserialization', filePath, t.line, `TypeNameHandling.${next2.value} allows arbitrary type instantiation during deserialization`);
    }
    if (t.type === 'ident' && t.value === 'new' && next && next.type === 'ident') handleNewExpr(tokens, i, startIdx, endIdx, pairs, state, filePath, findings, seen);

    if (t.type === 'ident' && next && next.value === '(' && pairs[i + 1] > i + 1 && pairs[i + 1] < endIdx && prev && prev.value === '.') {
      const method = t.value;
      const recvLast = readReceiverChain(tokens, i - 1, startIdx).split('.').pop();
      const args = splitCallArgs(tokens, i + 1, pairs[i + 1], pairs);
      if (SQL_RAW_METHODS.has(method) && args.length >= 1 && isSqlDynamicExpr(args[0], state)) emitFinding(findings, seen, 'csharp-sql-injection', filePath, t.line, `${method}() called with dynamic SQL expression`);
      if (recvLast === 'Process' && method === 'Start' && args.length >= 2) {
        const exe = evalConstantString(args[0], state.constStrings);
        if (exe !== null && isShellExe(exe) && !isPureConstantExpr(args[1], state.constStrings)) emitFinding(findings, seen, 'csharp-command-injection', filePath, t.line, `Process.Start("${exe}", ...) invoked with non-literal shell arguments`);
      }
      if ((method === 'Deserialize' || method === 'UnsafeDeserialize') && (recvLast === 'BinaryFormatter' || state.binaryFormatters.has(recvLast) || UNSAFE_DESER_TYPES.has(recvLast) || state.unsafeDeserVars.has(recvLast))) {
        emitFinding(findings, seen, 'csharp-unsafe-deserialization', filePath, t.line, `${recvLast}.${method}() performs unsafe deserialization`);
      }
      if (recvLast === 'File' && isFileIoMethod(method) && args.length >= 1 && isDynamicPathCombineExpr(args[0], state)) {
        const hasGuard = state.firstGetFullPathIdx >= 0 && state.firstGetFullPathIdx < i && state.firstStartsWithIdx >= 0 && state.firstStartsWithIdx < i;
        if (!hasGuard) emitFinding(findings, seen, 'csharp-path-traversal', filePath, t.line, `File.${method}() receives dynamic Path.Combine without Path.GetFullPath() + StartsWith() containment`);
      }
    }
  }

  for (const [varName, xInfo] of state.xmlVars.entries()) {
    if (xInfo.hasResolver && !xInfo.hasNullResolver && !xInfo.hasProhibit) {
      emitFinding(findings, seen, 'csharp-xxe-unsafe-xml', filePath, xInfo.resolverLine, `"${varName}" assigns XmlUrlResolver without DtdProcessing.Prohibit or XmlResolver = null`);
    }
  }
}

function scanCSharpSource(source, filePath = 'Program.cs') {
  if (typeof source !== 'string' || source.trim().length === 0) {
    return { status: 'NOT CHECKED', ok: false, reason: 'Empty C# source', file: filePath, findings: [], stats: { tokens: 0, scopes: 0 } };
  }
  const tokens = tokenizeCSharp(source);
  const pairs = buildPairMap(tokens);
  const { scopes, enclosing } = buildBraceScopes(tokens, pairs);
  const findings = []; const seen = new Set();
  const methodScopes = scopes.filter((s) => s.kind === 'method');
  for (const ms of methodScopes) analyzeRange(tokens, ms.open + 1, ms.close, pairs, filePath, findings, seen);

  const covered = new Uint8Array(tokens.length);
  for (const ms of methodScopes) for (let k = ms.open; k <= ms.close; k += 1) covered[k] = 1;
  let segStart = -1; let extraScopes = 0;
  for (let i = 0; i <= tokens.length; i += 1) {
    const skip = i === tokens.length || covered[i] === 1 || ((tokens[i].value === '{' || tokens[i].value === '}') && enclosing[i] < 0);
    if (!skip) { if (segStart < 0) segStart = i; }
    else if (segStart >= 0) { analyzeRange(tokens, segStart, i, pairs, filePath, findings, seen); extraScopes += 1; segStart = -1; }
  }
  findings.sort((a, b) => a.line - b.line || a.ruleId.localeCompare(b.ruleId));
  return { status: findings.length > 0 ? 'BLOCKED' : 'PASSED', ok: findings.length === 0, file: filePath, findings, stats: { tokens: tokens.length, scopes: methodScopes.length + extraScopes } };
}

function readCSharpFileAtomic(absPath, relPath, rootReal, maxBytes) {
  let fd;
  try { fd = fs.openSync(absPath, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    const code = (err && err.code) || 'ERR_OPEN';
    return { ok: false, notChecked: { path: relPath, reason: code === 'ELOOP' ? 'symlink rejected (O_NOFOLLOW)' : `open failed: ${code}` } };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, notChecked: { path: relPath, reason: 'target is not a regular file' } };
    if (st.size > maxBytes) return { ok: false, notChecked: { path: relPath, reason: `exceeds ${maxBytes} byte cap (${st.size} bytes)` } };
    const realFile = fs.realpathSync(absPath);
    if (realFile !== rootReal && !realFile.startsWith(rootReal + path.sep)) return { ok: false, notChecked: { path: relPath, reason: 'resolved path escapes scan root' } };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { ok: false, notChecked: { path: relPath, reason: `read failed: ${(err && err.code) || 'ERR_READ'}` } };
  } finally {
    try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
  }
}

function scanCSharpDirectory(rootDir, opts = {}) {
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_MAX_BYTES;
  let rootReal; let rootFd;
  try {
    rootReal = fs.realpathSync(rootDir);
    rootFd = fs.openSync(rootReal, fs.constants.O_RDONLY);
    if (!fs.fstatSync(rootFd).isDirectory()) return { status: 'NOT CHECKED', ok: false, rootDir: rootReal, filesScanned: 0, findings: [], notChecked: [{ path: '.', reason: 'root is not a directory' }] };
  } catch (err) {
    return { status: 'NOT CHECKED', ok: false, rootDir: String(rootDir || ''), filesScanned: 0, findings: [], notChecked: [{ path: '.', reason: `root inaccessible: ${(err && err.code) || 'ERR_ROOT'}` }] };
  } finally {
    if (rootFd !== undefined) { try { fs.closeSync(rootFd); } catch (closeErr) { void closeErr; } }
  }

  const findings = []; const notChecked = []; let filesScanned = 0;
  const walk = (dir, ancestors) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch (err) {
      notChecked.push({ path: ancestors.join('/') || '.', reason: `readdir failed: ${(err && err.code) || 'ERR_READDIR'}` }); return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = [...ancestors, entry.name].join('/');
      if (entry.isSymbolicLink()) {
        const r = entry.name.endsWith('.cs') ? readCSharpFileAtomic(full, rel, rootReal, maxBytes) : null;
        notChecked.push((r && r.notChecked) || { path: rel, reason: 'symlink rejected (O_NOFOLLOW)' }); continue;
      }
      if (entry.isDirectory()) {
        if (isExcludedDirAt(ancestors, entry.name)) continue;
        let subReal;
        try { subReal = fs.realpathSync(full); } catch (err) { notChecked.push({ path: rel, reason: `realpath failed: ${(err && err.code) || 'ERR_REALPATH'}` }); continue; }
        if (subReal !== rootReal && !subReal.startsWith(rootReal + path.sep)) { notChecked.push({ path: rel, reason: 'directory escapes scan root' }); continue; }
        walk(full, [...ancestors, entry.name]); continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.cs')) continue;
      const readRes = readCSharpFileAtomic(full, rel, rootReal, maxBytes);
      if (!readRes.ok) { notChecked.push(readRes.notChecked); continue; }
      filesScanned += 1;
      for (const f of scanCSharpSource(readRes.content, rel).findings) findings.push(f);
    }
  };

  walk(rootReal, []);
  const status = findings.length > 0 ? 'BLOCKED' : (filesScanned === 0 && notChecked.length > 0 ? 'NOT CHECKED' : 'PASSED');
  return { status, ok: findings.length === 0, rootDir: rootReal, filesScanned, findings, notChecked };
}

module.exports = { tokenizeCSharp, scanCSharpSource, scanCSharpDirectory, CSHARP_PROVER_RULES };
