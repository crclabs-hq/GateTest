'use strict';

/**
 * AST prover for CWE-321, a hard-coded cryptographic key in JS/TS.
 *
 * A string, Buffer or hex literal (or a `const` bound to one in the same
 * scope chain) that reaches the KEY argument of a crypto call:
 *   createCipheriv / createDecipheriv (arg 1), createHmac (arg 1),
 *   jwt.sign / jwt.verify secret (arg 1), crypto.subtle.importKey('raw', key),
 *   CryptoJS.AES.encrypt / decrypt key (arg 1) and CryptoJS.Hmac* key (arg 1).
 *
 * Quiet by construction: a key from process.env, a KMS or vault call, a
 * function parameter, randomBytes or a file read is not a literal. A name
 * shadowed by a parameter or a non-literal binding is not the outer const.
 * A PEM PUBLIC KEY / CERTIFICATE literal given to jwt.verify is a
 * verification key, not a secret.
 *
 * Parsing is full-fidelity acorn (TypeScript goes through Node's own type
 * stripping first, which preserves line numbers); a file that cannot be parsed
 * returns { ok: false } so the caller reports it as not checked.
 */

const path = require('path');

const CANDIDATE_RE = /createCipheriv|createDecipheriv|createHmac|importKey|CryptoJS|crypto-js|jsonwebtoken|\bjwt\b|\bsign\b|\bverify\b|\bHmac/;
const TS_EXTS = new Set(['.ts', '.mts', '.cts']);
const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '']);
const CIPHER_OBJECTS = new Set(['AES', 'DES', 'TripleDES', 'Rabbit', 'RC4', 'RC4Drop']);
const HMAC_RE = /^Hmac(?:MD5|SHA(?:1|3|224|256|384|512)|RIPEMD160)$/;
// Public verification material: a PEM public key or certificate, or an OpenSSH public key. Never a secret.
const PUBLIC_MATERIAL_RE = /^\s*(?:-----BEGIN (?:RSA |EC )?(?:PUBLIC KEY|CERTIFICATE)-----|(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-nistp\d+)\s)/;
// Documented HMAC-Extract KDF domain-separation labels where the secret is fed to .update() (e.g. Telegram WebAppData).
const PUBLIC_HMAC_SALT_RE = /^WebAppData$/;
const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const BLOCK_TYPES = new Set(['BlockStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'CatchClause', 'SwitchStatement', 'StaticBlock']);
const MAX_AST_DEPTH = 128;

let _acorn;
let _strip;
function loadAcorn() {
  if (_acorn === undefined) { try { _acorn = require('acorn'); } catch { _acorn = null; } }
  return _acorn;
}
function loadStrip() {
  if (_strip === undefined) {
    try { const m = require('module'); _strip = typeof m.stripTypeScriptTypes === 'function' ? m.stripTypeScriptTypes : null; } catch { _strip = null; }
  }
  return _strip;
}

function parse(code, filePath) {
  const acorn = loadAcorn();
  if (!acorn) return { ok: false, reason: 'parser_unavailable' };
  const ext = path.extname(String(filePath || '')).toLowerCase();
  let src = code;
  if (TS_EXTS.has(ext)) {
    const strip = loadStrip();
    if (!strip) return { ok: false, reason: 'parser_unavailable' };
    try { src = strip(code, { mode: 'strip' }); } catch { return { ok: false, reason: 'parse_error' }; }
  } else if (!JS_EXTS.has(ext)) {
    return { ok: false, reason: 'unsupported_language' };
  }
  const opts = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true };
  for (const sourceType of ext === '.cjs' ? ['script'] : ['module', 'script']) {
    try { return { ok: true, program: acorn.parse(src, { ...opts, sourceType }) }; } catch { /* error-ok: try the other source type, then report parse_error */ }
  }
  return { ok: false, reason: 'parse_error' };
}

function patternNames(p, out = [], depth = 0) {
  if (!p || depth > MAX_AST_DEPTH) return out;
  if (p.type === 'Identifier') out.push(p.name);
  else if (p.type === 'ObjectPattern') for (const x of p.properties) patternNames(x.type === 'RestElement' ? x.argument : x.value, out, depth + 1);
  else if (p.type === 'ArrayPattern') for (const x of p.elements) patternNames(x, out, depth + 1);
  else if (p.type === 'RestElement') patternNames(p.argument, out, depth + 1);
  else if (p.type === 'AssignmentPattern') patternNames(p.left, out, depth + 1);
  return out;
}

const isStringLit = (n) => n && n.type === 'Literal' && typeof n.value === 'string';
const isNumberLit = (n) => n && n.type === 'Literal' && typeof n.value === 'number';
const propName = (m) => (m && m.type === 'MemberExpression' && !m.computed && m.property.type === 'Identifier' ? m.property.name : null);
const rootOf = (n) => { let c = n; while (c && c.type === 'MemberExpression') c = c.object; return c && c.type === 'Identifier' ? c.name : null; };

/** Local names bound to the modules whose APIs are sinks, from require() and import. */
function collectImports(program) {
  const imp = { jwt: new Set(['jwt', 'jsonwebtoken']), jwtBare: new Map(), cryptoJs: new Set(['CryptoJS']), cipherObjs: new Set(), bare: new Map() };
  const note = (spec, local, imported) => {
    if (spec === 'jsonwebtoken') {
      if (imported === 'default' || imported === '*') imp.jwt.add(local);
      else if (imported === 'sign' || imported === 'verify') imp.jwtBare.set(local, imported);
    } else if (spec === 'crypto-js') {
      if (imported === 'default' || imported === '*') imp.cryptoJs.add(local);
      else if (CIPHER_OBJECTS.has(imported)) imp.cipherObjs.add(local);
    } else if (/^crypto-js\/(?:aes|tripledes|rabbit|rc4)$/.test(spec)) imp.cipherObjs.add(local);
    else if (spec === 'crypto' || spec === 'node:crypto') imp.bare.set(local, imported);
  };
  let depthExceeded = false;
  (function scan(n, depth) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const item of n) scan(item, depth); return; }
    if (depth > MAX_AST_DEPTH) { depthExceeded = true; return; }
    if (n.type === 'ImportDeclaration') {
      for (const s of n.specifiers) {
        note(String(n.source.value), s.local.name, s.type === 'ImportSpecifier' ? s.imported.name : s.type === 'ImportNamespaceSpecifier' ? '*' : 'default');
      }
    } else if (n.type === 'VariableDeclarator' && n.init && n.init.type === 'CallExpression'
      && n.init.callee.type === 'Identifier' && n.init.callee.name === 'require' && isStringLit(n.init.arguments[0])) {
      const spec = n.init.arguments[0].value;
      if (n.id.type === 'Identifier') note(spec, n.id.name, 'default');
      else if (n.id.type === 'ObjectPattern') {
        for (const p of n.id.properties) if (p.type === 'Property' && p.key.type === 'Identifier' && p.value.type === 'Identifier') note(spec, p.value.name, p.key.name);
      }
    }
    for (const k of Object.keys(n)) if (k !== 'loc') { const v = n[k]; if (v && typeof v === 'object') scan(v, depth + 1); }
  }(program, 0));
  imp.depthExceeded = depthExceeded;
  return imp;
}

class Scope {
  constructor(parent) { this.parent = parent; this.vars = new Map(); }
  find(name) { for (let s = this; s; s = s.parent) if (s.vars.has(name)) return s.vars.get(name); return undefined; }
}

/** Is this expression a literal key: a string/Buffer/hex/byte-array literal, or a const bound to one? */
function isLiteralKey(n, scope, depth = 0) {
  if (!n || depth > MAX_AST_DEPTH) return false;
  switch (n.type) {
    case 'Literal': return typeof n.value === 'string' && n.value.length > 0;
    case 'TemplateLiteral': return n.expressions.length === 0 && n.quasis[0].value.cooked.length > 0;
    case 'BinaryExpression': return n.operator === '+' && isLiteralKey(n.left, scope, depth + 1) && isLiteralKey(n.right, scope, depth + 1);
    case 'Identifier': return ['lit', 'pub'].includes(scope.find(n.name));
    case 'ArrayExpression': return n.elements.length > 0 && n.elements.every(isNumberLit);
    case 'NewExpression': return n.callee.type === 'Identifier' && /^(?:Uint8Array|Buffer)$/.test(n.callee.name) && n.arguments.length > 0 && isLiteralKey(n.arguments[0], scope, depth + 1);
    case 'CallExpression': {
      const c = n.callee;
      const p = propName(c);
      if (p === 'from' && c.object.type === 'Identifier' && /^(?:Buffer|Uint8Array)$/.test(c.object.name)) return isLiteralKey(n.arguments[0], scope, depth + 1);
      if (p === 'encode' && c.object.type === 'NewExpression' && c.object.callee.type === 'Identifier' && c.object.callee.name === 'TextEncoder') return isLiteralKey(n.arguments[0], scope, depth + 1);
      if (p === 'parse' && propName(c.object) && c.object.object && propName(c.object.object) === 'enc') return isLiteralKey(n.arguments[0], scope, depth + 1);
      return false;
    }
    default: return false;
  }
}

/** Is this expression public verification material, resolved through a const binding? */
function isPublicValue(n, scope, depth = 0) {
  if (!n || depth > MAX_AST_DEPTH) return false;
  if (n.type === 'Literal') return typeof n.value === 'string' && PUBLIC_MATERIAL_RE.test(n.value);
  if (n.type === 'TemplateLiteral') return n.expressions.length === 0 && PUBLIC_MATERIAL_RE.test(n.quasis[0].value.cooked);
  if (n.type === 'Identifier') return scope.find(n.name) === 'pub';
  if (n.type === 'BinaryExpression') return n.operator === '+' && isPublicValue(n.left, scope, depth + 1);
  if (n.type === 'CallExpression' && propName(n.callee) === 'from') return isPublicValue(n.arguments[0], scope, depth + 1);
  return false;
}

/** Is this expression a documented public HMAC-Extract KDF salt literal (e.g. Telegram WebAppData)? */
function isPublicHmacSalt(n, depth = 0) {
  if (!n || depth > MAX_AST_DEPTH) return false;
  if (n.type === 'Literal') return typeof n.value === 'string' && PUBLIC_HMAC_SALT_RE.test(n.value);
  if (n.type === 'TemplateLiteral') return n.expressions.length === 0 && PUBLIC_HMAC_SALT_RE.test(n.quasis[0].value.cooked);
  if (n.type === 'CallExpression' && propName(n.callee) === 'from') return isPublicHmacSalt(n.arguments[0], depth + 1);
  return false;
}

/** The key argument and a label when `call` is a crypto sink, else null. */
function sinkOf(call, imp) {
  const c = call.callee;
  const args = call.arguments;
  if (c.type === 'Identifier') {
    const imported = imp.bare.get(c.name) || c.name;
    if (/^(?:createCipheriv|createDecipheriv|createHmac)$/.test(imported)) return { label: imported, key: args[1] };
    const j = imp.jwtBare.get(c.name);
    if (j) return { label: `jwt.${j}`, key: args[1], jwt: true, verify: j === 'verify' };
    return null;
  }
  const p = propName(c);
  if (!p) return null;
  if (/^(?:createCipheriv|createDecipheriv|createHmac)$/.test(p)) return { label: p, key: args[1] };
  if ((p === 'sign' || p === 'verify') && c.object.type === 'Identifier' && imp.jwt.has(c.object.name)) return { label: `jwt.${p}`, key: args[1], jwt: true, verify: p === 'verify' };
  const fmt = args[0];
  if (p === 'importKey' && (propName(c.object) === 'subtle' || (c.object.type === 'Identifier' && c.object.name === 'subtle'))
    && isStringLit(fmt) && fmt.value === 'raw') return { label: 'subtle.importKey', key: args[1] };
  if ((p === 'encrypt' || p === 'decrypt') && c.object.type === 'Identifier' && imp.cipherObjs.has(c.object.name)) return { label: `CryptoJS.${p}`, key: args[1] };
  if ((p === 'encrypt' || p === 'decrypt') && propName(c.object) && CIPHER_OBJECTS.has(propName(c.object)) && imp.cryptoJs.has(rootOf(c.object))) {
    return { label: `CryptoJS.${propName(c.object)}.${p}`, key: args[1] };
  }
  if (HMAC_RE.test(p) && c.object.type === 'Identifier' && imp.cryptoJs.has(c.object.name)) return { label: `CryptoJS.${p}`, key: args[1] };
  return null;
}

/**
 * Analyze one JS/TS source file.
 * @param {string} code
 * @param {string} filePath
 * @returns {{ ok: boolean, reason?: string, findings: Array<{ id: string, sink: string, jwt: boolean, line: number }> }}
 */
function analyzeJsCryptoKeys(code, filePath) {
  if (!CANDIDATE_RE.test(code)) return { ok: true, findings: [] };
  const parsed = parse(code, filePath);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, findings: [] };
  const imp = collectImports(parsed.program);
  const findings = [];

  function declare(scope, names) { for (const n of names) scope.vars.set(n, 'other'); }
  function hoist(scope, stmts) {
    for (const s of stmts || []) {
      const d = s && s.type === 'ExportNamedDeclaration' && s.declaration ? s.declaration : s;
      if (!d) continue;
      if (d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') { if (d.id) scope.vars.set(d.id.name, 'other'); }
      else if (d.type === 'VariableDeclaration') for (const x of d.declarations) declare(scope, patternNames(x.id));
    }
  }

  let depthExceeded = Boolean(imp.depthExceeded);
  function walk(n, scope, depth = 0) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const c of n) walk(c, scope, depth); return; }
    if (depth > MAX_AST_DEPTH) { depthExceeded = true; return; }
    if (FUNCTION_TYPES.has(n.type)) {
      const inner = new Scope(scope);
      if (n.type === 'FunctionExpression' && n.id) inner.vars.set(n.id.name, 'other');
      for (const p of n.params) { declare(inner, patternNames(p)); walk(p, inner, depth + 1); }
      if (n.body.type === 'BlockStatement') { hoist(inner, n.body.body); walk(n.body.body, inner, depth + 1); } else walk(n.body, inner, depth + 1);
      return;
    }
    if (BLOCK_TYPES.has(n.type)) {
      const inner = new Scope(scope);
      if (n.type === 'CatchClause' && n.param) declare(inner, patternNames(n.param));
      if (n.type === 'BlockStatement') hoist(inner, n.body);
      for (const k of Object.keys(n)) if (k !== 'loc') walk(n[k], inner, depth + 1);
      return;
    }
    if (n.type === 'VariableDeclaration') {
      for (const d of n.declarations) {
        walk(d.init, scope, depth + 1);
        const names = patternNames(d.id);
        if (n.kind === 'const' && d.id.type === 'Identifier' && isLiteralKey(d.init, scope)) scope.vars.set(d.id.name, isPublicValue(d.init, scope) ? 'pub' : 'lit');
        else declare(scope, names);
      }
      return;
    }
    if (n.type === 'CallExpression') {
      const sink = sinkOf(n, imp);
      if (sink && sink.key && isLiteralKey(sink.key, scope)
        && !(sink.verify && isPublicValue(sink.key, scope))
        && !(sink.label === 'createHmac' && isPublicHmacSalt(sink.key))) {
        findings.push({ id: 'hardcoded-crypto-key', sink: sink.label, jwt: Boolean(sink.jwt), line: n.loc.start.line });
      }
    }
    for (const k of Object.keys(n)) if (k !== 'loc') { const v = n[k]; if (v && typeof v === 'object') walk(v, scope, depth + 1); }
  }

  const top = new Scope(null);
  hoist(top, parsed.program.body);
  walk(parsed.program.body, top, 0);
  return depthExceeded ? { ok: false, reason: 'depth_exceeded', findings } : { ok: true, findings };
}

module.exports = { analyzeJsCryptoKeys };
