'use strict';

/**
 * AST-backed Obfuscated, Reconstructed & Quiet-Shape Credential Prover for JS/TS/JSX/TSX
 * (plus line-expression fallback for non-JS languages and partial snippets).
 *
 * Pure static AST evaluation — zero code execution. Never flags RegExp construction.
 */

const path = require('path');
const { tsToEstree } = require('./ts-estree-adapter');
const { stripTypeScriptWithSourceMap, resolveOriginalLocation } = require('./ts-strip-sourcemap');
const { honoured } = require('./inline-markers');
const { buildIdentifierShapeFinder, extractQuotedSlot, quotedLiteralContinues } = require('./ast-secrets-shapes');

const JS_TS_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts']);
const TS_STRIPPABLE_EXTS = new Set(['.ts', '.mts', '.cts']);
const RECONSTRUCTION_RE = /(?:\+|\$\{|\.join\s*\(|Buffer\.from\s*\(|\batob\s*\()/;
const BASE64_BODY_RE = /^[A-Za-z0-9+/=\s]{16,1024}$/;
const PEM_WITH_BODY_RE = /-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY(?: BLOCK)?-----[\s\r\n]*[A-Za-z0-9+/]{32,}/;
const WRAP_NODE_TYPES = new Set(['ParenthesizedExpression', 'TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression']);

const _modCache = new Map();
function loadOptional(name) {
  if (_modCache.has(name)) return _modCache.get(name);
  let loaded = null;
  try {
    if (name === 'typescript') loaded = require('typescript');
    else if (name === 'acorn') loaded = require('acorn');
  } catch { loaded = null; }
  _modCache.set(name, loaded);
  return loaded;
}

function buildLineTable(source) {
  const starts = [0];
  const lengths = [];
  let lineStart = 0;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source.charCodeAt(i);
    if (ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029) {
      lengths.push(i - lineStart);
      if (ch === 13 && source.charCodeAt(i + 1) === 10) i += 1;
      lineStart = i + 1;
      starts.push(lineStart);
    }
  }
  lengths.push(source.length - lineStart);
  return { starts, lengths };
}

function remapPos(pos, sourceMap, lengths, bomShift, isEnd) {
  if (!pos || !Number.isInteger(pos.line) || pos.line < 1) return pos;
  const col = Number.isInteger(pos.column) && pos.column >= 0 ? pos.column : 0;
  let orig = sourceMap
    ? resolveOriginalLocation(sourceMap, { line: pos.line, column: col })
    : { line: pos.line, column: col };
  if (isEnd && sourceMap && typeof sourceMap.findEntry === 'function') {
    try {
      const entry = sourceMap.findEntry(pos.line - 1, col);
      if (entry && entry.generatedLine === pos.line - 1
        && Number.isInteger(entry.generatedColumn) && col > entry.generatedColumn) {
        orig = { line: orig.line, column: orig.column + (col - entry.generatedColumn) };
      }
    } catch {
      /* error-ok: unmapped end segment preserves resolved location */
    }
  }
  const line = Math.min(Math.max(1, orig.line), lengths.length);
  const adjustedCol = line === 1 ? orig.column + bomShift : orig.column;
  const maxCol = lengths[line - 1] || 0;
  return { line, column: Math.min(Math.max(0, adjustedCol), maxCol) };
}

function remapAstLocations(ast, originalSource, strippedCode, sourceMap) {
  const bomShift = typeof originalSource === 'string' && originalSource.charCodeAt(0) === 0xFEFF
    && typeof strippedCode === 'string' && !strippedCode.startsWith('\uFEFF') ? 1 : 0;
  if (!sourceMap && bomShift === 0) return ast;
  const { starts, lengths } = buildLineTable(originalSource);
  const toOffset = (pos) => {
    if (!pos || !Number.isInteger(pos.line) || pos.line < 1) return 0;
    const idx = Math.min(Math.max(0, pos.line - 1), starts.length - 1);
    const col = Number.isInteger(pos.column) && pos.column >= 0 ? pos.column : 0;
    return Math.min(originalSource.length, starts[idx] + col);
  };
  const visitedNodes = new WeakSet();
  const visitedLocs = new WeakSet();
  const stack = [ast];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) {
        if (node[i] && typeof node[i] === 'object') stack.push(node[i]);
      }
      continue;
    }
    if (typeof node.type !== 'string' || visitedNodes.has(node)) continue;
    visitedNodes.add(node);
    if (node.loc && typeof node.loc === 'object') {
      if (!visitedLocs.has(node.loc)) {
        visitedLocs.add(node.loc);
        if (node.loc.start) node.loc.start = remapPos(node.loc.start, sourceMap, lengths, bomShift, false);
        if (node.loc.end) node.loc.end = remapPos(node.loc.end, sourceMap, lengths, bomShift, true);
      }
      const oStart = toOffset(node.loc.start);
      const oEnd = Math.max(oStart, toOffset(node.loc.end));
      if (typeof node.start === 'number') node.start = oStart;
      if (typeof node.end === 'number') node.end = oEnd;
      if (Array.isArray(node.range)) node.range = [oStart, oEnd];
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'parent') continue;
      const child = node[key];
      if (child && typeof child === 'object') stack.push(child);
    }
  }
  return ast;
}

function tryAcornParse(acorn, source, opts) {
  for (const sourceType of ['module', 'script']) {
    try { return acorn.parse(source, { ...opts, sourceType }); } catch { continue; }
  }
  return null;
}

function parseToEstree(filePath, content, parseIndex) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (!JS_TS_EXTS.has(ext)) return null;
  if (parseIndex && typeof parseIndex.parse === 'function') {
    const parsed = parseIndex.parse(filePath, content);
    if (parsed && parsed.ok && parsed.ast) {
      if (parsed.dialect === 'estree') return parsed.ast;
      if (parsed.dialect === 'typescript') {
        const ts = parseIndex._ts || loadOptional('typescript');
        if (ts) return tsToEstree(parsed.ast, parsed.ast, ts);
      }
    }
  }
  const acorn = loadOptional('acorn');
  if (!acorn) return null;
  const baseOpts = {
    ecmaVersion: 'latest', locations: true, ranges: true,
    allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true,
  };
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return tryAcornParse(acorn, content, baseOpts);
  if (TS_STRIPPABLE_EXTS.has(ext)) {
    const stripped = stripTypeScriptWithSourceMap(content);
    if (!stripped.ok) return null;
    const ast = tryAcornParse(acorn, stripped.code, baseOpts);
    return ast ? remapAstLocations(ast, content, stripped.code, stripped.sourceMap) : null;
  }
  return null;
}

const lineOf = (node) => (node && node.loc && node.loc.start && node.loc.start.line) || 1;
const memberPropName = (callee) => (callee && callee.type === 'MemberExpression' && !callee.computed
  && callee.property && callee.property.type === 'Identifier' ? callee.property.name : null);

function decodeStaticBase64(str) {
  const cleaned = String(str || '').replace(/\s+/g, '');
  if (!BASE64_BODY_RE.test(cleaned) || cleaned.length % 4 !== 0) return null;
  try {
    const decoded = Buffer.from(cleaned, 'base64').toString('utf8');
    for (let i = 0; i < decoded.length; i += 1) {
      const c = decoded.charCodeAt(i);
      if (c < 9 || (c > 13 && c < 32) || c === 65533) return null;
    }
    return decoded;
  } catch { return null; }
}

const isBase64EncodingArg = (node) => Boolean(node && node.type === 'Literal'
  && typeof node.value === 'string' && /^base64(?:url)?$/i.test(node.value));

function evalStaticString(node, bindings, visited = new Set(), depth = 0) {
  if (!node || depth > 12) return null;
  if (WRAP_NODE_TYPES.has(node.type)) return evalStaticString(node.expression, bindings, visited, depth + 1);
  if (node.type === 'SequenceExpression' && node.expressions && node.expressions.length) {
    return evalStaticString(node.expressions[node.expressions.length - 1], bindings, visited, depth + 1);
  }
  if (node.type === 'BinaryExpression' && node.operator === ',') {
    return evalStaticString(node.right, bindings, visited, depth + 1);
  }
  if (node.type === 'Literal' && typeof node.value === 'string' && !node.regex) {
    return { value: node.value, reconstructed: false, via: 'literal' };
  }
  if (node.type === 'Identifier' && bindings.has(node.name) && !visited.has(node.name)) {
    const nextVisited = new Set(visited);
    nextVisited.add(node.name);
    const res = evalStaticString(bindings.get(node.name), bindings, nextVisited, depth + 1);
    return res ? { value: res.value, reconstructed: true, via: res.reconstructed ? res.via : 'const-fold' } : null;
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = evalStaticString(node.left, bindings, visited, depth + 1);
    const right = left && evalStaticString(node.right, bindings, visited, depth + 1);
    if (!right || left.value.length + right.value.length > 4096) return null;
    return { value: left.value + right.value, reconstructed: true, via: 'concat' };
  }
  if (node.type === 'TemplateLiteral') {
    if (!node.expressions || node.expressions.length === 0) {
      const q = node.quasis && node.quasis[0];
      return { value: (q && q.value && (q.value.cooked ?? q.value.raw)) || '', reconstructed: false, via: 'literal' };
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
    const prop = memberPropName(node.callee);
    if (prop === 'join' && node.callee.object && node.callee.object.type === 'ArrayExpression') {
      let sep = ',';
      if (node.arguments && node.arguments.length >= 1) {
        const sepRes = evalStaticString(node.arguments[0], bindings, visited, depth + 1);
        if (!sepRes) return null;
        sep = sepRes.value;
      }
      const parts = [];
      for (const el of node.callee.object.elements || []) {
        const part = el && evalStaticString(el, bindings, visited, depth + 1);
        if (!part) return null;
        parts.push(part.value);
      }
      const joined = parts.join(sep);
      return joined.length <= 4096 ? { value: joined, reconstructed: true, via: 'array-join' } : null;
    }
    if (prop === 'concat') {
      const base = evalStaticString(node.callee.object, bindings, visited, depth + 1);
      if (!base) return null;
      let combined = base.value;
      for (const arg of node.arguments || []) {
        const part = evalStaticString(arg, bindings, visited, depth + 1);
        if (!part || combined.length + part.value.length > 4096) return null;
        combined += part.value;
      }
      return { value: combined, reconstructed: true, via: 'concat' };
    }
    if (node.callee.type === 'Identifier' && node.callee.name === 'atob' && node.arguments && node.arguments.length === 1) {
      const arg = evalStaticString(node.arguments[0], bindings, visited, depth + 1);
      const decoded = arg ? decodeStaticBase64(arg.value) : null;
      return decoded !== null ? { value: decoded, reconstructed: true, via: 'base64' } : null;
    }
    if (prop === 'from' && node.callee.object && node.callee.object.type === 'Identifier'
      && node.callee.object.name === 'Buffer' && node.arguments && node.arguments.length >= 2 && isBase64EncodingArg(node.arguments[1])) {
      const arg = evalStaticString(node.arguments[0], bindings, visited, depth + 1);
      const decoded = arg ? decodeStaticBase64(arg.value) : null;
      return decoded !== null ? { value: decoded, reconstructed: true, via: 'base64' } : null;
    }
    if (prop === 'toString' && node.callee.object && node.callee.object.type === 'CallExpression') {
      const inner = evalStaticString(node.callee.object, bindings, visited, depth + 1);
      if (inner && inner.via === 'base64') return inner;
    }
  }
  return null;
}

const isRegExpConstructor = (node) => Boolean(node && (node.type === 'NewExpression' || node.type === 'CallExpression')
  && node.callee && node.callee.type === 'Identifier' && node.callee.name === 'RegExp');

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

function collectBindings(ast, lines) {
  const bindings = new Map();
  walkAst(ast, (node) => {
    if (node.type !== 'VariableDeclarator' || !node.id || node.id.type !== 'Identifier' || !node.init) return;
    const declLine = lineOf(node);
    const lnText = lines[declLine - 1] || '';
    const prevText = declLine > 1 ? (lines[declLine - 2] || '') : '';
    if (honoured('secrets-ok', /\bsecrets-ok\b/.test(lnText) || /\bsecrets-ok\b/.test(prevText))
      || honoured('gitleaks:allow', /\bgitleaks:allow\b/i.test(lnText) || /\bgitleaks:allow\b/i.test(prevText))) return;
    if (!bindings.has(node.id.name)) bindings.set(node.id.name, node.init);
  });
  return bindings;
}

function evalTemplateStaticRuns(node, bindings) {
  const runs = [];
  let cur = '';
  let reconstructed = false;
  for (let i = 0; i < node.quasis.length; i += 1) {
    const q = node.quasis[i];
    cur += (q && q.value && (q.value.cooked ?? q.value.raw)) || '';
    if (i < node.expressions.length) {
      const part = evalStaticString(node.expressions[i], bindings);
      if (part) { cur += part.value; reconstructed = true; }
      else { if (cur.length >= 12) runs.push(cur); cur = ''; }
    }
  }
  if (cur.length >= 12) runs.push(cur);
  return reconstructed ? runs : [];
}

/** Match the first vendor-shaped pattern against `value`, respecting PEM body requirements. */
function matchVendorPattern(vendorPatterns, value) {
  const text = String(value || '');
  for (const pattern of vendorPatterns) {
    pattern.regex.lastIndex = 0;
    const m = pattern.regex.exec(text);
    pattern.regex.lastIndex = 0;
    if (!m || !m[0]) continue;
    if (pattern.type === 'Private Key' && !PEM_WITH_BODY_RE.test(text)) continue;
    return { pattern, match: m[0] };
  }
  return null;
}

/** Find vendor-shaped credentials reconstructed by AST expressions in JS/TS/JSX/TSX. */
function findAstReconstructedSecrets(filePath, content, options = {}) {
  if (!content || !RECONSTRUCTION_RE.test(content)) return [];
  const vendorPatterns = options.vendorPatterns || [];
  if (vendorPatterns.length === 0) return [];
  const ast = parseToEstree(filePath, content, options.parseIndex);
  if (!ast) return [];
  const bindings = collectBindings(ast, content.split(/\r?\n/));
  const hits = [];
  const seen = new Set();

  walkAst(ast, (node, parent) => {
    const isCandidate = (
      (node.type === 'BinaryExpression' && node.operator === '+' && !(parent && parent.type === 'BinaryExpression' && parent.operator === '+'))
      || (node.type === 'TemplateLiteral' && node.expressions && node.expressions.length > 0)
      || (node.type === 'CallExpression')
    );
    if (!isCandidate) return;
    if (parent && parent.type === 'MemberExpression' && parent.object === node && memberPropName(parent) === 'toString') return;

    const res = evalStaticString(node, bindings);
    const values = res && res.reconstructed && res.value && res.value.length >= 12
      ? [{ value: res.value, via: res.via }]
      : (node.type === 'TemplateLiteral' ? evalTemplateStaticRuns(node, bindings).map((v) => ({ value: v, via: 'template' })) : []);
    if (values.length === 0) return;

    const line = lineOf(node);
    for (const item of values) {
      const vm = matchVendorPattern(vendorPatterns, item.value);
      if (!vm) continue;
      const dedupKey = `${vm.pattern.type}:${line}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      hits.push({ type: vm.pattern.type, line, match: vm.match, via: item.via });
    }
  });
  return hits;
}


const findIdentifierShapeCandidates = buildIdentifierShapeFinder({
  JS_TS_EXTS, lineOf, evalStaticString, parseToEstree, collectBindings, walkAst,
});

module.exports = { findAstReconstructedSecrets, findIdentifierShapeCandidates, matchVendorPattern, extractQuotedSlot, quotedLiteralContinues, parseToEstree };
