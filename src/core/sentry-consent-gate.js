'use strict';
/**
 * Fail-closed opt-in consent gate and Acorn AST Sentry config auditor (GT-F.280, KI 225).
 * Session Replay and sendDefaultPii stay disabled until explicit, non-expired, version-matched opt-in consent.
 */
const fs = require('fs');
const path = require('path');
const { stripTypeScriptWithSourceMap, resolveOriginalLocation } = require('./ts-strip-sourcemap');

const DEFAULT_REQUIRED_VERSION = '1.0', MAX_FILE_BYTES = 512 * 1024;
const ALLOWED_EXTS = new Set(['.js', '.ts', '.mjs', '.cjs', '.mts', '.cts']), TS_EXTS = new Set(['.ts', '.mts', '.cts', '.tsx']);
const CANDIDATE_SUBDIRS = Object.freeze(['', 'src', 'website']), REPLAY_RATE_KEYS = new Set(['replaysSessionSampleRate', 'replaysOnErrorSampleRate']);
const BOOLEAN_CONSENT_CALLS = Object.freeze(new Set(['hasConsent', 'isConsentGranted', 'hasAnalyticsConsent', 'hasTelemetryConsent', 'hasReplayConsent', 'consentGranted']));
const CONSENT_OBJECT_CALLS = Object.freeze(new Set(['evaluateTelemetryConsent', 'buildSentryReplayOptions', 'getConsent']));
const CONSENT_GATE_IDENTIFIERS = Object.freeze(new Set([...BOOLEAN_CONSENT_CALLS, ...CONSENT_OBJECT_CALLS]));
const POSITIVE_OBJECT_PROPS = new Set(['replayEnabled', 'sendDefaultPii', 'allowed', 'granted', 'consented', 'optedIn']);
const STATUS_PROPS = new Set(['status', 'consentStatus']), GRANTED_STATUS_VALUES = new Set(['GRANTED', 'granted']);
const UNKNOWN = Object.freeze({ known: false, value: undefined });
let _acorn;
const safeIo = (fn) => { try { return { ok: true, value: fn() }; } catch (err) { return { ok: false, err }; } };
const getAcorn = () => { if (_acorn === undefined) { const r = safeIo(() => require('acorn')); _acorn = r.ok ? r.value : null; } return _acorn; };
const parseTimestampMs = (v) => (typeof v === 'number' ? (Number.isFinite(v) ? v : null) : (typeof v === 'string' && v.trim() && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null));
const clampRate = (v, fb) => (typeof v === 'number' && Number.isFinite(v) ? (v <= 0 ? 0 : Math.min(1, v)) : fb);
const makeDenied = (reason, consentVersion, requiredVersion, nowMs) => ({ status: 'DENIED', replayEnabled: false, sendDefaultPii: false, reason, consentVersion: typeof consentVersion === 'string' ? consentVersion : null, requiredVersion, evaluatedAt: nowMs });
const makeNotChecked = (file, reason) => ({ file, status: 'NOT CHECKED', verdict: 'NOT CHECKED', checked: false, unparsed: true, reason, findings: [] });
const makeRepoReport = (status, reason, repoRoot, files, findings, unparsedFiles) => ({ status, verdict: status, checked: status !== 'NOT CHECKED', reason, repoRoot, checkedFiles: files.length - unparsedFiles, unparsedFiles, blockingTotal: findings.length, files, findings });

function evaluateTelemetryConsent(consentRecord, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const requiredVersion = typeof opts.requiredVersion === 'string' && opts.requiredVersion ? opts.requiredVersion : DEFAULT_REQUIRED_VERSION;
  const nowMs = parseTimestampMs(opts.nowMs) ?? Date.now();
  if (!consentRecord || typeof consentRecord !== 'object' || Array.isArray(consentRecord)) return makeDenied('MISSING_OR_MALFORMED_CONSENT', null, requiredVersion, nowMs);
  const version = typeof consentRecord.consentVersion === 'string' ? consentRecord.consentVersion : null;
  if (consentRecord.withdrawn === true || consentRecord.revoked === true || consentRecord.withdrawnAt != null) return makeDenied('CONSENT_WITHDRAWN', version, requiredVersion, nowMs);
  if (consentRecord.status !== undefined && consentRecord.status !== 'granted') return makeDenied('CONSENT_STATUS_DENIED', version, requiredVersion, nowMs);
  if (version !== requiredVersion) return makeDenied('CONSENT_VERSION_MISMATCH', version, requiredVersion, nowMs);
  if (consentRecord.expiresAt != null) {
    const expMs = parseTimestampMs(consentRecord.expiresAt);
    if (expMs === null) return makeDenied('MALFORMED_EXPIRY', version, requiredVersion, nowMs);
    if (expMs <= nowMs) return makeDenied('CONSENT_EXPIRED', version, requiredVersion, nowMs);
  } else if (opts.requireExpiry === true) return makeDenied('MISSING_EXPIRY', version, requiredVersion, nowMs);
  if (opts.maxAgeMs != null) {
    if (typeof opts.maxAgeMs !== 'number' || !Number.isFinite(opts.maxAgeMs) || opts.maxAgeMs <= 0) return makeDenied('MALFORMED_POLICY', version, requiredVersion, nowMs);
    if (consentRecord.grantedAt == null) return makeDenied('MISSING_TIMESTAMP', version, requiredVersion, nowMs);
  }
  if (consentRecord.grantedAt != null) {
    const grantedMs = parseTimestampMs(consentRecord.grantedAt);
    if (grantedMs === null) return makeDenied('MALFORMED_TIMESTAMP', version, requiredVersion, nowMs);
    if (opts.maxAgeMs != null && nowMs - grantedMs > opts.maxAgeMs) return makeDenied('CONSENT_EXPIRED', version, requiredVersion, nowMs);
  }
  const replayEnabled = consentRecord.sessionReplay === true;
  const sendDefaultPii = opts.allowPiiOptIn === true && consentRecord.sendDefaultPii === true;
  if (!replayEnabled && !sendDefaultPii) return makeDenied('NO_EXPLICIT_OPT_IN', version, requiredVersion, nowMs);
  return { status: 'GRANTED', replayEnabled, sendDefaultPii, reason: 'EXPLICIT_OPT_IN', consentVersion: version, requiredVersion, evaluatedAt: nowMs };
}

function buildSentryReplayOptions(consentRecord, options) {
  const opts = options && typeof options === 'object' ? options : {}, d = evaluateTelemetryConsent(consentRecord, opts);
  return { consentStatus: d.status, replayEnabled: d.replayEnabled, replaysSessionSampleRate: d.replayEnabled ? clampRate(opts.replaysSessionSampleRate, 0.1) : 0, replaysOnErrorSampleRate: d.replayEnabled ? clampRate(opts.replaysOnErrorSampleRate, 1.0) : 0, sendDefaultPii: d.sendDefaultPii, maskAllText: true, blockAllMedia: true, reason: d.reason };
}

function remapAstLocations(root, sourceMap, hasBom) {
  if (!root || (!sourceMap && !hasBom)) return root;
  const visitedNodes = new WeakSet();
  const visitedLocs = new WeakSet();
  const mapPos = (pos) => {
    if (!pos || typeof pos !== 'object') return pos;
    const mapped = sourceMap ? resolveOriginalLocation(sourceMap, pos) : { line: pos.line, column: pos.column };
    return { line: mapped.line, column: hasBom && mapped.line === 1 ? mapped.column + 1 : mapped.column };
  };
  const visit = (node) => {
    if (!node || typeof node !== 'object' || visitedNodes.has(node)) return;
    visitedNodes.add(node);
    if (node.loc && typeof node.loc === 'object' && !visitedLocs.has(node.loc)) {
      visitedLocs.add(node.loc);
      node.loc.start = mapPos(node.loc.start);
      node.loc.end = mapPos(node.loc.end);
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'parent') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const item of val) if (item && typeof item === 'object' && typeof item.type === 'string') visit(item);
      } else if (val && typeof val === 'object' && typeof val.type === 'string') visit(val);
    }
  };
  visit(root);
  return root;
}
function tryAcornParse(code, ext) {
  const acorn = getAcorn();
  if (!acorn) return null;
  for (const sourceType of ext === '.cjs' ? ['script'] : ['module', 'script']) {
    const r = safeIo(() => acorn.parse(code, { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowImportExportEverywhere: true, sourceType }));
    if (r.ok) return r.value;
  }
  return null;
}
function parseSentryAst(filePath, sourceText) {
  if (!getAcorn()) return { ok: false, ast: null, reason: 'PARSER_UNAVAILABLE' };
  const ext = path.extname(filePath).toLowerCase();
  const hasBom = typeof sourceText === 'string' && sourceText.startsWith('\uFEFF');
  const tryStrip = () => {
    const stripped = stripTypeScriptWithSourceMap(sourceText);
    if (!stripped.ok) return { ok: false, ast: null, reason: stripped.reason === 'parser_unavailable' ? 'PARSER_UNAVAILABLE' : 'PARSE_ERROR' };
    const ast = tryAcornParse(stripped.code, ext);
    if (!ast) return { ok: false, ast: null, reason: 'PARSE_ERROR' };
    if (stripped.sourceMap || hasBom) remapAstLocations(ast, stripped.sourceMap, hasBom);
    return { ok: true, ast, reason: null };
  };
  if (TS_EXTS.has(ext)) {
    const res = tryStrip();
    if (res.ok) return res;
    if (res.reason === 'PARSER_UNAVAILABLE') {
      const plain = tryAcornParse(sourceText, ext);
      if (plain) return { ok: true, ast: plain, reason: null };
    }
    return res;
  }
  const plain = tryAcornParse(sourceText, ext);
  if (plain) return { ok: true, ast: plain, reason: null };
  if (!ext) return tryStrip();
  return { ok: false, ast: null, reason: 'PARSE_ERROR' };
}

const unwrapExpr = (n) => { let c = n; while (c && (c.type === 'ChainExpression' || c.type === 'ParenthesizedExpression' || c.type === 'AwaitExpression')) c = c.type === 'AwaitExpression' ? c.argument : c.expression; return c; };
const memberPropName = (n) => (n?.type !== 'MemberExpression' ? null : (!n.computed && n.property?.type === 'Identifier' ? n.property.name : (n.computed && n.property?.type === 'Literal' && typeof n.property.value === 'string' ? n.property.value : null)));
const objectPropName = (p) => (p?.type !== 'Property' ? null : (!p.computed && p.key?.type === 'Identifier' ? p.key.name : (p.key?.type === 'Literal' && (typeof p.key.value === 'string' || typeof p.key.value === 'number') ? String(p.key.value) : null)));
const calleeName = (callee) => { const c = unwrapExpr(callee); return c?.type === 'Identifier' ? c.name : memberPropName(c); };
const isSentrySpecifier = (s) => typeof s === 'string' && (s === '@sentry' || s.startsWith('@sentry/'));

function collectObjectProps(objNode, env, depth = 0) {
  const map = new Map();
  if (!objNode || objNode.type !== 'ObjectExpression' || depth > 6) return map;
  for (const prop of objNode.properties) {
    if (prop.type === 'SpreadElement') {
      const arg = unwrapExpr(prop.argument);
      const t = arg?.type === 'ObjectExpression' ? { node: arg, env } : (arg?.type === 'Identifier' && env.get(arg.name)?.kind === 'object' ? env.get(arg.name) : null);
      if (t) for (const [k, v] of collectObjectProps(t.node, t.env, depth + 1)) map.set(k, v);
      continue;
    }
    const key = objectPropName(prop);
    if (key) map.set(key, { propNode: prop, valueNode: prop.value, propEnv: env });
  }
  return map;
}

const BIN_OPS = { '+': (a, b) => (typeof a === 'number' && typeof b === 'number' ? a + b : undefined), '-': (a, b) => a - b, '*': (a, b) => a * b, '/': (a, b) => (b !== 0 ? a / b : undefined), '===': (a, b) => a === b, '!==': (a, b) => a !== b };

function evalStaticPrimitive(rawNode, env, depth = 0) {
  const node = depth <= 10 ? unwrapExpr(rawNode) : null;
  if (!node) return UNKNOWN;
  if (node.type === 'Literal') return { known: true, value: node.value };
  if (node.type === 'Identifier') return node.name === 'undefined' ? { known: true, value: undefined } : (env.get(node.name)?.kind === 'expr' ? evalStaticPrimitive(env.get(node.name).node, env.get(node.name).env, depth + 1) : UNKNOWN);
  if (node.type === 'MemberExpression' && node.object?.type === 'Identifier') {
    const b = env.get(node.object.name);
    const e = b?.kind === 'object' && memberPropName(node) ? collectObjectProps(b.node, b.env, depth + 1).get(memberPropName(node)) : null;
    return e ? evalStaticPrimitive(e.valueNode, e.propEnv, depth + 1) : UNKNOWN;
  }
  if (node.type === 'UnaryExpression' && (node.operator === '!' || node.operator === '+' || node.operator === '-')) {
    const a = evalStaticPrimitive(node.argument, env, depth + 1);
    return a.known ? { known: true, value: node.operator === '!' ? !a.value : (node.operator === '+' ? +a.value : -a.value) } : UNKNOWN;
  }
  if (node.type === 'BinaryExpression' && BIN_OPS[node.operator]) {
    const l = evalStaticPrimitive(node.left, env, depth + 1);
    const r = evalStaticPrimitive(node.right, env, depth + 1);
    const v = l.known && r.known ? BIN_OPS[node.operator](l.value, r.value) : undefined;
    return v !== undefined ? { known: true, value: v } : UNKNOWN;
  }
  if (node.type === 'LogicalExpression') {
    const l = evalStaticPrimitive(node.left, env, depth + 1);
    if (!l.known) return UNKNOWN;
    const takeRight = node.operator === '&&' ? Boolean(l.value) : (node.operator === '||' ? !l.value : l.value == null);
    return takeRight ? evalStaticPrimitive(node.right, env, depth + 1) : l;
  }
  if (node.type === 'ConditionalExpression') { const t = evalStaticPrimitive(node.test, env, depth + 1); return t.known ? evalStaticPrimitive(t.value ? node.consequent : node.alternate, env, depth + 1) : UNKNOWN; }
  if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.arguments.length === 1 && (node.callee.name === 'Boolean' || node.callee.name === 'Number')) {
    const a = evalStaticPrimitive(node.arguments[0], env, depth + 1);
    return a.known ? { known: true, value: node.callee.name === 'Boolean' ? Boolean(a.value) : Number(a.value) } : UNKNOWN;
  }
  return UNKNOWN;
}

const isStaticFalsy = (n, env) => { const s = evalStaticPrimitive(n, env); return s.known && !s.value; };
const isStaticTruthy = (n, env) => { const s = evalStaticPrimitive(n, env); return s.known && Boolean(s.value); };
const isConsentObjectExpr = (raw, env, allowExt) => { const n = unwrapExpr(raw); return Boolean(n && (n.type === 'CallExpression' ? CONSENT_OBJECT_CALLS.has(calleeName(n.callee)) : (n.type === 'Identifier' && (env.has(n.name) ? env.get(n.name).kind === 'consentObject' : Boolean(allowExt))))); };

function evalConsentPolarity(rawNode, env, positive, depth = 0) {
  const node = depth <= 10 ? unwrapExpr(rawNode) : null;
  if (!node) return false;
  if (node.type === 'UnaryExpression') return node.operator === '!' && evalConsentPolarity(node.argument, env, !positive, depth + 1);
  if (node.type === 'Identifier') return env.get(node.name)?.kind === (positive ? 'positiveConsent' : 'negatedConsent');
  if (node.type === 'LogicalExpression') {
    const orLike = positive ? node.operator === '&&' : node.operator === '||';
    const andLike = positive ? (node.operator === '||' || node.operator === '??') : node.operator === '&&';
    if (orLike) return evalConsentPolarity(node.left, env, positive, depth + 1) || evalConsentPolarity(node.right, env, positive, depth + 1);
    return andLike && evalConsentPolarity(node.left, env, positive, depth + 1) && evalConsentPolarity(node.right, env, positive, depth + 1);
  }
  if (node.type === 'BinaryExpression') {
    const matchGrant = positive ? node.operator === '===' : node.operator === '!==';
    if (!matchGrant) return false;
    return [[node.left, node.right], [node.right, node.left]].some(([lhs, rhs]) => {
      const rv = evalStaticPrimitive(rhs, env, depth + 1);
      if (!rv.known) return false;
      if (rv.value === true && evalConsentPolarity(lhs, env, true, depth + 1)) return true;
      const m = unwrapExpr(lhs), k = memberPropName(m);
      return typeof rv.value === 'string' && GRANTED_STATUS_VALUES.has(rv.value) && Boolean(k && STATUS_PROPS.has(k) && isConsentObjectExpr(m.object, env, true));
    });
  }
  if (!positive) return false;
  if (node.type === 'CallExpression') return BOOLEAN_CONSENT_CALLS.has(calleeName(node.callee)) || (node.callee?.type === 'Identifier' && node.callee.name === 'Boolean' && node.arguments.length === 1 && evalConsentPolarity(node.arguments[0], env, true, depth + 1));
  if (node.type === 'MemberExpression') { const k = memberPropName(node); return Boolean(k && POSITIVE_OBJECT_PROPS.has(k) && isConsentObjectExpr(node.object, env, k === 'allowed' || k === 'replayEnabled')); }
  if (node.type === 'ConditionalExpression') return (isStaticFalsy(node.consequent, env) || evalConsentPolarity(node.test, env, true, depth + 1) || evalConsentPolarity(node.consequent, env, true, depth + 1)) && (isStaticFalsy(node.alternate, env) || evalConsentPolarity(node.test, env, false, depth + 1) || evalConsentPolarity(node.alternate, env, true, depth + 1));
  return false;
}

const isPositiveConsent = (n, env) => evalConsentPolarity(n, env, true), isNegatedConsent = (n, env) => evalConsentPolarity(n, env, false);

function isPropertyValueUnsafe(rawNode, key, gated, env, depth = 0) {
  const node = !gated && depth <= 10 ? unwrapExpr(rawNode) : null;
  if (!node) return false;
  const isPii = key === 'sendDefaultPii';
  if (node.type === 'ConditionalExpression') return isPropertyValueUnsafe(node.consequent, key, gated || isPositiveConsent(node.test, env), env, depth + 1) || isPropertyValueUnsafe(node.alternate, key, gated || isNegatedConsent(node.test, env), env, depth + 1);
  if (node.type === 'LogicalExpression') {
    if (node.operator === '&&') return !isStaticFalsy(node.left, env) && isPropertyValueUnsafe(node.right, key, gated || isPositiveConsent(node.left, env), env, depth + 1);
    if (node.operator === '||') return isPropertyValueUnsafe(node.left, key, gated, env, depth + 1) || (!isStaticTruthy(node.left, env) && isPropertyValueUnsafe(node.right, key, gated || isNegatedConsent(node.left, env), env, depth + 1));
    if (node.operator === '??') { const lv = evalStaticPrimitive(node.left, env); return isPropertyValueUnsafe(node.left, key, gated, env, depth + 1) || (!(lv.known && lv.value != null) && isPropertyValueUnsafe(node.right, key, gated, env, depth + 1)); }
  }
  if (node.type === 'Identifier') {
    const b = env.get(node.name);
    if (b?.kind === 'positiveConsent') return false;
    if (b?.kind === 'negatedConsent') return isPii;
    return b?.kind === 'expr' && isPropertyValueUnsafe(b.node, key, gated, b.env, depth + 1);
  }
  if (isPii && isNegatedConsent(node, env)) return true;
  const sv = evalStaticPrimitive(node, env);
  return sv.known && (isPii ? Boolean(sv.value) === true : (typeof sv.value === 'number' && Number.isFinite(sv.value) && sv.value > 0));
}

const alwaysExits = (s) => Boolean(s && (s.type === 'ReturnStatement' || s.type === 'ThrowStatement' || (s.type === 'BlockStatement' && s.body.some(alwaysExits))));
const classifyBinding = (initNode, env) => {
  const init = unwrapExpr(initNode);
  if (!init) return null;
  if (init.type === 'CallExpression' && CONSENT_OBJECT_CALLS.has(calleeName(init.callee))) return { kind: 'consentObject', fn: calleeName(init.callee) };
  if (isPositiveConsent(init, env)) return { kind: 'positiveConsent', node: init, env: new Map(env) };
  if (isNegatedConsent(init, env)) return { kind: 'negatedConsent', node: init, env: new Map(env) };
  return { kind: init.type === 'ObjectExpression' ? 'object' : 'expr', node: init, env: new Map(env) };
};
const matchesSentryCall = (callee, fnSet, memberName, sb, extraBare) => { const c = unwrapExpr(callee); return Boolean(c && (c.type === 'Identifier' ? (fnSet.has(c.name) || (extraBare && c.name === memberName)) : (c.type === 'MemberExpression' && c.object?.type === 'Identifier' && sb.namespaces.has(c.object.name) && memberPropName(c) === memberName))); };

function analyzeSentryAst(ast, file) {
  const findings = [];
  const sb = { namespaces: new Set(['Sentry']), initFns: new Set(), replayFns: new Set(), addIntegrationFns: new Set() };
  const lineOf = (n) => n?.loc?.start?.line || 1;
  const addImp = (imp, local) => { if (!local) return; if (imp === 'init') sb.initFns.add(local); else if (imp === 'replayIntegration') sb.replayFns.add(local); else if (imp === 'addIntegration') sb.addIntegrationFns.add(local); };

  function auditConfigArg(rawArg, gated, env, depth = 0) {
    const arg = !gated && depth <= 6 ? unwrapExpr(rawArg) : null;
    if (!arg) return;
    if (arg.type === 'ConditionalExpression') { auditConfigArg(arg.consequent, gated || isPositiveConsent(arg.test, env), env, depth + 1); auditConfigArg(arg.alternate, gated || isNegatedConsent(arg.test, env), env, depth + 1); return; }
    if (arg.type === 'Identifier') { const b = env.get(arg.name); if (b?.kind === 'object') auditConfigArg(b.node, gated, b.env, depth + 1); return; }
    if (arg.type !== 'ObjectExpression') return;
    for (const [key, entry] of collectObjectProps(arg, env)) {
      if ((key !== 'sendDefaultPii' && !REPLAY_RATE_KEYS.has(key)) || !isPropertyValueUnsafe(entry.valueNode, key, gated, entry.propEnv)) continue;
      const isPii = key === 'sendDefaultPii';
      findings.push({ rule: isPii ? 'security:sentry-unconditional-send-default-pii' : 'security:sentry-unconditional-replay-sample-rate', severity: 'BLOCKED', file, line: lineOf(entry.propNode), message: isPii ? 'sendDefaultPii: true is enabled unconditionally outside a consent gate' : `${key} enables non-zero Session Replay unconditionally outside a consent gate` });
    }
  }

  function walk(node, gated, env, inInit) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Program' || node.type === 'BlockStatement') {
      const bEnv = new Map(env);
      let bGated = gated;
      for (const s of node.body) { walk(s, bGated, bEnv, inInit); if (s.type === 'IfStatement' && !s.alternate && isNegatedConsent(s.test, bEnv) && alwaysExits(s.consequent)) bGated = true; }
      return;
    }
    if (node.type === 'ImportDeclaration') {
      if (isSentrySpecifier(node.source?.value)) for (const s of node.specifiers) { if (s.type === 'ImportSpecifier') addImp(s.imported.name, s.local.name); else sb.namespaces.add(s.local.name); }
      return;
    }
    if (node.type === 'VariableDeclaration') {
      for (const d of node.declarations) {
        if (d.init) walk(d.init, gated, env, inInit);
        const init = unwrapExpr(d.init);
        if (init?.type === 'CallExpression' && init.callee?.type === 'Identifier' && init.callee.name === 'require' && init.arguments[0]?.type === 'Literal' && isSentrySpecifier(init.arguments[0].value)) {
          if (d.id.type === 'Identifier') sb.namespaces.add(d.id.name);
          if (d.id.type === 'ObjectPattern') for (const p of d.id.properties) addImp(objectPropName(p), p.value?.type === 'Identifier' ? p.value.name : null);
        }
        if (d.id?.type === 'Identifier' && d.init) { const b = classifyBinding(d.init, env); if (b) env.set(d.id.name, b); }
      }
      return;
    }
    if (node.type === 'AssignmentExpression') {
      walk(node.right, gated, env, inInit);
      if (node.operator === '=' && node.left?.type === 'Identifier') { const b = classifyBinding(node.right, env); if (b) env.set(node.left.name, b); else env.delete(node.left.name); }
      return;
    }
    if (node.type === 'IfStatement' || node.type === 'ConditionalExpression') {
      const nEnv = () => (node.type === 'IfStatement' ? new Map(env) : env);
      walk(node.test, gated, env, inInit);
      walk(node.consequent, gated || isPositiveConsent(node.test, env), nEnv(), inInit);
      if (node.alternate) walk(node.alternate, gated || isNegatedConsent(node.test, env), nEnv(), inInit);
      return;
    }
    if (node.type === 'LogicalExpression') {
      walk(node.left, gated, env, inInit);
      walk(node.right, node.operator === '&&' ? gated || isPositiveConsent(node.left, env) : (node.operator === '||' ? gated || isNegatedConsent(node.left, env) : gated), env, inInit);
      return;
    }
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      const fnEnv = new Map(env);
      for (const p of node.params || []) { const id = p.type === 'Identifier' ? p.name : (p.type === 'AssignmentPattern' && p.left?.type === 'Identifier' ? p.left.name : null); if (id) fnEnv.delete(id); }
      return walk(node.body, gated, fnEnv, inInit);
    }
    if (node.type === 'CallExpression') {
      if (matchesSentryCall(node.callee, sb.replayFns, 'replayIntegration', sb, inInit) && !gated) findings.push({ rule: 'security:sentry-unconditional-replay-integration', severity: 'BLOCKED', file, line: lineOf(node), message: 'replayIntegration() is invoked unconditionally outside a consent gate' });
      const isInit = matchesSentryCall(node.callee, sb.initFns, 'init', sb, false);
      const nextInInit = inInit || isInit || matchesSentryCall(node.callee, sb.addIntegrationFns, 'addIntegration', sb, false);
      if (isInit && node.arguments.length > 0) auditConfigArg(node.arguments[0], gated, env);
      walk(node.callee, gated, env, inInit);
      for (const a of node.arguments) walk(a, gated, env, nextInInit);
      return;
    }
    for (const [k, val] of Object.entries(node)) {
      if (k === 'type' || k === 'loc' || k === 'start' || k === 'end') continue;
      for (const item of Array.isArray(val) ? val : [val]) if (item && typeof item.type === 'string') walk(item, gated, env, inInit);
    }
  }
  walk(ast, false, new Map(), false);
  return findings;
}

function auditSentryConfigSource(filePath, sourceText) {
  const file = typeof filePath === 'string' && filePath ? filePath : '<memory>';
  if (typeof sourceText !== 'string') return makeNotChecked(file, 'UNREADABLE_SOURCE');
  const parsed = parseSentryAst(file, sourceText);
  if (!parsed.ok || !parsed.ast) return makeNotChecked(file, parsed.reason || 'PARSE_ERROR');
  const findings = analyzeSentryAst(parsed.ast, file);
  const verdict = findings.length > 0 ? 'BLOCKED' : 'PASSED';
  return { file, status: verdict, verdict, checked: true, unparsed: false, reason: findings.length > 0 ? 'UNGATED_TELEMETRY_ENABLED' : 'COMPLIANT', findings };
}

function isSentryConfigName(name) {
  const ext = path.extname(name);
  if (!ALLOWED_EXTS.has(ext)) return false;
  const base = name.slice(0, -ext.length);
  return base === 'instrumentation' || base === 'instrumentation-client' || (base.startsWith('sentry.') && base.endsWith('.config') && base.length > 'sentry..config'.length);
}

function auditRepoSentryConfigs(repoRoot) {
  const root = path.resolve(typeof repoRoot === 'string' && repoRoot ? repoRoot : '.'), files = [], findings = [];
  let unparsedFiles = 0;
  const recordUnparsed = (f, r) => { unparsedFiles += 1; files.push(makeNotChecked(f, r)); };
  for (const subdir of CANDIDATE_SUBDIRS) {
    const dirPath = subdir ? path.join(root, subdir) : root;
    const stRes = safeIo(() => (subdir ? fs.lstatSync(dirPath) : fs.statSync(dirPath)));
    if (!stRes.ok || !stRes.value.isDirectory() || (subdir && stRes.value.isSymbolicLink())) {
      if (!subdir) return makeRepoReport('NOT CHECKED', 'UNREADABLE_DIRECTORY', root, [makeNotChecked('.', 'UNREADABLE_DIRECTORY')], [], 1);
      if (stRes.ok && stRes.value.isSymbolicLink()) recordUnparsed(subdir, 'UNSAFE_OR_UNREADABLE_DIRECTORY');
      else if (!stRes.ok && stRes.err.code !== 'ENOENT' && stRes.err.code !== 'ENOTDIR') recordUnparsed(subdir, 'UNREADABLE_DIRECTORY');
      continue;
    }
    const dirRes = safeIo(() => fs.readdirSync(dirPath).filter(isSentryConfigName).sort());
    if (!dirRes.ok) { recordUnparsed(subdir || '.', 'UNREADABLE_DIRECTORY'); continue; }
    for (const name of dirRes.value) {
      const abs = path.join(dirPath, name), rel = subdir ? path.join(subdir, name) : name;
      const fst = safeIo(() => fs.lstatSync(abs));
      if (!fst.ok || fst.value.isSymbolicLink() || !fst.value.isFile() || fst.value.size > MAX_FILE_BYTES) { recordUnparsed(rel, 'UNSAFE_OR_UNREADABLE_FILE'); continue; }
      const txt = safeIo(() => fs.readFileSync(abs, 'utf8'));
      if (!txt.ok) { recordUnparsed(rel, 'UNREADABLE_FILE'); continue; }
      const res = auditSentryConfigSource(rel, txt.value);
      if (res.status === 'NOT CHECKED') unparsedFiles += 1;
      files.push(res); findings.push(...res.findings);
    }
  }
  if (files.length === 0) return makeRepoReport('NOT CHECKED', 'NO_SENTRY_CONFIG_FILES', root, [], [], 0);
  const status = findings.length > 0 ? 'BLOCKED' : (unparsedFiles > 0 ? 'NOT CHECKED' : 'PASSED');
  return makeRepoReport(status, status === 'BLOCKED' ? 'UNGATED_TELEMETRY_ENABLED' : (status === 'NOT CHECKED' ? 'UNPARSED_CONFIG_FILES' : 'ALL_CONFIGS_COMPLIANT'), root, files, findings, unparsedFiles);
}

module.exports = { DEFAULT_REQUIRED_VERSION, CONSENT_GATE_IDENTIFIERS, evaluateTelemetryConsent, buildSentryReplayOptions, auditSentryConfigSource, auditRepoSentryConfigs };
