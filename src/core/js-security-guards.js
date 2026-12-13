'use strict';

/**
 * Canonical engine rules for JS/TS string-evaluated timers (`security:string-timer`)
 * and dynamic `Function` constructor / multi-hop alias execution (KI #238 item 6).
 *
 * Uses the shared ESTree parser (`env-exfil-parse.js`) and iterative AST walker
 * (`ast-walk.js`) as the primary detector, with a bounded lexical fallback for
 * syntax-incomplete fix snippets. Imported by `src/modules/security.js` and the
 * paid-fix security-regression screen (`website/app/lib/fix-security-regression.js`).
 */

const { walkAst, FN_TYPES } = require('./ast-walk');
const { parseEnvSource, BUDGET_REASONS } = require('./env-exfil-parse');
const { stripStringsAndComments } = require('./source-strip');
const { scanStringTimers: runStringTimerScan, isStringTimerCompilerGap } = require('./string-timer-scan');

const MAX_ALIAS_HOPS = 8;
const SCAN_LIMIT = 4000;
const TIMER_NAMES = new Set(['setTimeout', 'setInterval', 'setImmediate']);
const GLOBAL_OBJECTS = new Set(['globalThis', 'window', 'global', 'self']);
const REQ_ROOTS = new Set(['req', 'request']);
const TIMER_REQ_PROPS = new Set(['query', 'body', 'params']);
const FN_REQ_PROPS = new Set(['query', 'body', 'params', 'headers', 'cookies']);
const SCOPED_TYPES = new Set(['BlockStatement', 'CatchClause', 'ForStatement', 'ForInStatement', 'ForOfStatement', ...FN_TYPES]);

const HAS_TIMER_MENTION = /\b(?:setTimeout|setInterval|setImmediate)\b/;
const HAS_FUNCTION_MENTION = /\bFunction\b/;
const TIMER_FALLBACK_RE = /\b(?:setTimeout|setInterval|setImmediate)\s*\(/g;
const REQ_DATA_FALLBACK_RE = /\b(?:req|request)\.(?:query|body|params|headers|cookies)\b/;
const TIMER_REQ_FALLBACK_RE = /^(?:req|request)\.(?:query|body|params)\b/;
const STR_CONCAT_FALLBACK_RE = /^[\w$.]+\s*\+\s*['"`]/;

const unwrapExpr = (n) => (n && (n.type === 'ChainExpression' || n.type === 'AwaitExpression')
  ? unwrapExpr(n.expression || n.argument)
  : n);

const propNameOf = (member) => {
  if (!member || member.type !== 'MemberExpression') return null;
  if (!member.computed) return member.property && member.property.type === 'Identifier' ? member.property.name : null;
  return member.property && member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
};

const keyNameOf = (node) => {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  return null;
};

function safeParseEstree(text) {
  try {
    return parseEnvSource(text);
  } catch (err) {
    if (err instanceof RangeError) return { ok: false, reason: 'too_deep' };
    return { ok: false, reason: 'parse_error' };
  }
}

function isRequestDataNode(node, propSet) {
  const e = unwrapExpr(node);
  if (!e || e.type !== 'MemberExpression') return false;
  const obj = unwrapExpr(e.object);
  if (obj && obj.type === 'Identifier' && REQ_ROOTS.has(obj.name)) {
    const p = propNameOf(e);
    return Boolean(p && propSet.has(p));
  }
  return isRequestDataNode(e.object, propSet);
}

function exprContainsRequestData(node, propSet) {
  if (!node) return false;
  let found = false;
  walkAst(node, (cur) => {
    if (found) return false;
    if (cur.type === 'MemberExpression' && isRequestDataNode(cur, propSet)) { found = true; return false; }
    return true;
  });
  return found;
}

function timerCalleeName(callee) {
  const c = unwrapExpr(callee);
  if (!c) return null;
  if (c.type === 'Identifier' && TIMER_NAMES.has(c.name)) return c.name;
  if (c.type === 'MemberExpression') {
    const obj = unwrapExpr(c.object);
    const prop = propNameOf(c);
    if (obj && obj.type === 'Identifier' && GLOBAL_OBJECTS.has(obj.name) && prop && TIMER_NAMES.has(prop)) return prop;
  }
  return null;
}

function isDangerousTimerArg(node, lookupString) {
  const e = unwrapExpr(node);
  if (!e) return false;
  if (e.type === 'Literal') return typeof e.value === 'string';
  if (e.type === 'TemplateLiteral') return true;
  if (e.type === 'MemberExpression') return isRequestDataNode(e, TIMER_REQ_PROPS);
  if (e.type === 'Identifier') return Boolean(lookupString && lookupString(e.name));
  if (e.type === 'BinaryExpression' && e.operator === '+') {
    return isDangerousTimerArg(e.left, lookupString) || isDangerousTimerArg(e.right, lookupString);
  }
  if (e.type === 'ConditionalExpression') {
    return isDangerousTimerArg(e.consequent, lookupString) || isDangerousTimerArg(e.alternate, lookupString);
  }
  if (e.type === 'LogicalExpression') {
    // In `a && b`, a truthy string `a` evaluates to `b`, never `a`.
    if (e.operator === '&&') return isDangerousTimerArg(e.right, lookupString);
    return isDangerousTimerArg(e.left, lookupString) || isDangerousTimerArg(e.right, lookupString);
  }
  if (e.type === 'SequenceExpression' && e.expressions.length > 0) {
    return isDangerousTimerArg(e.expressions[e.expressions.length - 1], lookupString);
  }
  return false;
}

function findMatchingParen(masked, openIdx) {
  let depth = 0;
  const end = Math.min(masked.length, openIdx + SCAN_LIMIT);
  for (let i = openIdx; i < end; i += 1) {
    if (masked[i] === '(') depth += 1;
    else if (masked[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

function firstArgFallback(masked, openIdx) {
  const close = findMatchingParen(masked, openIdx);
  const body = close >= 0 ? masked.slice(openIdx + 1, close) : masked.slice(openIdx + 1, Math.min(masked.length, openIdx + SCAN_LIMIT));
  let p = 0; let b = 0; let c = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '(') p += 1; else if (ch === ')') p = Math.max(0, p - 1);
    else if (ch === '[') b += 1; else if (ch === ']') b = Math.max(0, b - 1);
    else if (ch === '{') c += 1; else if (ch === '}') c = Math.max(0, c - 1);
    else if (ch === ',' && p === 0 && b === 0 && c === 0) return body.slice(0, i).trim();
  }
  return body.trim();
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

function bindPatternFalse(pattern, setBinding) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') { setBinding(pattern.name, false); return; }
  if (pattern.type === 'AssignmentPattern') { bindPatternFalse(pattern.left, setBinding); return; }
  if (pattern.type === 'RestElement') { bindPatternFalse(pattern.argument, setBinding); return; }
  if (pattern.type === 'ObjectPattern') {
    for (const p of pattern.properties || []) {
      if (p.type === 'RestElement') bindPatternFalse(p.argument, setBinding);
      else if (p.type === 'Property') bindPatternFalse(p.value, setBinding);
    }
  } else if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements || []) bindPatternFalse(el, setBinding);
  }
}

/**
 * Structured AST scan for string-evaluated timers: returns `{ ok: true, findings }`
 * on parsed input or `{ ok: false, reason, findings: [] }` on parse/budget failure
 * (three-state honesty for `SecurityModule`).
 */
function scanStringTimerSites(text) {
  if (typeof text !== 'string' || !HAS_TIMER_MENTION.test(text)) return { ok: true, findings: [] };
  const parsed = safeParseEstree(text);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, findings: [] };
  const findings = [];
  const scopes = [new Map()];
  const findStr = (name) => {
    for (let i = scopes.length - 1; i >= 0; i -= 1) if (scopes[i].has(name)) return scopes[i].get(name);
    return false;
  };
  const setBinding = (name, val) => scopes[scopes.length - 1].set(name, val);
  const rebind = (name, val) => {
    for (let i = scopes.length - 1; i >= 0; i -= 1) if (scopes[i].has(name)) { scopes[i].set(name, val); return; }
    scopes[0].set(name, val);
  };
  walkAst(parsed.program, (node) => {
    if (node.type === 'FunctionDeclaration' && node.id && node.id.type === 'Identifier') {
      setBinding(node.id.name, false);
    }
    if (SCOPED_TYPES.has(node.type)) {
      scopes.push(new Map());
      if (FN_TYPES.has(node.type)) {
        if (node.id && node.id.type === 'Identifier') setBinding(node.id.name, false);
        for (const p of node.params || []) bindPatternFalse(p, setBinding);
      }
    }
    if (node.type === 'VariableDeclarator' && node.id) {
      if (node.id.type === 'Identifier') {
        setBinding(node.id.name, Boolean(node.init && isDangerousTimerArg(node.init, findStr)));
      } else {
        bindPatternFalse(node.id, setBinding);
      }
    } else if (node.type === 'AssignmentExpression' && node.left && node.left.type === 'Identifier') {
      rebind(node.left.name, isDangerousTimerArg(node.right, findStr));
    } else if (node.type === 'CallExpression' && node.arguments.length > 0) {
      const callee = timerCalleeName(node.callee);
      if (callee && isDangerousTimerArg(node.arguments[0], findStr)) {
        findings.push({ callee, line: (node.loc && node.loc.start && node.loc.start.line) || 1 });
      }
    }
  }, {
    leave: (node) => { if (SCOPED_TYPES.has(node.type)) scopes.pop(); },
  });
  return { ok: true, findings };
}

/**
 * Find every `setTimeout` / `setInterval` / `setImmediate` call whose callback
 * argument is a string literal, template literal, string concatenation, or
 * request data (evaluated like `eval`). AST-backed; lexical fallback only on
 * unparseable snippets unless `opts.astOnly` is true.
 */
function stringTimerFindings(text, opts = {}) {
  if (typeof text !== 'string' || !HAS_TIMER_MENTION.test(text)) return [];
  const scanned = scanStringTimerSites(text);
  if (scanned.ok) return scanned.findings;
  if (opts.astOnly) return [];
  const masked = typeof opts.masked === 'string' ? opts.masked : stripStringsAndComments(text);
  const findings = [];
  TIMER_FALLBACK_RE.lastIndex = 0;
  for (let m = TIMER_FALLBACK_RE.exec(masked); m; m = TIMER_FALLBACK_RE.exec(masked)) {
    const first = firstArgFallback(masked, m.index + m[0].length - 1);
    if (/^['"`]/.test(first) || TIMER_REQ_FALLBACK_RE.test(first) || STR_CONCAT_FALLBACK_RE.test(first)) {
      findings.push({ callee: m[0].replace(/\s*\($/, ''), line: lineNumberAt(text, m.index) });
    }
  }
  return findings;
}

/** Count of string/request-data timer calls in JS/TS source. */
function stringTimers(text, masked) {
  return stringTimerFindings(text, masked !== undefined ? { masked } : undefined).length;
}

// ---- dynamic Function constructor and multi-hop alias detection -------------

function bindPatternIdentifiers(pattern, valueFn, declare) {
  if (!pattern) return;
  const emptyRec = () => ({ fn: false, global: false, props: null });
  if (pattern.type === 'Identifier') { declare(pattern.name, valueFn(null)); return; }
  if (pattern.type === 'AssignmentPattern') { bindPatternIdentifiers(pattern.left, valueFn, declare); return; }
  if (pattern.type === 'RestElement') { bindPatternIdentifiers(pattern.argument, emptyRec, declare); return; }
  if (pattern.type === 'ObjectPattern') {
    const taken = new Set();
    for (const p of pattern.properties || []) {
      if (p.type === 'Property' && !p.computed) {
        const k = keyNameOf(p.key);
        if (k) taken.add(k);
      }
    }
    for (const p of pattern.properties || []) {
      if (p.type === 'RestElement') bindPatternIdentifiers(p.argument, () => valueFn('__rest__', taken), declare);
      else if (p.type === 'Property') {
        const key = p.computed ? null : keyNameOf(p.key);
        bindPatternIdentifiers(p.value, () => valueFn(key), declare);
      }
    }
  } else if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements || []) bindPatternIdentifiers(el, emptyRec, declare);
  }
}

function analyzeFunctionCtorsOnce(program, seed) {
  const scopes = [seed ? new Map(seed) : new Map()];
  const findings = [];
  const aliasSet = new Set();
  const globalSet = new Set();

  const lookup = (name) => {
    for (let i = scopes.length - 1; i >= 0; i -= 1) if (scopes[i].has(name)) return scopes[i].get(name);
    return null;
  };
  const declare = (name, rec) => {
    scopes[scopes.length - 1].set(name, rec);
    if (rec.fn && name !== 'Function') aliasSet.add(name);
    if (rec.global) globalSet.add(name);
  };
  const rebind = (name, rec) => {
    for (let i = scopes.length - 1; i >= 0; i -= 1) {
      if (scopes[i].has(name)) {
        scopes[i].set(name, rec);
        if (rec.fn && name !== 'Function') aliasSet.add(name);
        if (rec.global) globalSet.add(name);
        return;
      }
    }
    declare(name, rec);
  };

  function evalNode(node, depth = 0) {
    const e = unwrapExpr(node);
    const empty = { fn: false, global: false, props: null };
    if (!e || depth > MAX_ALIAS_HOPS) return empty;
    if (e.type === 'SequenceExpression' && e.expressions.length > 0) {
      return evalNode(e.expressions[e.expressions.length - 1], depth + 1);
    }
    if (e.type === 'Identifier') {
      const bound = lookup(e.name);
      if (bound) return bound;
      if (e.name === 'Function') return { fn: true, global: false, props: null };
      if (GLOBAL_OBJECTS.has(e.name)) return { fn: false, global: true, props: null };
      return empty;
    }
    if (e.type === 'MemberExpression') {
      const prop = propNameOf(e);
      if (!prop) return empty;
      const objRec = evalNode(e.object, depth + 1);
      if (prop === 'Function' && objRec.global) return { fn: true, global: false, props: null };
      if (objRec.props && objRec.props.has(prop)) return objRec.props.get(prop);
      return empty;
    }
    if (e.type === 'CallExpression' && e.callee && e.callee.type === 'MemberExpression' && propNameOf(e.callee) === 'bind') {
      return evalNode(e.callee.object, depth + 1).fn ? { fn: true, global: false, props: null } : empty;
    }
    if (e.type === 'ObjectExpression') {
      const props = new Map();
      for (const p of e.properties || []) {
        if (p.type !== 'Property' || p.computed) continue;
        const key = keyNameOf(p.key);
        if (!key) continue;
        const val = evalNode(p.value, depth + 1);
        if (val.fn || val.global || val.props) props.set(key, val);
      }
      return { fn: false, global: false, props: props.size ? props : null };
    }
    return empty;
  }

  const argsCarryRequestData = (args) => Array.isArray(args) && args.some((a) => exprContainsRequestData(a, FN_REQ_PROPS));

  walkAst(program, (node) => {
    if (SCOPED_TYPES.has(node.type)) {
      scopes.push(new Map());
      if (FN_TYPES.has(node.type)) {
        for (const p of node.params || []) bindPatternIdentifiers(p, () => ({ fn: false, global: false, props: null }), declare);
      }
    }
    if (node.type === 'VariableDeclarator' && node.id) {
      const initRec = node.init ? evalNode(node.init) : { fn: false, global: false, props: null };
      bindPatternIdentifiers(node.id, (key, taken) => {
        if (key === '__rest__') {
          const restProps = initRec.props ? new Map([...initRec.props].filter(([k]) => !taken.has(k))) : null;
          const keepsGlobal = initRec.global && !taken.has('Function');
          return { fn: false, global: keepsGlobal, props: restProps && restProps.size ? restProps : null };
        }
        if (!key) return initRec;
        if (key === 'Function' && initRec.global) return { fn: true, global: false, props: null };
        if (initRec.props && initRec.props.has(key)) return initRec.props.get(key);
        return { fn: false, global: false, props: null };
      }, declare);
    } else if (node.type === 'AssignmentExpression' && node.operator === '=') {
      const rec = evalNode(node.right);
      if (node.left.type === 'Identifier') rebind(node.left.name, rec);
      else if (node.left.type === 'MemberExpression' && node.left.object.type === 'Identifier') {
        const prop = propNameOf(node.left);
        const owner = lookup(node.left.object.name);
        if (prop && owner) {
          if (!owner.props) owner.props = new Map();
          owner.props.set(prop, rec);
        }
      }
    } else if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      const callee = unwrapExpr(node.callee);
      const line = (node.loc && node.loc.start && node.loc.start.line) || 1;
      if (node.type === 'CallExpression' && callee && callee.type === 'MemberExpression') {
        const prop = propNameOf(callee);
        if (callee.object.type === 'Identifier' && callee.object.name === 'Reflect' && prop === 'construct') {
          if (node.arguments.length >= 2 && evalNode(node.arguments[0]).fn && argsCarryRequestData([node.arguments[1]])) {
            findings.push({ kind: 'reflect-construct', line });
          }
          return;
        }
        if ((prop === 'call' || prop === 'apply') && evalNode(callee.object).fn) {
          if (argsCarryRequestData(node.arguments.slice(1))) findings.push({ kind: `function-${prop}`, line });
          return;
        }
      }
      if (evalNode(callee).fn && argsCarryRequestData(node.arguments)) {
        findings.push({ kind: node.type === 'NewExpression' ? 'new-function-ctor' : 'function-ctor', line });
      }
    }
  }, {
    leave: (node) => { if (SCOPED_TYPES.has(node.type)) scopes.pop(); },
  });

  return { findings, aliases: [...aliasSet], globals: [...globalSet], top: scopes[0] };
}

/** Two-pass AST analysis (matching `env-exfil.js` hoisting semantics) for Function constructor aliases. */
function analyzeFunctionCtorsAst(program) {
  const first = analyzeFunctionCtorsOnce(program, null);
  return analyzeFunctionCtorsOnce(program, first.top);
}

function fallbackFunctionCtorFindings(raw, masked) {
  const fnNames = new Set(['Function']);
  const globNames = new Set(GLOBAL_OBJECTS);
  const edges = [];
  const declRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$.]*)/g;
  for (let m = declRe.exec(masked); m; m = declRe.exec(masked)) edges.push([m[1], m[2]]);
  for (let hop = 0; hop < MAX_ALIAS_HOPS && edges.length > 0; hop += 1) {
    let changed = false;
    for (const [lhs, rhs] of edges) {
      if (fnNames.has(rhs) || (rhs.endsWith('.Function') && globNames.has(rhs.slice(0, -9)))) {
        if (!fnNames.has(lhs)) { fnNames.add(lhs); changed = true; }
      } else if (globNames.has(rhs) && !globNames.has(lhs)) {
        globNames.add(lhs);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const findings = [];
  const callRe = /(?<![\w$.])(?:(?:globalThis|window|global|self|[A-Za-z_$][\w$]*)\.)?([A-Za-z_$][\w$]*)(?:\.(?:call|apply))?\s*\(|\(\s*0\s*,\s*(?:(?:globalThis|window|global|self|[A-Za-z_$][\w$]*)\.)?([A-Za-z_$][\w$]*)\s*\)\s*\(|Reflect\.construct\s*\(\s*(?:(?:globalThis|window|global|self|[A-Za-z_$][\w$]*)\.)?([A-Za-z_$][\w$]*)\b/g;
  for (let m = callRe.exec(masked); m; m = callRe.exec(masked)) {
    const target = m[1] || m[2] || m[3];
    if (!target || !fnNames.has(target)) continue;
    const open = m[0].endsWith('(') ? m.index + m[0].length - 1 : masked.indexOf('(', m.index);
    if (open < 0) continue;
    const close = findMatchingParen(masked, open);
    const args = close >= 0 ? masked.slice(open + 1, close) : masked.slice(open + 1, open + SCAN_LIMIT);
    if (REQ_DATA_FALLBACK_RE.test(args)) findings.push({ kind: 'function-ctor', line: lineNumberAt(raw, m.index) });
  }
  return findings;
}

/** Find bare/aliased `Function(...)` and `new <alias>(...)` calls carrying request data. */
function bareFunctionCtorFindings(raw, opts = {}) {
  if (typeof raw !== 'string' || !HAS_FUNCTION_MENTION.test(raw)) return [];
  const parsed = safeParseEstree(raw);
  if (parsed.ok) return analyzeFunctionCtorsAst(parsed.program).findings;
  if (opts.astOnly) return [];
  const masked = typeof opts.masked === 'string' ? opts.masked : stripStringsAndComments(raw);
  const hits = fallbackFunctionCtorFindings(raw, masked);
  if (hits.length > 0) return hits;
  if ((BUDGET_REASONS.has(parsed.reason) || parsed.reason === 'too_deep') && REQ_DATA_FALLBACK_RE.test(masked)) {
    return [{ kind: 'function-ctor-unparsed', line: 1 }];
  }
  return [];
}

/** Count of bare/aliased `Function` constructor calls carrying request data. */
function bareFunctionCtors(raw, masked) {
  return bareFunctionCtorFindings(raw, masked !== undefined ? { masked } : undefined).length;
}

/** Resolve multi-hop `Function` constructor & global aliases (AST-backed). */
function resolveFunctionCtorAliases(raw) {
  const empty = { names: [], isTaintedAt: () => false };
  if (typeof raw !== 'string' || !HAS_FUNCTION_MENTION.test(raw)) return { fn: empty, globals: empty };
  const parsed = safeParseEstree(raw);
  if (!parsed.ok) return { fn: empty, globals: empty };
  const res = analyzeFunctionCtorsAst(parsed.program);
  const fnSet = new Set(res.aliases);
  const globSet = new Set(res.globals);
  return {
    fn: { names: res.aliases, isTaintedAt: (name) => fnSet.has(name) },
    globals: { names: res.globals, isTaintedAt: (name) => globSet.has(name) },
  };
}

function scanStringTimers(mod, projectRoot, result) {
  return runStringTimerScan(mod, projectRoot, result, scanStringTimerSites, HAS_TIMER_MENTION);
}

module.exports = {
  MAX_ALIAS_HOPS,
  HAS_TIMER_MENTION,
  scanStringTimerSites,
  stringTimerFindings,
  stringTimers,
  bareFunctionCtorFindings,
  bareFunctionCtors,
  resolveFunctionCtorAliases,
  scanStringTimers,
  isStringTimerCompilerGap,
};
