'use strict';

/**
 * AST-backed cookie & session-security config prover for JS/TS.
 *
 * Uses `ParseIndex` (Acorn ESTree / TypeScript Compiler API) with a built-in
 * Node type-strip + Acorn fallback so TS files are still AST-parsed even when
 * the optional `typescript` package is absent.
 *
 * Closes regex blind spots while eliminating false positives on TS types:
 *   - Constant/variable indirection & shorthand properties (`const httpOnly = false; { httpOnly }`,
 *     `const secret = 'change' + 'me'; session({ secret })`, `opts.secure = false`)
 *   - Indirect `session(cfg)` calls where `cfg` is a local object binding lacking `secure`
 *   - Static `sameSite: 'none'` without `secure: true` in the same cookie options object
 *   - Ignores TypeScript `interface` / `type` declarations (`interface Opts { httpOnly: false }`)
 */

const path = require('path');

const JS_EXTS = new Set(['.js', '.mjs', '.cjs']);
const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.jsx']);

const CANDIDATE_RE = /\b(?:httpOnly|secure|secret|sameSite|session)\b/i;
const WEAK_SECRET_VALUE_RE = /^(?:changeme|secret|default|password|keyboard cat|test|mysecret|sessionsecret|session-secret|abcd1234|foo|bar|change[_-]?me|your[_-]?secret[_-]?here|replace[_-]?me|abc|abc123|abcdef|1234|123456|12345678|qwerty)$/i;
const COOKIE_SETTER_RE = /^(?:setCookie|cookie|set)$/;

const UNKNOWN = Symbol('unknown');

let _acorn;
let _acornJsx;
let _stripTs;

function loadAcorn() {
  if (_acorn === undefined) { try { _acorn = require('acorn'); } catch { _acorn = null; } }
  return _acorn;
}
function loadAcornJsx() {
  if (_acornJsx === undefined) { try { _acornJsx = require('acorn-jsx'); } catch { _acornJsx = null; } }
  return _acornJsx;
}
function loadStripTs() {
  if (_stripTs === undefined) {
    try {
      const m = require('module');
      _stripTs = typeof m.stripTypeScriptTypes === 'function' ? m.stripTypeScriptTypes : null;
    } catch { _stripTs = null; }
  }
  return _stripTs;
}

function parseAcorn(code, ext, useJsx) {
  const acorn = loadAcorn();
  if (!acorn) return { ok: false, reason: 'parser_unavailable' };
  let parser = acorn;
  if (useJsx) {
    const jsx = loadAcornJsx();
    if (jsx) parser = acorn.Parser.extend(jsx());
  }
  const opts = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true };
  try { return { ok: true, program: parser.parse(code, { ...opts, sourceType: ext === '.cjs' ? 'script' : 'module' }) }; } catch {
    try { return { ok: true, program: parser.parse(code, { ...opts, sourceType: 'script' }) }; } catch { return { ok: false, reason: 'parse_error' }; }
  }
}

function parseProgram(code, filePath, options = {}) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (options.parseIndex && typeof options.parseIndex.parse === 'function') {
    const entry = options.parseIndex.parse(filePath, code);
    if (entry.ok && entry.dialect === 'estree' && entry.ast) return { ok: true, program: entry.ast };
  }
  if (JS_EXTS.has(ext) || !ext) return parseAcorn(code, ext, false);
  if (ext === '.jsx') {
    const r = parseAcorn(code, ext, true);
    if (r.ok) return r;
  }
  if (TS_EXTS.has(ext)) {
    if (ext === '.ts' || ext === '.mts' || ext === '.cts') {
      const stripTs = loadStripTs();
      if (stripTs) {
        try { return parseAcorn(stripTs(code, { mode: 'strip' }), ext, false); } catch { return { ok: false, reason: 'parse_error' }; }
      }
    }
    if (ext === '.tsx') {
      const stripTs = loadStripTs();
      if (stripTs) {
        try { return parseAcorn(stripTs(code, { mode: 'strip' }), ext, true); } catch { /* fall through */ }
      }
    }
    return { ok: false, reason: 'parser_unavailable' };
  }
  return { ok: false, reason: 'unsupported_language' };
}

function evalConst(node, env) {
  if (!node) return UNKNOWN;
  switch (node.type) {
    case 'Literal': return node.value;
    case 'TemplateLiteral':
      return node.expressions.length === 0 && node.quasis.length === 1 ? node.quasis[0].value.cooked : UNKNOWN;
    case 'Identifier':
      return env.has(node.name) ? env.get(node.name) : UNKNOWN;
    case 'UnaryExpression': {
      const v = evalConst(node.argument, env);
      if (v === UNKNOWN) return UNKNOWN;
      if (node.operator === '!') return !v;
      return UNKNOWN;
    }
    case 'BinaryExpression': {
      if (node.operator !== '+') return UNKNOWN;
      const l = evalConst(node.left, env);
      const r = evalConst(node.right, env);
      return typeof l === 'string' && typeof r === 'string' ? l + r : UNKNOWN;
    }
    case 'CallExpression': {
      if (node.callee && node.callee.type === 'Identifier' && node.callee.name === 'Boolean' && node.arguments.length === 1) {
        const v = evalConst(node.arguments[0], env);
        return v === UNKNOWN ? UNKNOWN : Boolean(v);
      }
      return UNKNOWN;
    }
    default: return UNKNOWN;
  }
}

function propKeyName(prop, env) {
  if (!prop || prop.type !== 'Property') return null;
  if (!prop.computed) {
    if (prop.key && prop.key.type === 'Identifier') return prop.key.name;
    if (prop.key && prop.key.type === 'Literal') return String(prop.key.value);
    return null;
  }
  const v = evalConst(prop.key, env);
  return typeof v === 'string' ? v : null;
}

function memberPropName(node, env) {
  if (!node || node.type !== 'MemberExpression') return null;
  if (!node.computed) return node.property && node.property.type === 'Identifier' ? node.property.name : null;
  const v = evalConst(node.property, env);
  return typeof v === 'string' ? v : null;
}

function enclosingCookieName(ancestors, env) {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const anc = ancestors[i];
    if (anc.type !== 'CallExpression') continue;
    const c = anc.callee;
    const calleeName = c && c.type === 'Identifier' ? c.name
      : (c && c.type === 'MemberExpression' && !c.computed && c.property && c.property.type === 'Identifier') ? c.property.name : null;
    if (!calleeName || !COOKIE_SETTER_RE.test(calleeName)) continue;
    const args = anc.arguments || [];
    // `setCookie(c, NAME, ...)` has context as arg 0 and cookie name as arg 1;
    // `res.cookie(NAME, ...)` / `cookies.set(NAME, ...)` has cookie name as arg 0.
    const candidates = calleeName === 'setCookie' && args.length >= 2 ? [args[1], args[0]] : [args[0], args[1]];
    for (const a of candidates) {
      const v = evalConst(a, env);
      if (typeof v === 'string' && v.length > 0) return v;
    }
  }
  return null;
}

function objectHasSecureKey(objNode) {
  if (!objNode || objNode.type !== 'ObjectExpression') return false;
  for (const p of objNode.properties || []) {
    if (p.type !== 'Property') continue;
    const k = !p.computed && p.key && p.key.type === 'Identifier' ? p.key.name
      : (!p.computed && p.key && p.key.type === 'Literal') ? String(p.key.value) : null;
    if (k === 'secure') return true;
    if (k === 'cookie' && p.value && p.value.type === 'ObjectExpression' && objectHasSecureKey(p.value)) return true;
  }
  return false;
}

/**
 * Analyze one JS/TS file for cookie & session-security misconfigurations.
 * @param {string} code
 * @param {string} filePath
 * @param {{ parseIndex?: object }} [options]
 */
function analyzeJsCookieSecurity(code, filePath, options = {}) {
  if (!CANDIDATE_RE.test(code)) return { ok: true, findings: [], sessionAbsentLines: [] };
  const parsed = parseProgram(code, filePath, options);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, findings: [], sessionAbsentLines: [] };

  const findings = [];
  const sessionAbsentLines = [];
  const seen = new Set();

  function emit(id, node, extra = {}) {
    const line = node && node.loc && node.loc.start ? node.loc.start.line : 1;
    const key = `${id}:${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ id, line, ...extra });
  }

  function walk(node, env, objBindings, ancestors) {
    if (!node || typeof node !== 'object') return;

    if (node.type === 'BlockStatement' || node.type === 'FunctionDeclaration'
      || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      const childEnv = new Map(env);
      const childObjs = new Map(objBindings);
      ancestors.push(node);
      if (Array.isArray(node.body)) {
        for (const stmt of node.body) walk(stmt, childEnv, childObjs, ancestors);
      } else if (node.body) {
        walk(node.body, childEnv, childObjs, ancestors);
      }
      ancestors.pop();
      return;
    }

    if (node.type === 'VariableDeclaration') {
      for (const decl of node.declarations || []) {
        if (decl.init) walk(decl.init, env, objBindings, ancestors);
        if (decl.id && decl.id.type === 'Identifier') {
          const val = evalConst(decl.init, env);
          if (val === UNKNOWN) env.delete(decl.id.name);
          else env.set(decl.id.name, val);
          if (decl.init && decl.init.type === 'ObjectExpression') objBindings.set(decl.id.name, decl.init);
          else objBindings.delete(decl.id.name);
        }
      }
      return;
    }

    if (node.type === 'AssignmentExpression' && node.operator === '=') {
      walk(node.right, env, objBindings, ancestors);
      if (node.left && node.left.type === 'Identifier') {
        const val = evalConst(node.right, env);
        if (val === UNKNOWN) env.delete(node.left.name);
        else env.set(node.left.name, val);
        if (node.right && node.right.type === 'ObjectExpression') objBindings.set(node.left.name, node.right);
        else objBindings.delete(node.left.name);
      } else if (node.left && node.left.type === 'MemberExpression') {
        const prop = memberPropName(node.left, env);
        const val = evalConst(node.right, env);
        if (prop === 'httpOnly' && val === false) emit('js-httponly-false', node, { cookieName: null });
        else if (prop === 'secure' && val === false) emit('js-secure-false', node);
        else if (prop === 'secret' && typeof val === 'string' && WEAK_SECRET_VALUE_RE.test(val)) emit('js-weak-secret', node, { value: val });
      }
      return;
    }

    if (node.type === 'CallExpression' && node.callee && node.callee.type === 'Identifier' && node.callee.name === 'session' && node.arguments.length >= 1) {
      const arg0 = node.arguments[0];
      const obj = arg0 && arg0.type === 'ObjectExpression' ? arg0
        : (arg0 && arg0.type === 'Identifier' && objBindings.has(arg0.name)) ? objBindings.get(arg0.name) : null;
      if (obj && !objectHasSecureKey(obj)) {
        const line = node.loc && node.loc.start ? node.loc.start.line : 1;
        sessionAbsentLines.push(line);
      }
    }

    if (node.type === 'ObjectExpression') {
      let sameSiteNoneNode = null;
      let hasSecureProp = false;
      for (const prop of node.properties || []) {
        if (prop.type !== 'Property') continue;
        const k = propKeyName(prop, env);
        if (!k) continue;
        const val = evalConst(prop.value, env);
        if (k === 'httpOnly' && val === false) {
          emit('js-httponly-false', prop, { cookieName: enclosingCookieName(ancestors, env) });
        } else if (k === 'secure') {
          hasSecureProp = true;
          if (val === false) emit('js-secure-false', prop);
        } else if (k === 'sameSite' && typeof val === 'string' && val.toLowerCase() === 'none') {
          sameSiteNoneNode = prop;
        } else if (k === 'secret' && typeof val === 'string' && WEAK_SECRET_VALUE_RE.test(val)) {
          emit('js-weak-secret', prop, { value: val });
        }
      }
      if (sameSiteNoneNode && !hasSecureProp) {
        emit('js-samesite-none-insecure', sameSiteNoneNode);
      }
      ancestors.push(node);
      for (const prop of node.properties || []) {
        if (prop.type === 'Property' && prop.value) walk(prop.value, env, objBindings, ancestors);
        else if (prop.type === 'SpreadElement' && prop.argument) walk(prop.argument, env, objBindings, ancestors);
      }
      ancestors.pop();
      return;
    }

    ancestors.push(node);
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'id' || key === 'params') continue;
      const val = node[key];
      if (Array.isArray(val)) { for (const child of val) walk(child, env, objBindings, ancestors); }
      else if (val && typeof val === 'object' && val.type) walk(val, env, objBindings, ancestors);
    }
    ancestors.pop();
  }

  walk(parsed.program, new Map(), new Map(), []);
  return { ok: true, findings, sessionAbsentLines };
}

module.exports = { analyzeJsCookieSecurity, WEAK_SECRET_VALUE_RE };
