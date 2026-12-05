'use strict';

/**
 * AST-backed Obfuscated & Reconstructed Vendor Credential Prover for JS/TS/JSX/TSX.
 *
 * Line-based regex secret scanners are blind to static string reconstruction used to
 * wrap long credentials or evade detection:
 *   - Split string concatenation: `'sk_live_' + '51AbCdEf...'`
 *   - Local constant folding: `const PFX = 'ghp_'; const token = PFX + 'A1b2C3...'`
 *   - Static template literals: `` `sk-ant-api03-${'...'}` ``
 *   - Array join assembly: `['AKIA', 'IOSF', 'ODNN', '7ABC', 'DEFG'].join('')`
 *   - Static Base64 decoding: `Buffer.from('...', 'base64').toString('utf8')` / `atob('...')`
 *
 * Uses the shared `ParseIndex` (Acorn for JS, TypeScript compiler API adapted via
 * `ts-estree-adapter`, with Node's built-in `stripTypeScriptTypes` fallback when
 * optional `typescript` peer is absent). Pure static AST evaluation — zero code
 * execution. Never flags `RegExp` literals or `new RegExp(...)` constructor args.
 */

const path = require('path');
const { tsToEstree } = require('./ts-estree-adapter');
const { honoured } = require('./inline-markers');

const JS_TS_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts']);
const TS_STRIPPABLE_EXTS = new Set(['.ts', '.mts', '.cts']);

// Fast O(1) pre-filter: only parse AST when the file contains at least one
// string-reconstruction or base64-decoding construct.
const RECONSTRUCTION_RE = /(?:\+|\$\{|\.join\s*\(|Buffer\.from\s*\(|\batob\s*\()/;
const BASE64_BODY_RE = /^[A-Za-z0-9+/=\s]{16,1024}$/;
const PEM_WITH_BODY_RE = /-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY(?: BLOCK)?-----[\s\r\n]*[A-Za-z0-9+/]{32,}/;

let _acorn;
function loadAcorn() {
  if (_acorn !== undefined) return _acorn;
  try {
    _acorn = require('acorn');
  } catch (err) {
    _acorn = err ? null : null;
  }
  return _acorn;
}

let _ts;
function loadTypeScript() {
  if (_ts !== undefined) return _ts;
  try {
    _ts = require('typescript');
  } catch (err) {
    _ts = err ? null : null;
  }
  return _ts;
}

let _stripTs;
function loadStripTypeScriptTypes() {
  if (_stripTs !== undefined) return _stripTs;
  try {
    const mod = require('module');
    _stripTs = typeof mod.stripTypeScriptTypes === 'function' ? mod.stripTypeScriptTypes : null;
  } catch (err) {
    _stripTs = err ? null : null;
  }
  return _stripTs;
}

function tryAcornParse(acorn, source, opts) {
  try {
    return acorn.parse(source, { ...opts, sourceType: 'module' });
  } catch (moduleErr) {
    if (!moduleErr) return null;
    try {
      return acorn.parse(source, { ...opts, sourceType: 'script' });
    } catch (scriptErr) {
      return scriptErr ? null : null;
    }
  }
}

function parseToEstree(filePath, content, parseIndex) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (!JS_TS_EXTS.has(ext)) return null;

  if (parseIndex && typeof parseIndex.parse === 'function') {
    const parsed = parseIndex.parse(filePath, content);
    if (parsed && parsed.ok && parsed.ast) {
      if (parsed.dialect === 'estree') return parsed.ast;
      if (parsed.dialect === 'typescript') {
        const ts = loadTypeScript();
        if (ts) return tsToEstree(parsed.ast, parsed.ast, ts);
      }
    }
  }

  const acorn = loadAcorn();
  if (!acorn) return null;
  const baseOpts = {
    ecmaVersion: 'latest',
    locations: true,
    ranges: true,
    allowHashBang: true,
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    allowImportExportEverywhere: true,
  };

  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return tryAcornParse(acorn, content, baseOpts);
  }
  if (TS_STRIPPABLE_EXTS.has(ext)) {
    const strip = loadStripTypeScriptTypes();
    if (!strip) return null;
    let stripped = null;
    try {
      stripped = strip(content, { mode: 'strip' });
    } catch (stripErr) {
      stripped = stripErr ? null : null;
    }
    if (stripped !== null) return tryAcornParse(acorn, stripped, baseOpts);
  }
  return null;
}

function lineOf(node) {
  return (node && node.loc && node.loc.start && node.loc.start.line) || 1;
}

function decodeStaticBase64(str) {
  const cleaned = String(str || '').replace(/\s+/g, '');
  if (!BASE64_BODY_RE.test(cleaned) || cleaned.length % 4 !== 0) return null;
  try {
    const buf = Buffer.from(cleaned, 'base64');
    const decoded = buf.toString('utf8');
    // Reject binary garbage (control chars other than tab/newline/CR)
    for (let i = 0; i < decoded.length; i += 1) {
      const c = decoded.charCodeAt(i);
      if (c < 9 || (c > 13 && c < 32) || c === 65533) return null;
    }
    return decoded;
  } catch (err) {
    return err ? null : null;
  }
}

function isBase64EncodingArg(node) {
  return Boolean(
    node && node.type === 'Literal' && typeof node.value === 'string'
    && /^base64(?:url)?$/i.test(node.value)
  );
}

/**
 * Evaluate a static string expression with provenance (`reconstructed: true` whenever
 * the value was assembled via concat, template interpolation, identifier folding,
 * array join, or base64 decoding rather than a single plain literal).
 */
function evalStaticString(node, bindings, visited = new Set(), depth = 0) {
  if (!node || depth > 12) return null;

  if (node.type === 'Literal' && typeof node.value === 'string' && !node.regex) {
    return { value: node.value, reconstructed: false, via: 'literal' };
  }

  if (node.type === 'Identifier' && bindings.has(node.name) && !visited.has(node.name)) {
    const nextVisited = new Set(visited);
    nextVisited.add(node.name);
    const res = evalStaticString(bindings.get(node.name), bindings, nextVisited, depth + 1);
    if (!res) return null;
    return { value: res.value, reconstructed: true, via: res.reconstructed ? res.via : 'const-fold' };
  }

  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = evalStaticString(node.left, bindings, visited, depth + 1);
    if (!left) return null;
    const right = evalStaticString(node.right, bindings, visited, depth + 1);
    if (!right) return null;
    const combined = left.value + right.value;
    if (combined.length > 4096) return null;
    return { value: combined, reconstructed: true, via: 'concat' };
  }

  if (node.type === 'TemplateLiteral') {
    if (!node.expressions || node.expressions.length === 0) {
      const q = node.quasis && node.quasis[0];
      const val = (q && q.value && (q.value.cooked ?? q.value.raw)) || '';
      return { value: val, reconstructed: false, via: 'literal' };
    }
    let out = '';
    for (let i = 0; i < node.quasis.length; i += 1) {
      const q = node.quasis[i];
      out += (q && q.value && (q.value.cooked ?? q.value.raw)) || '';
      if (i < node.expressions.length) {
        const part = evalStaticString(node.expressions[i], bindings, visited, depth + 1);
        if (!part) return null;
        out += part.value;
      }
      if (out.length > 4096) return null;
    }
    return { value: out, reconstructed: true, via: 'template' };
  }

  if (node.type === 'CallExpression' && node.callee) {
    // ['sk_live_', '51...'].join('')
    if (
      node.callee.type === 'MemberExpression' && !node.callee.computed
      && node.callee.property && node.callee.property.type === 'Identifier'
      && node.callee.property.name === 'join'
      && node.callee.object && node.callee.object.type === 'ArrayExpression'
    ) {
      let sep = ',';
      if (node.arguments && node.arguments.length >= 1) {
        const sepRes = evalStaticString(node.arguments[0], bindings, visited, depth + 1);
        if (!sepRes) return null;
        sep = sepRes.value;
      }
      const parts = [];
      for (const el of node.callee.object.elements || []) {
        if (!el) return null;
        const part = evalStaticString(el, bindings, visited, depth + 1);
        if (!part) return null;
        parts.push(part.value);
      }
      const joined = parts.join(sep);
      if (joined.length > 4096) return null;
      return { value: joined, reconstructed: true, via: 'array-join' };
    }

    // atob('...')
    if (node.callee.type === 'Identifier' && node.callee.name === 'atob' && node.arguments && node.arguments.length === 1) {
      const arg = evalStaticString(node.arguments[0], bindings, visited, depth + 1);
      if (!arg) return null;
      const decoded = decodeStaticBase64(arg.value);
      if (decoded === null) return null;
      return { value: decoded, reconstructed: true, via: 'base64' };
    }

    // Buffer.from('...', 'base64')
    if (
      node.callee.type === 'MemberExpression' && !node.callee.computed
      && node.callee.object && node.callee.object.type === 'Identifier' && node.callee.object.name === 'Buffer'
      && node.callee.property && node.callee.property.type === 'Identifier' && node.callee.property.name === 'from'
      && node.arguments && node.arguments.length >= 2 && isBase64EncodingArg(node.arguments[1])
    ) {
      const arg = evalStaticString(node.arguments[0], bindings, visited, depth + 1);
      if (!arg) return null;
      const decoded = decodeStaticBase64(arg.value);
      if (decoded === null) return null;
      return { value: decoded, reconstructed: true, via: 'base64' };
    }

    // Buffer.from('...', 'base64').toString('utf8')
    if (
      node.callee.type === 'MemberExpression' && !node.callee.computed
      && node.callee.property && node.callee.property.type === 'Identifier' && node.callee.property.name === 'toString'
      && node.callee.object && node.callee.object.type === 'CallExpression'
    ) {
      const inner = evalStaticString(node.callee.object, bindings, visited, depth + 1);
      if (inner && inner.via === 'base64') return inner;
    }
  }

  return null;
}

function isRegExpConstructor(node) {
  if (!node) return false;
  if ((node.type === 'NewExpression' || node.type === 'CallExpression')
    && node.callee && node.callee.type === 'Identifier' && node.callee.name === 'RegExp') {
    return true;
  }
  return false;
}

const MAX_AST_DEPTH = 128;
const MAX_AST_NODES = 100000;

function walkAst(root, fn) {
  if (!root || typeof root !== 'object') return;
  const visited = new WeakSet();
  const stack = [{ node: root, parent: null, depth: 0 }];
  let visitedNodes = 0;

  while (stack.length > 0) {
    const { node, parent, depth } = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) {
        const item = node[i];
        if (item && typeof item === 'object') stack.push({ node: item, parent, depth });
      }
      continue;
    }
    if (typeof node.type !== 'string') continue;
    if (visited.has(node)) continue;
    visited.add(node);
    if (depth > MAX_AST_DEPTH || visitedNodes >= MAX_AST_NODES) continue;
    if (isRegExpConstructor(node)) continue; // never scan regex pattern assembly
    visitedNodes += 1;

    fn(node, parent);

    const keys = Object.keys(node);
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const key = keys[i];
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'parent') continue;
      const child = node[key];
      if (child && typeof child === 'object') {
        stack.push({ node: child, parent: node, depth: depth + 1 });
      }
    }
  }
}

/**
 * Find vendor-shaped credentials reconstructed by AST expressions (concat, template,
 * constant folding, array join, or static base64 decoding) in a JS/TS/JSX/TSX file.
 *
 * @param {string} filePath
 * @param {string} content
 * @param {{ parseIndex?: import('./parse-index').ParseIndex, vendorPatterns: Array<{ type: string, regex: RegExp }> }} options
 * @returns {Array<{ type: string, line: number, match: string, via: string }>}
 */
function findAstReconstructedSecrets(filePath, content, options = {}) {
  if (!content || !RECONSTRUCTION_RE.test(content)) return [];
  const vendorPatterns = options.vendorPatterns || [];
  if (vendorPatterns.length === 0) return [];

  const ast = parseToEstree(filePath, content, options.parseIndex);
  if (!ast) return [];

  // Pass 1: collect local string variable bindings (skipping bindings whose
  // declaration line is explicitly marked `secrets-ok` / `gitleaks:allow`).
  const lines = content.split(/\r?\n/);
  const bindings = new Map();
  walkAst(ast, (node) => {
    if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'Identifier' && node.init) {
      const declLine = lineOf(node);
      const lnText = lines[declLine - 1] || '';
      const prevText = declLine > 1 ? (lines[declLine - 2] || '') : '';
      if (
        honoured('secrets-ok', /\bsecrets-ok\b/.test(lnText) || /\bsecrets-ok\b/.test(prevText))
        || honoured('gitleaks:allow', /\bgitleaks:allow\b/i.test(lnText) || /\bgitleaks:allow\b/i.test(prevText))
      ) {
        return;
      }
      if (!bindings.has(node.id.name)) {
        bindings.set(node.id.name, node.init);
      }
    }
  });

  // Pass 2: evaluate root candidate reconstructed expressions (skip inner sub-nodes of a
  // parent `+` or `.toString()` chain to avoid duplicate findings on the same expression).
  const hits = [];
  const seen = new Set();

  walkAst(ast, (node, parent) => {
    const isCandidate = (
      (node.type === 'BinaryExpression' && node.operator === '+' && !(parent && parent.type === 'BinaryExpression' && parent.operator === '+'))
      || (node.type === 'TemplateLiteral' && node.expressions && node.expressions.length > 0)
      || (node.type === 'CallExpression')
    );
    if (!isCandidate) return;

    // If this CallExpression is `Buffer.from(..., 'base64')` wrapped directly in `.toString(...)`,
    // evaluate at the outer `.toString()` node once.
    if (
      parent && parent.type === 'MemberExpression' && parent.object === node
      && parent.property && parent.property.type === 'Identifier' && parent.property.name === 'toString'
    ) {
      return;
    }

    const res = evalStaticString(node, bindings);
    if (!res || !res.reconstructed || !res.value || res.value.length < 12) return;

    const line = lineOf(node);
    for (const pattern of vendorPatterns) {
      pattern.regex.lastIndex = 0;
      const m = pattern.regex.exec(res.value);
      pattern.regex.lastIndex = 0;
      if (!m || !m[0]) continue;
      // A bare PEM header scaffold (`"-----BEGIN " + "RSA PRIVATE KEY-----"`) with
      // no key body after it is a parser/formatter marker, not private key material.
      if (pattern.type === 'Private Key' && !PEM_WITH_BODY_RE.test(res.value)) continue;
      const dedupKey = `${pattern.type}:${line}`;
      if (seen.has(dedupKey)) break;
      seen.add(dedupKey);
      hits.push({
        type: pattern.type,
        line,
        match: m[0],
        via: res.via,
      });
      break;
    }
  });

  return hits;
}

module.exports = {
  findAstReconstructedSecrets,
};
