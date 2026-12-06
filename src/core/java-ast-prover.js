'use strict';

/**
 * Deterministic Offline Java Security Prover (`java-ast-prover.js`).
 *
 * Five high-precision scope-aware Java security provers built on the O(n)
 * `tokenizeJava` lexer (zero external dependencies, zero egress, fail-closed):
 *   1. `java-sql-injection` (CWE-89, BLOCKED)
 *   2. `java-command-injection` (CWE-78, BLOCKED)
 *   3. `java-xxe-unsafe-parser` (CWE-611, BLOCKED)
 *   4. `java-unsafe-deserialization` (CWE-502, BLOCKED)
 *   5. `java-path-traversal` (CWE-22, BLOCKED)
 */

const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const {
  tokenizeJava, findMatchingToken, splitCallArgs, splitTopLevelPlus,
  evalConstantString, isPureConstantExpr, isConstantTernary, enclosingMethodName, buildBraceScopes, getMethodScope,
  getHeaderParamTokens, findAssignedVarBefore, collectClassInfo,
} = require('./java-ast-lexer');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

const JAVA_PROVER_RULES = Object.freeze([
  Object.freeze({ ruleId: 'java-sql-injection', cwe: 'CWE-89', status: 'BLOCKED', severity: 'error', title: 'Dynamic SQL query constructed via string concatenation or String.format' }),
  Object.freeze({ ruleId: 'java-command-injection', cwe: 'CWE-78', status: 'BLOCKED', severity: 'error', title: 'Untrusted input passed to Runtime.exec or shell-backed ProcessBuilder' }),
  Object.freeze({ ruleId: 'java-xxe-unsafe-parser', cwe: 'CWE-611', status: 'BLOCKED', severity: 'error', title: 'XML parser factory created without XXE external-entity hardening' }),
  Object.freeze({ ruleId: 'java-unsafe-deserialization', cwe: 'CWE-502', status: 'BLOCKED', severity: 'error', title: 'ObjectInputStream.readObject called without ObjectInputFilter or resolveClass allowlist' }),
  Object.freeze({ ruleId: 'java-path-traversal', cwe: 'CWE-22', status: 'BLOCKED', severity: 'error', title: 'Dynamic file path passed to file I/O without normalize() and startsWith() containment check' }),
]);
const RULE_MAP = Object.freeze(Object.fromEntries(JAVA_PROVER_RULES.map((r) => [r.ruleId, r])));

const SQL_KEYWORD_RE = /\b(?:SELECT\s+.+\s+FROM|SELECT\s+\*|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|DROP\s+TABLE|ALTER\s+TABLE|UNION\s+SELECT|MERGE\s+INTO|WHERE\s+\w)/i;
const SQL_SINK_METHODS = new Set(['executeQuery', 'executeUpdate', 'execute', 'createNativeQuery', 'prepareStatement']);
const JDBC_SINK_METHODS = new Set(['query', 'queryForObject', 'queryForList', 'update', 'execute']);
const SHELL_INTERPRETERS = new Set(['sh', '/bin/sh', 'bash', '/bin/bash', 'zsh', '/bin/zsh', 'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh']);
const SHELL_FLAGS = new Set(['-c', '/c', '-lc', '-command']);
const XXE_FACTORIES = new Set(['DocumentBuilderFactory', 'SAXParserFactory', 'XMLInputFactory']);
const XXE_CTORS = new Set(['newInstance', 'newFactory', 'newDefaultInstance', 'newDefaultFactory', 'newNSInstance']);
const FILE_IO_CTORS = new Set(['FileInputStream', 'FileOutputStream', 'FileReader', 'FileWriter']);
const FILES_IO_PREFIXES = ['read', 'write', 'newInputStream', 'newOutputStream', 'newBufferedReader', 'newBufferedWriter', 'lines', 'copy', 'delete'];
const JAVA_MODIFIERS = new Set(['public', 'private', 'protected', 'static', 'final', 'volatile', 'transient', 'synchronized', 'abstract', 'native', 'var']);

const QUALIFIED_CONST_RE = /^[A-Z][A-Z0-9_]{2,}$/;

function isSqlDynamicExpr(expr, state) {
  if (!expr || expr.length === 0) return false;
  if (expr.length === 1 && expr[0].type === 'ident') return state.taintedSql.has(expr[0].value);
  if (expr.length === 5 && expr[0].type === 'ident' && expr[1].value === '.' && expr[2].value === 'toString' && expr[3].value === '(') {
    return state.taintedSql.has(expr[0].value);
  }
  if (expr.length >= 5 && expr[0].value === 'String' && expr[1].value === '.' && expr[2].value === 'format' && expr[3].value === '(') {
    const args = splitCallArgs(expr, 3, findMatchingToken(expr, 3, '(', ')'));
    if (args.length >= 2) {
      const fmtVal = evalConstantString(args[0], state.constStrings);
      if (fmtVal && SQL_KEYWORD_RE.test(fmtVal) && args.slice(1).some((a) => !isPureConstantExpr(a, state.constStrings))) return true;
    }
  }
  for (let i = 0; i < expr.length - 3; i += 1) {
    if (expr[i].value === '.' && expr[i + 1].value === 'formatted' && expr[i + 2].value === '(') {
      const lhsStr = evalConstantString(expr.slice(0, i), state.constStrings);
      const args = splitCallArgs(expr, i + 2, findMatchingToken(expr, i + 2, '(', ')'));
      if (lhsStr && SQL_KEYWORD_RE.test(lhsStr) && args.some((a) => !isPureConstantExpr(a, state.constStrings))) return true;
    }
  }
  const parts = splitTopLevelPlus(expr);
  if (parts.length < 2) return false;
  let hasSqlText = false, hasDynamic = false;
  for (const part of parts) {
    const cVal = evalConstantString(part, state.constStrings);
    if (cVal !== null) { if (SQL_KEYWORD_RE.test(cVal)) hasSqlText = true; }
    else if (part.length === 3 && part[0].type === 'ident' && part[1].value === '.' && QUALIFIED_CONST_RE.test(part[2].value)) continue;
    else {
      hasDynamic = true;
      if (part.length === 1 && part[0].type === 'ident' && state.taintedSql.has(part[0].value)) hasSqlText = true;
    }
  }
  return hasSqlText && hasDynamic;
}

function extractProcessBuilderArgs(args) {
  if (args.length === 1 && args[0].length >= 4 && args[0][1].value === '.'
    && (args[0][2].value === 'asList' || args[0][2].value === 'of') && args[0][3].value === '(') {
    return splitCallArgs(args[0], 3, findMatchingToken(args[0], 3, '(', ')'));
  }
  return args;
}

function isShellCmdInjection(cmdArgs, constStrings) {
  if (cmdArgs.length < 3) return false;
  const first = evalConstantString(cmdArgs[0], constStrings);
  if (!first || !SHELL_INTERPRETERS.has(first.toLowerCase())) return false;
  let flagIdx = -1;
  for (let i = 1; i < cmdArgs.length; i += 1) {
    const val = evalConstantString(cmdArgs[i], constStrings);
    if (val && SHELL_FLAGS.has(val.toLowerCase())) { flagIdx = i; break; }
  }
  if (flagIdx < 0 || flagIdx + 1 >= cmdArgs.length) return false;
  return cmdArgs.slice(flagIdx + 1).some((a) => !isPureConstantExpr(a, constStrings));
}

function isDynamicPathCtor(expr, constStrings) {
  if (!expr || expr.length < 4) return false;
  if (((expr[0].value === 'Paths' && expr[2].value === 'get') || (expr[0].value === 'Path' && expr[2].value === 'of'))
    && expr[1].value === '.' && expr[3].value === '(') {
    return splitCallArgs(expr, 3, findMatchingToken(expr, 3, '(', ')')).some((a) => !isPureConstantExpr(a, constStrings));
  }
  if (expr[0].value === 'new' && expr[1].value === 'File' && expr[2].value === '(') {
    return splitCallArgs(expr, 2, findMatchingToken(expr, 2, '(', ')')).some((a) => !isPureConstantExpr(a, constStrings));
  }
  for (let i = 1; i < expr.length - 2; i += 1) {
    if (expr[i].value === '.' && expr[i + 1].value === 'resolve' && expr[i + 2].value === '(') {
      if (splitCallArgs(expr, i + 2, findMatchingToken(expr, i + 2, '(', ')')).some((a) => !isPureConstantExpr(a, constStrings))) return true;
    }
  }
  return false;
}

function exprHasNormalize(expr) {
  for (let i = 1; i < expr.length; i += 1) {
    if (expr[i - 1].value === '.' && (expr[i].value === 'normalize' || expr[i].value === 'toRealPath'
      || expr[i].value === 'getCanonicalPath' || expr[i].value === 'getCanonicalFile')) return true;
  }
  return false;
}

const XXE_HELPER_RE = /^(?:(?:disable|block|prevent|disallow).*?(?:external|entit|dtd|doctype|xxe)|(?:secure|harden).*?(?:factory|parser|xml)|configureSecure\w*)/i;
const XXE_DERIVE_METHODS = new Set(['newDocumentBuilder', 'newSAXParser', 'getXMLReader', 'createXMLStreamReader', 'createXMLEventReader']);
const SAFE_OIS_WORDS = new Set(['filter', 'filtered', 'filtering', 'safe', 'restrict', 'restricted', 'restricting', 'allowlist', 'allowlisted', 'whitelist', 'whitelisted']);
const UNSAFE_OIS_RE = /unsafe|unfilter|unrestrict|insecure|disallow|allow_?(?:all|any|every)|(?:no|without|bypass|skip|disable)_?(?:filter|restrict|allowlist|whitelist)|not_?safe/i;
const isFalseVal = (v) => v === 'false' || v === 'Boolean.FALSE';

function isFilteredOisFactoryRhs(rhs) {
  let hasSafe = false;
  for (const x of rhs) {
    if (x.type !== 'ident') continue;
    if (UNSAFE_OIS_RE.test(x.value)) return false;
    const words = x.value.replace(/([a-z])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toLowerCase().split('_').filter(Boolean);
    if (words.some((w) => SAFE_OIS_WORDS.has(w)) || words.some((w, idx) => w === 'allow' && words[idx + 1] === 'list')) hasSafe = true;
  }
  return hasSafe;
}
function isXxeFeatureHardened(k, v, toks, constStrings) {
  if (/disallow-doctype-decl|DISALLOW_DOCTYPE/i.test(k) && v === 'true') return 'full';
  if (/external-general-entities|EXTERNAL_GENERAL_ENTITIES/i.test(k) && isFalseVal(v)) return 'gen';
  if (/external-parameter-entities|EXTERNAL_PARAMETER_ENTITIES/i.test(k) && isFalseVal(v)) return 'param';
  if (/IS_SUPPORTING_EXTERNAL_ENTITIES|isSupportingExternalEntities|SUPPORT_DTD|supportDTD/i.test(k) && isFalseVal(v)) return 'full';
  return /ACCESS_EXTERNAL_DTD/i.test(k) && evalConstantString(toks, constStrings) === '' ? 'full' : null;
}
function collectDerivedXmlVars(tokens, scopeStart, scopeEnd, varName) {
  const vars = new Set([varName]);
  for (let i = scopeStart + 1; i <= scopeEnd; i += 1) {
    if (tokens[i].value !== '=' || tokens[i - 1].type !== 'ident') continue;
    let end = i + 1;
    while (end <= scopeEnd && tokens[end].value !== ';' && tokens[end].value !== '{') end += 1;
    for (let k = i + 1; k + 2 < end; k += 1) {
      if (tokens[k].type === 'ident' && vars.has(tokens[k].value) && tokens[k + 1].value === '.' && XXE_DERIVE_METHODS.has(tokens[k + 2].value)) { vars.add(tokens[i - 1].value); break; }
    }
  }
  return vars;
}
function hasXxeHardening(tokens, scopeStart, scopeEnd, varName, constStrings, callIdx) {
  if (!varName) {
    for (let i = scopeStart; i < callIdx; i += 1) {
      if (tokens[i].type === 'ident' && XXE_HELPER_RE.test(tokens[i].value) && tokens[i + 1]?.value === '(' && callIdx > i + 1 && callIdx < findMatchingToken(tokens, i + 1, '(', ')')) return true;
    }
    return false;
  }
  const relatedVars = collectDerivedXmlVars(tokens, scopeStart, scopeEnd, varName);
  let disGen = false, disParam = false;
  const hitFeature = (kToks, vToks) => {
    const h = isXxeFeatureHardened(evalConstantString(kToks, constStrings) || kToks.map((x) => x.value).join(''), vToks.map((x) => x.value).join(''), vToks, constStrings);
    if (h === 'full') return true;
    if (h === 'gen') disGen = true; else if (h === 'param') disParam = true;
    return false;
  };
  for (let i = scopeStart; i <= scopeEnd; i += 1) {
    const t = tokens[i];
    if (t.type !== 'ident' || i + 1 > scopeEnd || tokens[i + 1].value !== '(') continue;
    const isMethod = i > scopeStart && tokens[i - 1].value === '.';
    const recv = isMethod && i >= 2 && tokens[i - 2].type === 'ident' ? tokens[i - 2].value : null;
    const closeP = findMatchingToken(tokens, i + 1, '(', ')');
    const args = splitCallArgs(tokens, i + 1, closeP);
    if (t.value === 'setEntityResolver' && isMethod && recv && relatedVars.has(recv)) {
      const b = tokens.slice(i + 1, closeP);
      const hasEmptySrc = b.some((x) => x.value === 'InputSource')
        && b.some((x, k) => (x.value === 'StringReader' && b[k + 1]?.value === '(' && b[k + 2]?.type === 'string' && b[k + 2].value === '')
          || (x.value === 'ByteArrayInputStream' && b.slice(k + 1, k + 8).some((y, m, arr) => y.value === 'byte' && arr[m + 2]?.value === '0')));
      if (hasEmptySrc && !b.some((x, k) => (x.value === 'return' || x.value === '->') && b[k + 1]?.value === 'null')) return true;
      continue;
    }
    if (XXE_HELPER_RE.test(t.value) && ((callIdx > i + 1 && callIdx < closeP) || args.some((a) => a.length === 1 && relatedVars.has(a[0].value)))) return true;
    if (t.value === 'setFeature' && args.length >= 3 && args[0].length === 1 && relatedVars.has(args[0][0].value)) { if (hitFeature(args[1], args[2])) return true; continue; }
    if (isMethod && recv && relatedVars.has(recv) && args.length >= 2 && (t.value === 'setFeature' || t.value === 'setProperty' || t.value === 'setAttribute') && hitFeature(args[0], args[1])) return true;
  }
  return disGen && disParam;
}

function isDomCreationOnly(tokens, callIdx, scopeEnd) {
  const lim = Math.min(scopeEnd, callIdx + 60);
  let hasCreate = false;
  for (let i = callIdx + 1; i < lim; i += 1) {
    if (tokens[i].type === 'ident' && tokens[i - 1].value === '.' && tokens[i + 1].value === '(') {
      if (tokens[i].value === 'parse') return false;
      if (tokens[i].value === 'newDocument' || tokens[i].value === 'getDOMImplementation') hasCreate = true;
    }
  }
  return hasCreate;
}

function hasResolveClassInRange(tokens, start, end) {
  for (let i = start; i <= end - 1; i += 1) {
    if (tokens[i].type === 'ident' && tokens[i].value === 'resolveClass' && tokens[i + 1].value === '(') return true;
  }
  return false;
}

function hasObjectInputFilterBefore(tokens, scopeStart, callIdx, varName) {
  for (let i = scopeStart; i < callIdx; i += 1) {
    const t = tokens[i];
    if (t.type !== 'ident' || i === scopeStart || tokens[i - 1].value !== '.') continue;
    if ((t.value !== 'setObjectInputFilter' && t.value !== 'setSerialFilter') || i + 1 >= callIdx || tokens[i + 1].value !== '(') continue;
    if (t.value === 'setObjectInputFilter' && varName) {
      const recv = i >= 2 && tokens[i - 2].type === 'ident' ? tokens[i - 2].value : null;
      if (recv && recv !== varName) continue;
    }
    const args = splitCallArgs(tokens, i + 1, findMatchingToken(tokens, i + 1, '(', ')'));
    if (args.length >= 1 && !(args[0].length === 1 && args[0][0].value === 'null')) return true;
  }
  return false;
}

function hasStartsWithGuardBefore(tokens, scopeStart, callIdx, varName) {
  for (let i = scopeStart; i < callIdx - 2; i += 1) {
    if (tokens[i].type === 'ident' && tokens[i].value === varName && tokens[i + 1].value === '.'
      && tokens[i + 2].value === 'startsWith' && tokens[i + 3] && tokens[i + 3].value === '(') return true;
  }
  return false;
}

function emitFinding(findings, ruleId, filePath, line, message, suggestion) {
  const meta = RULE_MAP[ruleId];
  findings.push({ ruleId, rule: ruleId, cwe: meta.cwe, status: meta.status, severity: meta.severity, file: filePath, line, message, suggestion });
}

function checkPathSinkArg(tokens, scopeStart, callIdx, argTokens, state, filePath, findings, sinkLabel) {
  if (!argTokens || argTokens.length === 0) return;
  if (isDynamicPathCtor(argTokens, state.constStrings)) {
    emitFinding(findings, 'java-path-traversal', filePath, argTokens[0].line,
      `Dynamic path expression passed directly to ${sinkLabel} without normalize() and startsWith() containment check`,
      'Resolve and normalize the path, then verify normalizedPath.startsWith(baseDir) before performing file I/O.');
    return;
  }
  const head = argTokens[0];
  if (head.type === 'ident' && state.pathVars.has(head.value)) {
    const info = state.pathVars.get(head.value);
    if (!(info.normalized || exprHasNormalize(argTokens)) || !hasStartsWithGuardBefore(tokens, scopeStart, callIdx, head.value)) {
      emitFinding(findings, 'java-path-traversal', filePath, head.line,
        `Path variable '${head.value}' reaches ${sinkLabel} without both normalize() and startsWith() containment verification`,
        'Call path.normalize() and assert path.startsWith(baseDir) before file I/O.');
    }
  }
}

function handleAssignment(tokens, i, scopeStart, scopeEnd, state) {
  const t = tokens[i], lhs = tokens[i - 1].value;
  const declType = i >= scopeStart + 2 && tokens[i - 2].type === 'ident' && !JAVA_MODIFIERS.has(tokens[i - 2].value) ? tokens[i - 2].value : '';
  let end = i + 1, pDepth = 0, bDepth = 0;
  while (end <= scopeEnd) {
    const v = tokens[end].value;
    if (v === '(') pDepth += 1; else if (v === ')' && pDepth > 0) pDepth -= 1;
    else if (v === '{') bDepth += 1; else if (v === '}' && bDepth > 0) bDepth -= 1;
    else if ((v === ';' || (v === ')' && pDepth === 0)) && bDepth === 0) break;
    end += 1;
  }
  const rhs = tokens.slice(i + 1, end);

  if (declType === 'ByteArrayOutputStream' || rhs.some((x) => x.value === 'ByteArrayOutputStream')) state.baosVars.add(lhs);
  if (rhs.some((x) => x.value === 'ByteArrayInputStream') && rhs.some((x) => x.type === 'ident' && state.baosVars.has(x.value))) state.localBaisVars.add(lhs);
  const isNewOis = rhs.some((x, idx) => x.value === 'new' && rhs.slice(idx + 1, idx + 8).some((y) => y.value === 'ObjectInputStream'));
  if ((declType === 'ObjectInputStream' || isNewOis) && (isNewOis || !isFilteredOisFactoryRhs(rhs))) {
    state.oisVars.add(lhs);
    if (hasResolveClassInRange(tokens, i + 1, Math.min(end, scopeEnd)) || rhs.some((x) => x.type === 'ident' && (state.localBaisVars.has(x.value) || state.baosVars.has(x.value)))) state.oisSafeAnon.add(lhs);
  }
  if (declType === 'ProcessBuilder' || (rhs[0] && rhs[0].value === 'new' && rhs[1] && rhs[1].value === 'ProcessBuilder')) state.processBuilderVars.add(lhs);
  if (declType === 'Runtime' || (rhs.length >= 4 && rhs[0].value === 'Runtime' && rhs[2].value === 'getRuntime')) state.runtimeVars.add(lhs);

  if (t.value === '+=') {
    const prevConst = state.constStrings.get(lhs), rhsConst = evalConstantString(rhs, state.constStrings);
    if (prevConst !== undefined && rhsConst !== null) state.constStrings.set(lhs, prevConst + rhsConst);
    else if ((prevConst && SQL_KEYWORD_RE.test(prevConst)) || state.taintedSql.has(lhs) || (rhsConst ? SQL_KEYWORD_RE.test(rhsConst) : isSqlDynamicExpr(rhs, state))) {
      state.taintedSql.add(lhs); state.constStrings.delete(lhs);
    }
  } else {
    const cVal = evalConstantString(rhs, state.constStrings);
    if (cVal !== null || isConstantTernary(rhs, state.constStrings)) { state.constStrings.set(lhs, cVal !== null ? cVal : ''); state.taintedSql.delete(lhs); }
    else {
      state.constStrings.delete(lhs);
      if (isSqlDynamicExpr(rhs, state)) state.taintedSql.add(lhs);
      if (rhs.length >= 4 && rhs[0].value === 'new' && rhs[1].value === 'StringBuilder' && rhs[2].value === '(') {
        const sbArgs = splitCallArgs(rhs, 2, findMatchingToken(rhs, 2, '(', ')'));
        if (sbArgs.length === 0) state.constStrings.set(lhs, '');
        else if (sbArgs.length === 1) {
          const initStr = evalConstantString(sbArgs[0], state.constStrings);
          if (initStr !== null) state.constStrings.set(lhs, initStr);
          else if (isSqlDynamicExpr(sbArgs[0], state)) state.taintedSql.add(lhs);
        }
      }
    }
  }
  if (isDynamicPathCtor(rhs, state.constStrings)) state.pathVars.set(lhs, { normalized: exprHasNormalize(rhs) });
  else if (rhs[0] && rhs[0].type === 'ident' && state.pathVars.has(rhs[0].value)) state.pathVars.set(lhs, { normalized: state.pathVars.get(rhs[0].value).normalized || exprHasNormalize(rhs) });
}

function analyzeMethodScope(tokens, scopeStart, scopeEnd, classInfo, filePath, findings) {
  if (!tokens.length || scopeStart > scopeEnd) return;
  const state = {
    constStrings: new Map(classInfo.constants), taintedSql: new Set(), runtimeVars: new Set(), processBuilderVars: new Set(),
    oisVars: new Set(), oisSafeAnon: new Set(), baosVars: new Set(), localBaisVars: new Set(), pathVars: new Map(),
  };
  const methodName = enclosingMethodName(tokens, scopeStart);
  const paramToks = getHeaderParamTokens(tokens, scopeStart);
  for (let p = 0; p < paramToks.length - 1; p += 1) {
    if (paramToks[p].type === 'ident' && paramToks[p].value === 'ObjectInputStream' && paramToks[p + 1].type === 'ident') state.oisVars.add(paramToks[p + 1].value);
  }

  for (let i = scopeStart; i <= scopeEnd; i += 1) {
    const t = tokens[i];
    if ((t.value === '=' || t.value === '+=') && i > scopeStart && tokens[i - 1].type === 'ident') {
      handleAssignment(tokens, i, scopeStart, scopeEnd, state);
      continue;
    }
    if (t.type === 'ident' && t.value === 'append' && i >= scopeStart + 2 && tokens[i - 1].value === '.'
      && tokens[i - 2].type === 'ident' && i + 1 <= scopeEnd && tokens[i + 1].value === '(') {
      const recv = tokens[i - 2].value;
      const args = splitCallArgs(tokens, i + 1, findMatchingToken(tokens, i + 1, '(', ')'));
      if (args.length === 1 && !isPureConstantExpr(args[0], state.constStrings)) {
        const prevConst = state.constStrings.get(recv);
        if ((prevConst && SQL_KEYWORD_RE.test(prevConst)) || state.taintedSql.has(recv)) {
          state.taintedSql.add(recv);
          state.constStrings.delete(recv);
        }
      }
      continue;
    }
    if (t.type === 'ident' && t.value === 'new' && i + 2 <= scopeEnd && tokens[i + 1].type === 'ident' && tokens[i + 2].value === '(') {
      const ctor = tokens[i + 1].value;
      const args = splitCallArgs(tokens, i + 2, findMatchingToken(tokens, i + 2, '(', ')'));
      if (ctor === 'ProcessBuilder' && isShellCmdInjection(extractProcessBuilderArgs(args), state.constStrings)) {
        emitFinding(findings, 'java-command-injection', filePath, t.line,
          'ProcessBuilder invokes a shell interpreter with a non-literal command expression',
          'Pass executable and arguments as separate ProcessBuilder arguments without invoking sh/bash/cmd.');
      } else if (FILE_IO_CTORS.has(ctor) && args.length >= 1) {
        checkPathSinkArg(tokens, scopeStart, i, args[0], state, filePath, findings, `new ${ctor}(...)`);
      }
      continue;
    }
    if (t.type !== 'ident' || i === scopeStart || tokens[i - 1].value !== '.' || i + 1 > scopeEnd || tokens[i + 1].value !== '(') continue;

    const method = t.value;
    const recv = i >= scopeStart + 2 && tokens[i - 2].type === 'ident' ? tokens[i - 2].value : '';
    const args = splitCallArgs(tokens, i + 1, findMatchingToken(tokens, i + 1, '(', ')'));

    if ((SQL_SINK_METHODS.has(method) || (/jdbc/i.test(recv) && JDBC_SINK_METHODS.has(method))) && args.length >= 1 && isSqlDynamicExpr(args[0], state)) {
      emitFinding(findings, 'java-sql-injection', filePath, t.line, `Dynamic SQL expression passed to .${method}() without parameterization`, 'Use PreparedStatement with ? placeholders instead of concatenation or String.format.');
    }
    if (method === 'exec' && args.length >= 1) {
      const isRuntimeCall = state.runtimeVars.has(recv) || (i >= scopeStart + 5 && tokens[i - 2].value === ')' && tokens[i - 4].value === 'getRuntime');
      if (isRuntimeCall && !isPureConstantExpr(args[0], state.constStrings)) {
        emitFinding(findings, 'java-command-injection', filePath, t.line, 'Non-literal command expression passed to Runtime.exec()', 'Use ProcessBuilder with fixed executable and explicit argument list.');
      }
    } else if (method === 'command' && state.processBuilderVars.has(recv) && isShellCmdInjection(extractProcessBuilderArgs(args), state.constStrings)) {
      emitFinding(findings, 'java-command-injection', filePath, t.line, 'ProcessBuilder.command() invokes a shell interpreter with a non-literal command expression', 'Pass executable and arguments directly to ProcessBuilder without a shell wrapper.');
    }
    if (XXE_FACTORIES.has(recv) && XXE_CTORS.has(method)) {
      const assignedVar = findAssignedVarBefore(tokens, i - 2, scopeStart);
      if (recv === 'DocumentBuilderFactory' && isDomCreationOnly(tokens, i, scopeEnd)) continue;
      if (!hasXxeHardening(tokens, scopeStart, scopeEnd, assignedVar || null, state.constStrings, i)) {
        emitFinding(findings, 'java-xxe-unsafe-parser', filePath, t.line, `${recv}.${method}() created without disallow-doctype-decl or external entity hardening`, 'Disable DOCTYPE declarations or external entities on the XML parser factory.');
      }
    }
    if (method === 'readObject' && methodName !== 'readObjectOverride') {
      const isInlineOis = i >= scopeStart + 4 && tokens[i - 2].value === ')' && tokens.slice(Math.max(scopeStart, i - 12), i).some((x) => x.value === 'ObjectInputStream');
      if ((state.oisVars.has(recv) || isInlineOis) && !(recv && state.oisSafeAnon.has(recv)) && !classInfo.hasResolveClass && !hasObjectInputFilterBefore(tokens, scopeStart, i, recv || null)) {
        emitFinding(findings, 'java-unsafe-deserialization', filePath, t.line, 'ObjectInputStream.readObject() invoked without ObjectInputFilter or resolveClass() allowlist', 'Configure ois.setObjectInputFilter(...) with an explicit class allowlist before calling readObject().');
      }
    }
    if (recv === 'Files' && FILES_IO_PREFIXES.some((p) => method.startsWith(p)) && args.length >= 1) {
      checkPathSinkArg(tokens, scopeStart, i, args[0], state, filePath, findings, `Files.${method}(...)`);
    }
  }
}

function scanJavaSource(source, filePath = 'Main.java') {
  const tokens = tokenizeJava(source);
  const { scopes, enclosing } = buildBraceScopes(tokens);
  const findings = [];
  const analyzedRanges = new Set();
  const classCache = new Map();

  if (scopes.length === 0) {
    if (tokens.length > 0) analyzeMethodScope(tokens, 0, tokens.length - 1, { constants: new Map(), hasResolveClass: false }, filePath, findings);
  } else {
    for (let i = 0; i < tokens.length; i += 1) {
      if (enclosing[i] < 0 || scopes[enclosing[i]].kind === 'type') continue;
      const m = getMethodScope(scopes, enclosing, i, tokens.length);
      const key = `${m.start}:${m.end}`;
      if (analyzedRanges.has(key)) { i = m.end; continue; }
      analyzedRanges.add(key);
      analyzeMethodScope(tokens, m.start, m.end, collectClassInfo(tokens, scopes, enclosing, m.classScope, classCache), filePath, findings);
      i = m.end;
    }
  }
  return { status: findings.length > 0 ? 'BLOCKED' : 'PASSED', ok: findings.length === 0, file: filePath, findings, stats: { tokens: tokens.length, scopes: analyzedRanges.size } };
}

function readJavaFileAtomic(absPath, relPath, rootReal, maxBytes) {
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

function scanJavaDirectory(rootDir, opts = {}) {
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_MAX_BYTES;
  let rootReal;
  let rootFd;
  try {
    rootReal = fs.realpathSync(rootDir);
    rootFd = fs.openSync(rootReal, fs.constants.O_RDONLY);
    if (!fs.fstatSync(rootFd).isDirectory()) {
      return { status: 'NOT CHECKED', ok: false, rootDir: rootReal, filesScanned: 0, findings: [], notChecked: [{ path: '.', reason: 'root is not a directory' }] };
    }
  } catch (err) {
    return { status: 'NOT CHECKED', ok: false, rootDir: String(rootDir || ''), filesScanned: 0, findings: [], notChecked: [{ path: '.', reason: `root inaccessible: ${(err && err.code) || 'ERR_ROOT'}` }] };
  } finally {
    if (rootFd !== undefined) { try { fs.closeSync(rootFd); } catch (closeErr) { void closeErr; } }
  }

  const findings = [];
  const notChecked = [];
  let filesScanned = 0;

  const walk = (dir, ancestors) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch (err) {
      notChecked.push({ path: ancestors.join('/') || '.', reason: `readdir failed: ${(err && err.code) || 'ERR_READDIR'}` });
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = [...ancestors, entry.name].join('/');
      if (entry.isSymbolicLink()) {
        const r = entry.name.endsWith('.java') ? readJavaFileAtomic(full, rel, rootReal, maxBytes) : null;
        notChecked.push((r && r.notChecked) || { path: rel, reason: 'symlink rejected (O_NOFOLLOW)' });
        continue;
      }
      if (entry.isDirectory()) {
        if (isExcludedDirAt(ancestors, entry.name)) continue;
        let subReal;
        try { subReal = fs.realpathSync(full); } catch (err) { notChecked.push({ path: rel, reason: `realpath failed: ${(err && err.code) || 'ERR_REALPATH'}` }); continue; }
        if (subReal !== rootReal && !subReal.startsWith(rootReal + path.sep)) { notChecked.push({ path: rel, reason: 'directory escapes scan root' }); continue; }
        walk(full, [...ancestors, entry.name]);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.java')) continue;
      const readRes = readJavaFileAtomic(full, rel, rootReal, maxBytes);
      if (!readRes.ok) { notChecked.push(readRes.notChecked); continue; }
      filesScanned += 1;
      for (const f of scanJavaSource(readRes.content, rel).findings) findings.push(f);
    }
  };

  walk(rootReal, []);
  const status = findings.length > 0 ? 'BLOCKED' : (filesScanned === 0 && notChecked.length > 0 ? 'NOT CHECKED' : 'PASSED');
  return { status, ok: findings.length === 0, rootDir: rootReal, filesScanned, findings, notChecked };
}

module.exports = { tokenizeJava, scanJavaSource, scanJavaDirectory, JAVA_PROVER_RULES };
