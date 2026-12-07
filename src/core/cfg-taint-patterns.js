'use strict';

/**
 * Generalizable AST Security Pattern Provers for JS/TS (`cfg-taint-patterns.js`).
 *
 * Pure ESTree AST analyses (zero regex heuristics over raw source text):
 *   1. Structural redirect sanitizer recognition (leading-slash/scheme stripping).
 *   2. Prototype pollution prover (multi-level dynamic property traversal + write
 *      or recursive deep-merge without complete `__proto__` + `constructor`/`prototype`
 *      or own-property/helper guard).
 *   3. Server-side HTML response XSS prover (`<a href>` with unvalidated URL scheme).
 */

const { ALL_SINKS, cloneEnv, joinEnvs, extractBindingNames, nodeLine, memberPath } = require('./cfg-taint-domain');
const { anyOperandFromRequest, fromRequest } = require('./cfg-taint-request-origin');

const LOOP_TYPES = new Set([
  'ForStatement', 'WhileStatement', 'DoWhileStatement', 'ForInStatement', 'ForOfStatement',
]);
const FN_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const GUARD_HELPER_RE = /(?:proto|constructor|safekey|validkey|allowedkey|forbidden|disallow|unsafe|blockkey|denykey|sanitizekey|cleanprop|isbadkey)/i;
// A value that opens with `#` is a same-page fragment: whatever follows cannot name a scheme or a host.
const SAFE_PATH_PREFIX_RE = /^(?:https?:\/\/|\/[^/\\]|#)/;

function walkAst(root, visitor, skipNestedFns = false, isRoot = true) {
  if (!root || typeof root !== 'object') return;
  const stack = [{ node: root, root: isRoot }];
  let visited = 0;
  while (stack.length > 0 && visited < 100000) {
    const { node, root: atRoot } = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (!atRoot && skipNestedFns && FN_TYPES.has(node.type)) continue;
    visited += 1;
    if (visitor(node) === false) continue;
    const keys = Object.keys(node);
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const key = keys[i];
      if (key === 'loc' || key === 'range') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (let j = val.length - 1; j >= 0; j -= 1) if (val[j] && typeof val[j] === 'object') stack.push({ node: val[j], root: false });
      } else if (val && typeof val === 'object' && val.type) stack.push({ node: val, root: false });
    }
  }
}

function isLeadingSlashReplaceExpr(expr) {
  if (!expr || expr.type !== 'CallExpression' || !expr.callee || expr.callee.type !== 'MemberExpression') return false;
  const prop = expr.callee.property && expr.callee.property.name;
  if (prop !== 'replace' && prop !== 'replaceAll') return false;
  const args = expr.arguments || [];
  if (args.length < 2) return false;
  const a0 = args[0];
  if (a0 && a0.type === 'Literal' && a0.regex && typeof a0.regex.pattern === 'string') {
    const pat = a0.regex.pattern;
    if (/^\^(?:\\s\*)?(?:\\\/|\[[^\]]*\\\/[^\]]*\])(?:\+|\*|\{2,\})/.test(pat)) return true;
    if (/^\^(?:\\\/|\/){2,}/.test(pat)) return true;
  }
  if (a0 && a0.type === 'Literal' && a0.value === '//') return true;
  return false;
}

function bodyStripsLeadingSlashes(fnNode) {
  let hasReplace = false;
  let hasLoopSlashCheck = false;
  let hasSlice = false;
  walkAst(fnNode.body, (n) => {
    if (isLeadingSlashReplaceExpr(n)) { hasReplace = true; return false; }
    if (n.type === 'BinaryExpression' && (n.operator === '===' || n.operator === '==' || n.operator === '!==' || n.operator === '!=')) {
      const lit = n.left && n.left.type === 'Literal' ? n.left : (n.right && n.right.type === 'Literal' ? n.right : null);
      if (lit && (lit.value === '/' || lit.value === 47 || lit.value === 0x2f)) hasLoopSlashCheck = true;
    }
    if (n.type === 'CallExpression' && n.callee && n.callee.type === 'MemberExpression') {
      const p = n.callee.property && n.callee.property.name;
      if (p === 'slice' || p === 'substr' || p === 'substring') hasSlice = true;
    }
    return true;
  }, true);
  return hasReplace || (hasLoopSlashCheck && hasSlice);
}

function collectStructuralRedirectSanitizers(namedFns) {
  const out = new Set();
  for (const [name, info] of namedFns) {
    if (info && info.node && bodyStripsLeadingSlashes(info.node)) out.add(name);
  }
  return out;
}

function collectLoopCounters(loopNode) {
  const counters = new Set();
  if (loopNode.type === 'ForStatement' && loopNode.init) {
    if (loopNode.init.type === 'VariableDeclaration') {
      for (const d of loopNode.init.declarations || []) {
        if (d.id && d.id.type === 'Identifier' && d.init && d.init.type === 'Literal' && typeof d.init.value === 'number') {
          counters.add(d.id.name);
        }
      }
    } else if (loopNode.init.type === 'AssignmentExpression' && loopNode.init.left && loopNode.init.left.type === 'Identifier'
      && loopNode.init.right && loopNode.init.right.type === 'Literal' && typeof loopNode.init.right.value === 'number') {
      counters.add(loopNode.init.left.name);
    }
  }
  return counters;
}

function stmtExitsControlFlow(stmt) {
  if (!stmt) return false;
  if (stmt.type === 'ReturnStatement' || stmt.type === 'ThrowStatement' || stmt.type === 'ContinueStatement' || stmt.type === 'BreakStatement') return true;
  if (stmt.type === 'BlockStatement') return (stmt.body || []).some((s) => stmtExitsControlFlow(s));
  return false;
}

function collectProtoGuardEvidence(node, namedFns, seen = new Set()) {
  const ev = { proto: false, ctorOrPrototype: false, hasOwn: false, externalGuard: false, objectProtoCheck: false };
  walkAst(node, (n) => {
    if (n.type === 'Literal' && typeof n.value === 'string') {
      if (n.value === '__proto__') ev.proto = true;
      else if (n.value === 'constructor' || n.value === 'prototype') ev.ctorOrPrototype = true;
    } else if (n.type === 'Literal' && n.regex && typeof n.regex.pattern === 'string') {
      if (n.regex.pattern.includes('__proto__')) ev.proto = true;
      if (n.regex.pattern.includes('constructor') || n.regex.pattern.includes('prototype')) ev.ctorOrPrototype = true;
    } else if (n.type === 'MemberExpression' && !n.computed && n.object && n.object.type === 'Identifier'
        && n.object.name === 'Object' && n.property && n.property.name === 'prototype') {
      ev.objectProtoCheck = true;
    } else if (n.type === 'CallExpression') {
      const cp = memberPath(n.callee) || '';
      const short = cp.split('.').pop() || '';
      if (short === 'hasOwnProperty' || cp === 'Object.hasOwn') ev.hasOwn = true;
      if (namedFns && namedFns.has(short) && !seen.has(short)) {
        seen.add(short);
        const sub = collectProtoGuardEvidence(namedFns.get(short).node.body, namedFns, seen);
        if (sub.proto) ev.proto = true;
        if (sub.ctorOrPrototype) ev.ctorOrPrototype = true;
        if (sub.hasOwn) ev.hasOwn = true;
        if (sub.objectProtoCheck) ev.objectProtoCheck = true;
      }
    } else if (n.type === 'IfStatement' && stmtExitsControlFlow(n.consequent)) {
      const test = n.test && n.test.type === 'UnaryExpression' && n.test.operator === '!' ? n.test.argument : n.test;
      if (test && test.type === 'CallExpression') {
        const cp = memberPath(test.callee) || '';
        const short = cp.split('.').pop() || '';
        if ((!namedFns || !namedFns.has(short)) && GUARD_HELPER_RE.test(short)) {
          ev.externalGuard = true;
        }
      }
    }
    return true;
  }, true);
  return ev;
}

function isObjectCreateNull(expr) {
  if (!expr || expr.type !== 'CallExpression') return false;
  if (memberPath(expr.callee) !== 'Object.create') return false;
  return Boolean(expr.arguments && expr.arguments[0] && expr.arguments[0].type === 'Literal' && expr.arguments[0].value === null);
}

function extractSteppedMember(rhs, targetObjName, counters) {
  if (!rhs) return null;
  if (rhs.type === 'MemberExpression' && rhs.computed && rhs.object && rhs.object.type === 'Identifier'
      && rhs.object.name === targetObjName && rhs.property && rhs.property.type !== 'Literal') {
    if (rhs.property.type === 'Identifier' && counters && counters.has(rhs.property.name)) return null;
    return rhs.property.type === 'Identifier' ? rhs.property.name : 'key';
  }
  if (rhs.type === 'LogicalExpression' && (rhs.operator === '||' || rhs.operator === '??')) {
    return extractSteppedMember(rhs.left, targetObjName, counters);
  }
  if (rhs.type === 'AssignmentExpression' && rhs.operator === '=') {
    return extractSteppedMember(rhs.left, targetObjName, counters);
  }
  return null;
}

/** The key expression `extractSteppedMember` matched. */
function steppedKeyNode(rhs) {
  if (rhs.type === 'LogicalExpression') return steppedKeyNode(rhs.left);
  if (rhs.type === 'AssignmentExpression') return steppedKeyNode(rhs.left);
  return rhs.property;
}

function collectLoopStepsAndWrites(rootNode, counters, loopSteppedObjs, computedWrites) {
  walkAst(rootNode, (inner) => {
    if (inner.type === 'AssignmentExpression' && inner.operator === '=' && inner.left && inner.left.type === 'Identifier') {
      const kn = extractSteppedMember(inner.right, inner.left.name, counters);
      if (kn) loopSteppedObjs.set(inner.left.name, { keyName: kn, line: nodeLine(inner), key: steppedKeyNode(inner.right) });
    }
    if (inner.type === 'AssignmentExpression' && inner.left && inner.left.type === 'MemberExpression'
        && inner.left.computed && inner.left.object && inner.left.object.type === 'Identifier'
        && inner.left.property && inner.left.property.type !== 'Literal') {
      const objName = inner.left.object.name;
      const kn = inner.left.property.type === 'Identifier' ? inner.left.property.name : 'key';
      if (!computedWrites.has(objName)) computedWrites.set(objName, []);
      computedWrites.get(objName).push({ keyName: kn, line: nodeLine(inner), key: inner.left.property });
    }
    return true;
  }, true);
}

function inspectBodyProtoPollution(bodyNode, fnName, namedFns, findings, program) {
  if (!bodyNode) return;
  const nullProtoVars = new Set();
  const loopSteppedObjs = new Map();
  const computedWrites = new Map();
  let hasForInOrKeysLoop = false;
  let hasRecursiveCall = false;

  walkAst(bodyNode, (n) => {
    if (n.type === 'VariableDeclaration') {
      for (const d of n.declarations || []) {
        if (d.id && d.id.type === 'Identifier' && isObjectCreateNull(d.init)) nullProtoVars.add(d.id.name);
      }
    }
    if (fnName && n.type === 'CallExpression' && n.callee && n.callee.type === 'Identifier' && n.callee.name === fnName) {
      hasRecursiveCall = true;
    }
    if (LOOP_TYPES.has(n.type)) {
      if (n.type === 'ForInStatement') hasForInOrKeysLoop = true;
      collectLoopStepsAndWrites(n.body, collectLoopCounters(n), loopSteppedObjs, computedWrites);
    }
    if (n.type === 'CallExpression' && n.callee && n.callee.type === 'MemberExpression' && !n.callee.computed
        && n.callee.property && (n.callee.property.name === 'forEach' || n.callee.property.name === 'reduce')
        && n.arguments && n.arguments[0] && FN_TYPES.has(n.arguments[0].type)) {
      collectLoopStepsAndWrites(n.arguments[0].body, null, loopSteppedObjs, computedWrites);
    }
    if (n.type === 'AssignmentExpression' && n.left && n.left.type === 'MemberExpression'
        && n.left.computed && n.left.object && n.left.object.type === 'Identifier'
        && n.left.property && n.left.property.type !== 'Literal') {
      const objName = n.left.object.name;
      const kn = n.left.property.type === 'Identifier' ? n.left.property.name : 'key';
      if (!computedWrites.has(objName)) computedWrites.set(objName, []);
      computedWrites.get(objName).push({ keyName: kn, line: nodeLine(n), key: n.left.property });
    }
    return true;
  }, true);

  const suspects = [];
  for (const [objName, step] of loopSteppedObjs) {
    const writes = computedWrites.get(objName);
    if (nullProtoVars.has(objName) || !writes || writes.length === 0) continue;
    suspects.push({ objName, keyName: step.keyName, stepLine: step.line, writeLine: writes[writes.length - 1].line, keys: [step.key, ...writes.map((w) => w.key)] });
  }
  if (suspects.length === 0 && hasRecursiveCall && hasForInOrKeysLoop) {
    for (const [objName, writes] of computedWrites) {
      if (nullProtoVars.has(objName) || writes.length === 0) continue;
      suspects.push({ objName, keyName: writes[0].keyName, stepLine: writes[0].line, writeLine: writes[0].line, keys: writes.map((w) => w.key) });
    }
  }
  if (suspects.length === 0) return;

  const ev = collectProtoGuardEvidence(bodyNode, namedFns);
  const fullyGuarded = (ev.proto && ev.ctorOrPrototype) || ev.hasOwn || ev.externalGuard || ev.objectProtoCheck;
  if (fullyGuarded) return;
  // The first shape, as ever; plus the first one whose key traces to a request when that is another line.
  const isProven = (s) => s.keys.some((k) => fromRequest(k, program));
  const provenOne = suspects.find(isProven);
  for (const s of provenOne && provenOne.writeLine !== suspects[0].writeLine ? [suspects[0], provenOne] : [suspects[0]]) {
    findings.push({
      sink: 'prototype-pollution',
      line: s.writeLine,
      source: 'dynamic-property-path',
      sourceLine: s.stepLine,
      path: [s.keyName, `${s.objName}[${s.keyName}]`],
      structural: true,
      proven: isProven(s) || s === provenOne,
    });
  }
}

const HREF_OPEN_RE = /<a\s+[^>]*href\s*=\s*["'][^"']*$/i;
const CONSTANT_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

/** The text just before a value slot ends an open `<a href="`, with no safe scheme/path prefix yet. */
function opensUnsafeHref(text) {
  if (!HREF_OPEN_RE.test(text)) return false;
  const m = /href\s*=\s*["']([^"']*)$/i.exec(text);
  return !(m && SAFE_PATH_PREFIX_RE.test(m[1]));
}

/**
 * A URL built only from literals, SCREAMING_CASE constants and `process.env` config is
 * chosen by the server, never by a request: the scheme cannot be attacker-controlled.
 * A call counts only when it has arguments and every one is itself constant.
 */
function isServerConstantUrl(n) {
  if (!n) return false;
  switch (n.type) {
    case 'Literal': return true;
    case 'Identifier': return CONSTANT_NAME_RE.test(n.name);
    case 'MemberExpression': return !n.computed && (isServerConstantUrl(n.object) || /^process\.env\./.test(memberPath(n) || ''));
    case 'TemplateLiteral': return (n.expressions || []).every(isServerConstantUrl);
    case 'BinaryExpression': return n.operator === '+' && isServerConstantUrl(n.left) && isServerConstantUrl(n.right);
    case 'CallExpression': return (n.arguments || []).length > 0 && (n.arguments || []).every(isServerConstantUrl);
    default: return false;
  }
}

function plusEdge(n, side) {
  let cur = n;
  while (cur && cur.type === 'BinaryExpression' && cur.operator === '+') cur = cur[side];
  return cur;
}

function trailingText(n) {
  if (!n) return null;
  if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
  if (n.type === 'TemplateLiteral' && !(n.expressions || []).length && n.quasis[0]) return n.quasis[0].value.cooked ?? n.quasis[0].value.raw ?? '';
  return null;
}

/** The value slots right after an open `<a href="` that hold something the server did not fix. */
function unsafeHrefSlots(expr) {
  const slots = [];
  const take = (slot) => { if (!isServerConstantUrl(slot)) slots.push(slot); };
  walkAst(expr, (n) => {
    if (n.type === 'TemplateLiteral') {
      (n.expressions || []).forEach((e, i) => {
        const q = n.quasis[i] && n.quasis[i].value;
        if (q && opensUnsafeHref(q.cooked ?? q.raw ?? '')) take(e);
      });
    } else if (n.type === 'BinaryExpression' && n.operator === '+') {
      const text = trailingText(plusEdge(n.left, 'right'));
      if (text !== null && opensUnsafeHref(text)) take(plusEdge(n.right, 'left'));
    }
    return true;
  }, true);
  return slots;
}

function fnValidatesUrlScheme(fnNode) {
  let validated = false;
  let hasUrlFormat = false;
  let hasPathnameAssign = false;
  walkAst(fnNode.body, (n) => {
    if (n.type === 'Literal' && typeof n.value === 'string' && /^(?:javascript:|https?:|data:)$/i.test(n.value)) validated = true;
    if (n.type === 'Literal' && n.regex && /(?:https\?:|javascript:|\\\/\\\+)/i.test(n.regex.pattern)) validated = true;
    if (n.type === 'NewExpression' && memberPath(n.callee) === 'URL') validated = true;
    if (n.type === 'CallExpression' && memberPath(n.callee) === 'url.format') hasUrlFormat = true;
    if (n.type === 'AssignmentExpression' && n.operator === '=' && n.left && n.left.type === 'MemberExpression'
        && !n.left.computed && n.left.property && n.left.property.name === 'pathname') hasPathnameAssign = true;
    return !validated;
  }, false);
  return validated || (hasUrlFormat && hasPathnameAssign);
}

/** The first unsafe href, plus the first one whose value traces to a request when the first does not. */
function findUnsafeHrefs(rootNode, program) {
  const hits = [];
  const done = () => hits.some((h) => h.proven);
  const take = (n, expr) => {
    if (done()) return;
    const slots = unsafeHrefSlots(expr);
    if (slots.length === 0) return;
    const proven = [expr, ...slots].some((e) => anyOperandFromRequest(e, program));
    if (hits.length === 0) hits.push({ line: nodeLine(n), proven });
    else if (proven && hits[0].line === nodeLine(n)) hits[0].proven = true;
    else if (proven) hits.push({ line: nodeLine(n), proven });
  };
  walkAst(rootNode, (n) => {
    if (done()) return false;
    if (n.type === 'AssignmentExpression') take(n, n.right);
    else if (n.type === 'ReturnStatement') take(n, n.argument);
    else if (n.type === 'VariableDeclarator') take(n, n.init);
    else if (n.type === 'ExpressionStatement') take(n, n.expression);
    else if (n.type === 'CallExpression' && /(?:^|\.)(?:send|end|write|html)$/.test(memberPath(n.callee) || '')) {
      for (const a of n.arguments || []) take(n, a);
    }
    return !done();
  }, true);
  return hits;
}

// The href prover matches a shape; it is a proven XSS only when a value spliced into the markup traces to a request source.
function hrefFinding(found, sourceLine, pathTrail) {
  return {
    sink: 'xss', line: found.line, source: 'unvalidated-href-url', sourceLine, path: pathTrail,
    structural: true, proven: found.proven,
  };
}

function analyzeServerHrefXss(program, findings) {
  let hasAnyFn = false;
  walkAst(program, (fnNode) => {
    if (!FN_TYPES.has(fnNode.type) || !fnNode.body) return true;
    hasAnyFn = true;
    const found = findUnsafeHrefs(fnNode.body, program);
    if (found.length && !fnValidatesUrlScheme(fnNode)) for (const h of found) findings.push(hrefFinding(h, nodeLine(fnNode), ['html-response', '<a href>']));
    return true;
  }, false);

  if (!hasAnyFn) {
    const found = findUnsafeHrefs(program, program);
    if (found.length && !fnValidatesUrlScheme({ body: program })) for (const h of found) findings.push(hrefFinding(h, h.line, ['html-body', '<a href>']));
  }
}

function analyzeJsStructuralPatterns(program, namedFns) {
  const findings = [];
  inspectBodyProtoPollution(program, null, namedFns, findings, program);
  walkAst(program, (n) => {
    if (FN_TYPES.has(n.type)) {
      const fnName = (n.id && n.id.name) || null;
      if (n.body && n.body.type === 'BlockStatement') inspectBodyProtoPollution(n.body, fnName, namedFns, findings, program);
    }
    return true;
  }, false);
  analyzeServerHrefXss(program, findings);
  return findings;
}

const ARRAY_MUTATORS = new Set(['push', 'unshift', 'splice', 'fill', 'copyWithin', 'pop', 'shift']);
const isStaticLiteralArrayExpr = (node) => {
  const e = node?.type === 'CallExpression' && memberPath(node.callee) === 'Object.freeze' && node.arguments?.length === 1 ? node.arguments[0] : node;
  return Boolean(e?.type === 'ArrayExpression' && (e.elements || []).every((el) => el && el.type === 'Literal' && (typeof el.value === 'string' || typeof el.value === 'number')));
};
const forkEnv = (env) => Object.assign(cloneEnv(env), { sqlConfigVars: new Set(env.sqlConfigVars || []), staticArrayVars: new Set(env.staticArrayVars || []), urlSourceOf: new Map(env.urlSourceOf || []) });
const mergeEnvs = (a, b) => Object.assign(joinEnvs(a, b), {
  sqlConfigVars: new Set([...(a.sqlConfigVars || [])].filter((k) => b.sqlConfigVars?.has(k))),
  staticArrayVars: new Set([...(a.staticArrayVars || [])].filter((k) => b.staticArrayVars?.has(k))),
  urlSourceOf: new Map([...(a.urlSourceOf || [])].filter(([k, v]) => b.urlSourceOf?.get(k) === v)),
});
function isParameterizedSqlConfigObject(propTaints) {
  let hasSqlText = false;
  for (const { prop, taint } of propTaints) {
    if (prop.type === 'SpreadElement' || (prop.kind && prop.kind !== 'init')) return false;
    const k = !prop.computed && prop.key?.type === 'Identifier' ? prop.key.name : (prop.key?.type === 'Literal' && typeof prop.key.value === 'string' ? prop.key.value : null);
    if (k === 'text' || k === 'sql') { hasSqlText = true; if (taint && !taint.sanitizedFor.has('sql-query')) return false; }
    else if (taint && !/^(?:values|params|bind|replacements|args|parameters)$/.test(k || '')) return false;
  }
  return hasSqlText;
}
function isParameterizedSqlConfigExpr(expr, env, evalFn) {
  if (!expr) return false;
  if (expr.type === 'Identifier') return Boolean(env.sqlConfigVars?.has(expr.name));
  if (expr.type !== 'ObjectExpression') return false;
  const probe = forkEnv(env);
  return isParameterizedSqlConfigObject((expr.properties || []).map((prop) => ({ prop, taint: evalFn(prop.type === 'SpreadElement' ? prop.argument : prop.value, probe) })));
}
function updateBindingMeta(env, idName, rhs, evalFn, clearNames = idName ? [idName] : []) {
  const isSql = Boolean(idName && rhs?.type === 'ObjectExpression' && isParameterizedSqlConfigExpr(rhs, env, evalFn));
  const isArr = Boolean(idName && isStaticLiteralArrayExpr(rhs));
  for (const n of clearNames) { env.sqlConfigVars?.delete(n); env.staticArrayVars?.delete(n); }
  if (isSql) (env.sqlConfigVars || (env.sqlConfigVars = new Set())).add(idName);
  if (isArr) (env.staticArrayVars || (env.staticArrayVars = new Set())).add(idName);
}
function invalidateCallMeta(expr, cp, env) {
  if (expr.callee?.type === 'MemberExpression' && !expr.callee.computed && expr.callee.object?.type === 'Identifier' && ARRAY_MUTATORS.has(expr.callee.property?.name)) env.staticArrayVars?.delete(expr.callee.object.name);
  if (cp === 'Object.assign' && expr.arguments?.[0]?.type === 'Identifier') { env.sqlConfigVars?.delete(expr.arguments[0].name); env.staticArrayVars?.delete(expr.arguments[0].name); }
}
const clearParamMeta = (fnNode, env) => { for (const p of fnNode.params || []) for (const n of extractBindingNames(p)) { env.sqlConfigVars?.delete(n); env.staticArrayVars?.delete(n); } };
function extractAllowlistExitGuard(test, staticArrayVars) {
  if (!test) return null;
  if (test.type === 'LogicalExpression' && test.operator === '&&') {
    const l = extractAllowlistExitGuard(test.left, staticArrayVars); const r = extractAllowlistExitGuard(test.right, staticArrayVars);
    return l && r && l.name === r.name ? l : null;
  }
  if (test.type === 'BinaryExpression' && (test.operator === '!==' || test.operator === '!=')) {
    const neq = (id, lit) => (id?.type === 'Identifier' && lit?.type === 'Literal' && (typeof lit.value === 'string' || (typeof lit.value === 'number' && test.operator === '!==')) ? { name: id.name, sinks: new Set(ALL_SINKS) } : null);
    return neq(test.left, test.right) || neq(test.right, test.left);
  }
  if (test.type === 'BinaryExpression') {
    const isNeg1 = (n) => n?.type === 'UnaryExpression' && n.operator === '-' && n.argument?.type === 'Literal' && n.argument.value === 1;
    const isZero = (n) => n?.type === 'Literal' && n.value === 0;
    const idx = (c) => (c?.type === 'CallExpression' && c.callee?.type === 'MemberExpression' && !c.callee.computed && c.callee.property?.type === 'Identifier' && c.callee.property.name === 'indexOf'
      && (c.arguments || []).length === 1 && c.arguments[0]?.type === 'Identifier'
      && (isStaticLiteralArrayExpr(c.callee.object) || (c.callee.object?.type === 'Identifier' && Boolean(staticArrayVars?.has(c.callee.object.name))))
      ? { name: c.arguments[0].name, sinks: new Set(ALL_SINKS) } : null);
    if (test.operator === '===' || test.operator === '==') return isNeg1(test.right) ? idx(test.left) : (isNeg1(test.left) ? idx(test.right) : null);
    if (test.operator === '<' && isZero(test.right)) return idx(test.left);
    if (test.operator === '>' && isZero(test.left)) return idx(test.right);
  }
  return null;
}

module.exports = { isLeadingSlashReplaceExpr, collectStructuralRedirectSanitizers, analyzeJsStructuralPatterns, isParameterizedSqlConfigObject, isParameterizedSqlConfigExpr, forkEnv, mergeEnvs, updateBindingMeta, invalidateCallMeta, clearParamMeta, extractAllowlistExitGuard };
