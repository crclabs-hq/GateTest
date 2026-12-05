'use strict';

/**
 * AST-based Intra- & Inter-Procedural SSRF Prover (JS/TS).
 *
 * Closes structural blind spots of line-based scanning:
 *   1. Renamed / nested destructuring (`const { target: url } = req.query`)
 *   2. Options-object HTTP sinks (`axios({ url })`, `got({ url })`, `request({ uri })`)
 *   3. Template-string URLs with tainted input in scheme/authority position
 *      (staying quiet when untrusted input sits strictly in path/query after
 *      a fixed origin such as `https://api.example.com/v1/${id}`)
 *   4. Object-property propagation (`const cfg = { url: req.body.hook }; fetch(cfg.url)`)
 *   5. Inter-procedural helper return & helper sink summaries
 */

const { parseProgram } = require('./ast-ssrf-parse');
const { createControlFlow, createWork, CONTROL_FLOW_TYPES } = require('./ast-ssrf-loops');
const { leadingStaticPrefix, collectStaticStrings, unshadowedStaticStrings, isAstInlineArrayAllowlist, isAstHostPinRegexTest } = require('./ssrf-fp-guards');

const REQUEST_SOURCE_RE = /^(?:req|request)\.(?:body|query|params|headers|rawBody)(?:\.|\[|$)|^ctx\.request\.(?:body|query|params|headers)(?:\.|\[|$)|^(?:event|evt)\.(?:body|queryStringParameters|pathParameters|headers)(?:\.|\[|$)|^c\.req\.(?:body|query|param)(?:\(\)|\.|\[|$)/;

const DIRECT_HTTP_CALLEES = new Set([
  'fetch', 'axios', 'got', 'needle', 'request', 'ky',
  'axios.get', 'axios.post', 'axios.put', 'axios.patch', 'axios.delete', 'axios.head', 'axios.options', 'axios.request',
  'got.get', 'got.post', 'got.put', 'got.patch', 'got.delete', 'got.head',
  'http.get', 'http.request', 'https.get', 'https.request',
  'needle.get', 'needle.post', 'needle.put', 'needle.patch', 'needle.delete', 'needle.head',
  'superagent.get', 'superagent.post', 'superagent.put', 'superagent.patch', 'superagent.delete', 'superagent.head',
  'request.get', 'request.post', 'request.put', 'request.patch', 'request.delete', 'request.head',
  'undici.request', 'undici.fetch',
  'ky.get', 'ky.post', 'ky.put', 'ky.patch', 'ky.delete', 'ky.head',
]);

const OPTIONS_OBJECT_CALLEES = new Set([
  'axios', 'axios.request', 'got', 'request', 'http.request', 'https.request', 'undici.request',
]);

const VALIDATE_VERBS = new Set([
  'validate', 'verify', 'assert', 'ensure', 'check', 'guard', 'allow', 'allowlist', 'whitelist', 'sanitize', 'sanitise', 'is', 'has',
]);
const VALIDATE_NOUNS = new Set([
  'url', 'uri', 'host', 'hostname', 'origin', 'domain', 'ip', 'address', 'endpoint', 'target', 'dest', 'destination', 'ssrf', 'safe', 'public', 'allowed', 'allowlist', 'trusted', 'external', 'webhook', 'redirect',
]);
const NEGATING_SEGS = new Set(['skip', 'bypass', 'disable', 'ignore', 'unsafe', 'untrusted', 'no', 'without']);

function lineOf(node) {
  return (node && node.loc && node.loc.start && node.loc.start.line) || 0;
}

function memberPath(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'ThisExpression') return 'this';
  if (node.type === 'MemberExpression') {
    const obj = memberPath(node.object);
    if (!obj) return null;
    if (!node.computed && node.property && node.property.type === 'Identifier') return `${obj}.${node.property.name}`;
    if (node.computed && node.property && node.property.type === 'Literal') return `${obj}.${node.property.value}`;
    return `${obj}[]`;
  }
  if (node.type === 'CallExpression' && node.callee) {
    const p = memberPath(node.callee);
    if (p && /^(?:c\.req\.(?:query|param|header)|req\.(?:get|header))$/.test(p)) return `${p}()`;
  }
  return null;
}

function urlTargetRoot(node) {
  if (!node) return null;
  if (node.type === 'NewExpression' && memberPath(node.callee) === 'URL' && node.arguments && node.arguments[0]) {
    return memberPath(node.arguments[0]);
  }
  if (node.type === 'MemberExpression' && node.object && node.object.type === 'NewExpression') {
    const base = urlTargetRoot(node.object);
    const prop = !node.computed && node.property && node.property.type === 'Identifier' ? node.property.name : null;
    if (base && prop) return `${base}.${prop}`;
  }
  return memberPath(node);
}

function isValidatorName(name) {
  if (!name) return false;
  const parts = String(name).split('.');
  const allSegs = [];
  for (const part of parts) {
    const segs = part.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    allSegs.push(...segs);
  }
  if (allSegs.length === 0 || allSegs.some((s) => NEGATING_SEGS.has(s))) return false;
  const lastSegs = parts[parts.length - 1].replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const hasVerb = VALIDATE_VERBS.has(lastSegs[0]) || VALIDATE_VERBS.has(lastSegs[lastSegs.length - 1]);
  return (lastSegs.length === 1 && lastSegs[0] === 'guard') || (hasVerb && allSegs.some((s) => VALIDATE_NOUNS.has(s)));
}

function bindPatternNames(pattern, out = []) {
  if (!pattern) return out;
  if (pattern.type === 'Identifier') out.push(pattern.name);
  else if (pattern.type === 'AssignmentPattern') bindPatternNames(pattern.left, out);
  else if (pattern.type === 'RestElement') bindPatternNames(pattern.argument, out);
  else if (pattern.type === 'ObjectPattern') {
    for (const p of pattern.properties || []) bindPatternNames(p.type === 'RestElement' ? p.argument : p.value, out);
  } else if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements || []) bindPatternNames(el, out);
  }
  return out;
}

// A branch the TypeScript normaliser does not model (a loop, switch, break,
// continue...) arrives as null: it has no statements to walk, not a crash.
function branchStmts(node) {
  if (!node) return [];
  return node.type === 'BlockStatement' ? (node.body || []) : [node];
}

function stmtExits(stmt) {
  if (!stmt) return false;
  if (stmt.type === 'ReturnStatement' || stmt.type === 'ThrowStatement' || stmt.type === 'BreakStatement' || stmt.type === 'ContinueStatement') return true;
  if (stmt.type === 'ExpressionStatement' && stmt.expression && stmt.expression.type === 'CallExpression') {
    const p = memberPath(stmt.expression.callee) || '';
    if (/\.(?:end|send|sendStatus|json|redirect)$|^next$|^process\.exit$/.test(p)) return true;
  }
  if (stmt.type === 'BlockStatement') return (stmt.body || []).some((s) => stmtExits(s));
  return false;
}

function templateHoleControlsHost(quasis, holeIndex) {
  let prefix = '';
  for (let i = 0; i <= holeIndex; i += 1) {
    const q = quasis[i];
    prefix += (q && q.value && (q.value.cooked ?? q.value.raw)) || '';
    if (i < holeIndex) prefix += 'X';
  }
  const trimmed = prefix.trimStart();
  if (!trimmed) return true;
  const schemeIdx = trimmed.indexOf('://');
  if (schemeIdx < 0) return !trimmed.startsWith('/');
  const afterScheme = trimmed.slice(schemeIdx + 3);
  const hostEnd = afterScheme.search(/[/?#]/);
  return hostEnd < 0 || hostEnd === 0;
}

function extractGuardTargets(cond, derivedFrom) {
  const validated = new Set();
  const resolveRoots = (name) => {
    const roots = new Set();
    if (!name) return roots;
    if (REQUEST_SOURCE_RE.test(name)) { roots.add(name); return roots; }
    const base = name.split('.')[0];
    roots.add(base);
    if (derivedFrom.has(base)) for (const r of derivedFrom.get(base)) roots.add(r);
    return roots;
  };
  function scan(node) {
    if (!node) return;
    if (node.type === 'UnaryExpression' && node.operator === '!') { scan(node.argument); return; }
    if (node.type === 'LogicalExpression') { scan(node.left); scan(node.right); return; }
    if (node.type === 'CallExpression') {
      if (isAstInlineArrayAllowlist(node)) {
        for (const a of node.arguments || []) {
          const mp = urlTargetRoot(a);
          if (mp && !/\.protocol$/.test(mp)) for (const r of resolveRoots(mp)) validated.add(r);
        }
        return;
      }
      const callee = memberPath(node.callee) || '';
      const last = callee.split('.').pop();
      if (/^(?:has|includes|some)$/.test(last)) {
        for (const a of node.arguments || []) {
          const mp = urlTargetRoot(a);
          if (mp && !/\.protocol$/.test(mp)) for (const r of resolveRoots(mp)) validated.add(r);
        }
      } else if (last === 'endsWith' && node.callee.type === 'MemberExpression') {
        const recv = urlTargetRoot(node.callee.object) || '';
        const arg0 = node.arguments && node.arguments[0];
        if (!/\.protocol$/.test(recv) && arg0 && arg0.type === 'Literal' && typeof arg0.value === 'string' && arg0.value.startsWith('.')) {
          for (const r of resolveRoots(recv)) validated.add(r);
        }
      } else if (isAstHostPinRegexTest(node, last) || isValidatorName(callee)) {
        for (const a of node.arguments || []) {
          const mp = urlTargetRoot(a);
          if (mp) for (const r of resolveRoots(mp)) validated.add(r);
        }
      }
    } else if (node.type === 'BinaryExpression' && /^(?:===|!==|==|!=)$/.test(node.operator)) {
      const lp = urlTargetRoot(node.left);
      const rp = urlTargetRoot(node.right);
      if (lp && /\.(?:hostname|host|origin)$/.test(lp)) for (const r of resolveRoots(lp)) validated.add(r);
      if (rp && /\.(?:hostname|host|origin)$/.test(rp)) for (const r of resolveRoots(rp)) validated.add(r);
    }
  }
  scan(cond);
  return validated;
}

function collectFunctions(program) {
  const fns = new Map();
  // A function declared inside a TypeScript loop or switch body never replaces
  // a same-named function outside one: the outer one keeps being analysed.
  const add = (name, node, inBody) => {
    const held = fns.get(name);
    if (inBody && held && !held.inBody) return;
    if (held && held.inBody && !inBody) fns.delete(name); // keep the outer one's own summary order
    fns.set(name, { node, inBody, params: (node.params || []).map((p) => (p && p.type === 'Identifier' ? p.name : null)) });
  };
  function walk(node, parent, outerBody) {
    if (!node || typeof node !== 'object') return;
    const inBody = outerBody || node.tsControlFlow === true;
    if (node.type === 'FunctionDeclaration' && node.id && node.id.name) add(node.id.name, node, inBody);
    else if ((node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') && parent && parent.type === 'VariableDeclarator' && parent.id && parent.id.type === 'Identifier') add(parent.id.name, node, inBody);
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'range') continue;
      const v = node[k];
      if (Array.isArray(v)) { for (const c of v) walk(c, node, inBody); }
      else if (v && typeof v === 'object' && v.type) walk(v, node, inBody);
    }
  }
  walk(program, null, false);
  return fns;
}

function extractSinkUrlExpr(callNode) {
  const callee = memberPath(callNode.callee);
  if (!callee || !DIRECT_HTTP_CALLEES.has(callee)) return null;
  const arg0 = callNode.arguments && callNode.arguments[0];
  if (!arg0) return null;
  if (arg0.type === 'ObjectExpression' && OPTIONS_OBJECT_CALLEES.has(callee)) {
    for (const prop of arg0.properties || []) {
      if (prop.type !== 'Property') continue;
      const key = prop.key && (prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'Literal' ? String(prop.key.value) : null);
      if (key === 'url' || key === 'uri' || key === 'href') return { callee, urlExpr: prop.value };
    }
    return null;
  }
  return { callee, urlExpr: arg0 };
}

function analyzeSsrfAst(code, filePath, options = {}) {
  const parsed = parseProgram(code, filePath, options);
  if (!parsed.ok) return { status: parsed.reason, findings: [] };

  const fns = collectFunctions(parsed.program);
  const returnHelpers = new Map();
  const sinkHelpers = new Map();
  const staticStrings = collectStaticStrings(parsed.program);
  let activeStatics = staticStrings;
  const work = createWork(options.workLimit);

  function evalExpr(node, env, derived, onSink) {
    if (!node) return null;
    work.charge(1);
    switch (node.type) {
      case 'AwaitExpression':
        return evalExpr(node.argument, env, derived, onSink);
      case 'Identifier':
        return env.get(node.name) || null;
      case 'MemberExpression': {
        const full = memberPath(node);
        if (full && env.has(full)) return env.get(full);
        if (full && REQUEST_SOURCE_RE.test(full)) return { source: full, line: lineOf(node) };
        const objT = evalExpr(node.object, env, derived, onSink);
        if (objT && !node.computed && node.property && node.property.type === 'Identifier' && node.property.name === 'length') return null;
        return objT;
      }
      case 'TemplateLiteral': {
        for (let i = 0; i < (node.expressions || []).length; i += 1) {
          const t = evalExpr(node.expressions[i], env, derived, onSink);
          if (t && templateHoleControlsHost(node.quasis || [], i)) return t;
        }
        return null;
      }
      case 'BinaryExpression': {
        if (node.operator !== '+') return null;
        const lt = evalExpr(node.left, env, derived, onSink);
        if (lt) return lt;
        const rt = evalExpr(node.right, env, derived, onSink);
        if (rt) {
          const prefix = leadingStaticPrefix(node.left, activeStatics);
          if (prefix !== null && !templateHoleControlsHost([{ value: { cooked: prefix } }], 0)) return null;
        }
        return rt;
      }
      case 'LogicalExpression':
        return evalExpr(node.left, env, derived, onSink) || evalExpr(node.right, env, derived, onSink);
      case 'ConditionalExpression':
        return evalExpr(node.consequent, env, derived, onSink) || evalExpr(node.alternate, env, derived, onSink);
      case 'NewExpression':
        return memberPath(node.callee) === 'URL' && node.arguments && node.arguments[0]
          ? evalExpr(node.arguments[0], env, derived, onSink)
          : null;
      case 'CallExpression': {
        const callee = memberPath(node.callee) || '';
        if (REQUEST_SOURCE_RE.test(callee)) return { source: callee, line: lineOf(node) };
        if (/^(?:String|encodeURI|decodeURI|decodeURIComponent|(?:url|URL)\.(?:format|parse|resolve))$/.test(callee) && node.arguments && node.arguments[0]) return evalExpr(node.arguments[0], env, derived, onSink);
        if (node.callee && node.callee.type === 'MemberExpression' && !node.callee.computed && node.callee.property && /^(?:trim|trimStart|trimEnd|toString|valueOf|toLowerCase|toUpperCase)$/.test(node.callee.property.name || '')) return evalExpr(node.callee.object, env, derived, onSink);
        if (isValidatorName(callee)) {
          for (const a of node.arguments || []) {
            const mp = urlTargetRoot(a);
            if (mp) {
              if (REQUEST_SOURCE_RE.test(mp)) {
                env.set(mp, null);
              } else {
                const base = mp.split('.')[0];
                env.delete(base);
                if (derived.has(base)) for (const r of derived.get(base)) {
                  if (REQUEST_SOURCE_RE.test(r)) env.set(r, null); else env.delete(r);
                }
              }
            }
          }
          return null;
        }
        const sink = extractSinkUrlExpr(node);
        if (sink) {
          const t = evalExpr(sink.urlExpr, env, derived, onSink);
          if (t && onSink) onSink(sink.callee, lineOf(node), t);
          return null;
        }
        const argTaints = (node.arguments || []).map((a) => evalExpr(a, env, derived, onSink));
        const helperSinks = sinkHelpers.get(callee);
        if (helperSinks) {
          for (const hs of helperSinks) {
            if (argTaints[hs.paramIndex] && onSink) onSink(hs.callee, lineOf(node), argTaints[hs.paramIndex]);
          }
        }
        const retParams = returnHelpers.get(callee);
        if (retParams) {
          // A tainted argument first: a helper that also returns request data must not hide it.
          for (const idx of retParams) if (idx !== 'req' && argTaints[idx]) return argTaints[idx];
          if (retParams.has('req')) return { source: `${callee}()`, line: lineOf(node) };
        }
        return null;
      }
      default:
        return null;
    }
  }

  function clearRoots(env, roots) {
    for (const r of roots) {
      if (REQUEST_SOURCE_RE.test(r)) {
        env.set(r, null);
      } else {
        env.delete(r);
        for (const k of [...env.keys()]) if (k.startsWith(`${r}.`)) env.delete(k);
      }
    }
  }

  const controlFlow = createControlFlow({ runStmts, evalExpr, bindPatternNames, branchStmts, memberPath, work });

  function runStmts(stmts, env, derived, onSink, onReturn) {
    for (const s of stmts || []) {
      if (!s) continue;
      work.charge(1);
      if (s.type === 'VariableDeclaration') {
        for (const d of s.declarations || []) {
          if (!d || !d.init) continue;
          if (d.id && d.id.type === 'Identifier' && d.init.type === 'ObjectExpression') {
            for (const p of d.init.properties || []) {
              if (p.type !== 'Property') continue;
              const k = p.key && (p.key.type === 'Identifier' ? p.key.name : p.key.type === 'Literal' ? String(p.key.value) : null);
              const pt = evalExpr(p.value, env, derived, onSink);
              if (k && pt) env.set(`${d.id.name}.${k}`, pt);
            }
          }
          const t = evalExpr(d.init, env, derived, onSink);
          if (d.id && d.id.type === 'Identifier') {
            if (t) {
              env.set(d.id.name, t);
              const initMp = urlTargetRoot(d.init);
              if (initMp && !/\.protocol$/.test(initMp)) {
                const base = initMp.split('.')[0];
                const set = new Set([base]);
                if (derived.has(base)) for (const r of derived.get(base)) set.add(r);
                derived.set(d.id.name, set);
              }
            } else {
              env.delete(d.id.name);
            }
          } else if (t) {
            for (const name of bindPatternNames(d.id)) env.set(name, t);
          }
        }
      } else if (s.type === 'ExpressionStatement') {
        if (s.expression && s.expression.type === 'AssignmentExpression') {
          const lt = memberPath(s.expression.left);
          const rt = evalExpr(s.expression.right, env, derived, onSink);
          if (lt) { if (rt) env.set(lt, rt); else env.delete(lt); }
        } else {
          evalExpr(s.expression, env, derived, onSink);
        }
      } else if (s.type === 'ReturnStatement') {
        const rt = evalExpr(s.argument, env, derived, onSink);
        if (rt && onReturn) onReturn(rt);
      } else if (s.type === 'BlockStatement') {
        runStmts(s.body, env, derived, onSink, onReturn);
      } else if (s.type === 'IfStatement') {
        const guarded = extractGuardTargets(s.test, derived);
        work.charge(2 * env.size);
        const thenEnv = new Map(env);
        const elseEnv = new Map(env);
        if (guarded.size > 0 && stmtExits(s.consequent)) {
          runStmts(branchStmts(s.consequent), thenEnv, new Map(derived), onSink, onReturn);
          clearRoots(env, guarded);
          if (s.alternate) runStmts(branchStmts(s.alternate), env, new Map(derived), onSink, onReturn);
        } else if (guarded.size > 0) {
          clearRoots(thenEnv, guarded);
          runStmts(branchStmts(s.consequent), thenEnv, new Map(derived), onSink, onReturn);
          if (s.alternate) runStmts(branchStmts(s.alternate), elseEnv, new Map(derived), onSink, onReturn);
        } else {
          runStmts(branchStmts(s.consequent), thenEnv, new Map(derived), onSink, onReturn);
          if (s.alternate) runStmts(branchStmts(s.alternate), elseEnv, new Map(derived), onSink, onReturn);
        }
      } else if (s.type === 'TryStatement') {
        if (s.block) runStmts(s.block.body, env, derived, onSink, onReturn);
        if (s.handler && s.handler.body) runStmts(s.handler.body.body, new Map(env), new Map(derived), onSink, onReturn);
        if (s.finalizer) runStmts(s.finalizer.body, env, derived, onSink, onReturn);
      } else if (CONTROL_FLOW_TYPES.has(s.type)) {
        controlFlow.run(s, env, derived, onSink, onReturn);
      } else if (s.type === 'ExportNamedDeclaration' && s.declaration) {
        runStmts([s.declaration], env, derived, onSink, onReturn);
      }
    }
  }

  function runFn(fnNode, env, onSink, onReturn) {
    if (!fnNode || !fnNode.body) return;
    const prevStatics = activeStatics;
    activeStatics = unshadowedStaticStrings(fnNode, staticStrings, bindPatternNames);
    const derived = new Map();
    try {
      if (fnNode.body.type === 'BlockStatement') runStmts(fnNode.body.body, env, derived, onSink, onReturn);
      else { const t = evalExpr(fnNode.body, env, derived, onSink); if (t && onReturn) onReturn(t); }
    } finally { activeStatics = prevStatics; }
  }

  for (const [name, info] of fns) {
    controlFlow.keepOnly(null);
    runFn(info.node, new Map(), null, (ret) => {
      if (ret && !ret.source.startsWith('param:')) {
        if (!returnHelpers.has(name)) returnHelpers.set(name, new Set());
        returnHelpers.get(name).add('req');
      }
    });
    for (let pi = 0; pi < info.params.length; pi += 1) {
      const p = info.params[pi];
      if (!p || /^(?:req|request|res|response|next|ctx|c|event|evt)$/.test(p)) continue;
      controlFlow.keepOnly(`param:${p}`);
      const seed = new Map([[p, { source: `param:${p}`, line: lineOf(info.node) }]]);
      runFn(
        info.node,
        seed,
        (callee, line, t) => {
          if (t.source === `param:${p}`) {
            const list = sinkHelpers.get(name) || [];
            // One entry per sink: a recursive helper reports while this list is being read.
            if (!list.some((x) => x.paramIndex === pi && x.callee === callee)) list.push({ paramIndex: pi, callee, line });
            sinkHelpers.set(name, list);
          }
        },
        (ret) => {
          if (ret && ret.source === `param:${p}`) {
            if (!returnHelpers.has(name)) returnHelpers.set(name, new Set());
            returnHelpers.get(name).add(pi);
          }
        },
      );
    }
  }

  controlFlow.keepOnly(null);
  work.startFindings();
  const findings = [];
  const seen = new Set();
  const record = (callee, line, taint) => {
    if (!taint || taint.source.startsWith('param:') || !line) return;
    const key = `${line}:${callee}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ callee, line, source: taint.source, sourceLine: taint.line });
  };

  const topEnv = new Map();
  runStmts(parsed.program.body || [], topEnv, new Map(), record, null);
  for (const [, info] of fns) {
    const fnEnv = new Map(topEnv);
    for (const paramNode of info.node.params || []) {
      for (const pName of bindPatternNames(paramNode)) fnEnv.delete(pName);
    }
    runFn(info.node, fnEnv, record, null);
  }

  const notChecked = work.notChecked();
  return { status: 'analyzed', findings, work: { steps: work.steps, limit: work.limit }, ...(notChecked ? { notChecked } : {}) };
}

module.exports = { analyzeSsrfAst, templateHoleControlsHost, isValidatorName };
