'use strict';

/**
 * AST constant-string folder & regex-literal span extractor for JS/TS files.
 *
 * Used by `src/modules/secret-rotation.js` (via `ParseIndex`) to:
 *   1. Reconstruct split/obfuscated credentials built from constant string
 *      concatenation (`"ghp_" + "..."`), `[...].join("")`, or constant-interpolated
 *      template literals (`\`${PREFIX}${BODY}\``).
 *   2. Identify regex literal character ranges so detector definitions
 *      (`/-----BEGIN PRIVATE KEY-----/`) do not self-trigger as live secrets.
 */

const path = require('path');

const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);
const UNKNOWN = Symbol('unknown');

let _acorn;
let _stripTs;

function loadAcorn() {
  if (_acorn === undefined) { try { _acorn = require('acorn'); } catch { _acorn = null; } }
  return _acorn;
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

function parseProgram(code, filePath, parseIndex) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (!JS_EXTS.has(ext)) return null;
  if (parseIndex && typeof parseIndex.parse === 'function') {
    const entry = parseIndex.parse(filePath, code);
    if (entry.ok && entry.dialect === 'estree' && entry.ast) return entry.ast;
  }
  const acorn = loadAcorn();
  if (!acorn) return null;
  let src = code;
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') {
    const stripTs = loadStripTs();
    if (!stripTs) return null;
    try { src = stripTs(code, { mode: 'strip' }); } catch { return null; }
  } else if (ext === '.tsx' || ext === '.jsx') {
    return null;
  }
  const opts = { ecmaVersion: 'latest', locations: true, ranges: true, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true };
  try { return acorn.parse(src, { ...opts, sourceType: ext === '.cjs' ? 'script' : 'module' }); } catch {
    try { return acorn.parse(src, { ...opts, sourceType: 'script' }); } catch { return null; }
  }
}

function evalConstString(node, env, depth = 0) {
  if (!node || depth > 12) return UNKNOWN;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'Identifier') return env.has(node.name) ? env.get(node.name) : UNKNOWN;
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const l = evalConstString(node.left, env, depth + 1);
    const r = evalConstString(node.right, env, depth + 1);
    return typeof l === 'string' && typeof r === 'string' ? l + r : UNKNOWN;
  }
  if (node.type === 'TemplateLiteral') {
    let out = '';
    for (let i = 0; i < node.quasis.length; i += 1) {
      out += node.quasis[i].value.cooked || '';
      if (i < node.expressions.length) {
        const v = evalConstString(node.expressions[i], env, depth + 1);
        if (typeof v !== 'string') return UNKNOWN;
        out += v;
      }
    }
    return out;
  }
  if (node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression'
    && !node.callee.computed && node.callee.property && node.callee.property.name === 'join'
    && node.callee.object && node.callee.object.type === 'ArrayExpression') {
    const sep = node.arguments.length === 0 ? ',' : evalConstString(node.arguments[0], env, depth + 1);
    if (typeof sep !== 'string') return UNKNOWN;
    const parts = [];
    for (const el of node.callee.object.elements || []) {
      const v = evalConstString(el, env, depth + 1);
      if (typeof v !== 'string') return UNKNOWN;
      parts.push(v);
    }
    return parts.join(sep);
  }
  return UNKNOWN;
}

/**
 * Extract folded constant string expressions (concat/template/join) and regex
 * literal spans from a JS/TS file.
 *
 * @param {string} code
 * @param {string} filePath
 * @param {object} [parseIndex]
 * @returns {{ foldedStrings: Array<{ value: string, line: number }>, regexSpans: Array<[number, number]> }}
 */
function extractAstSecretContext(code, filePath, parseIndex) {
  const ast = parseProgram(code, filePath, parseIndex);
  if (!ast) return { foldedStrings: [], regexSpans: [] };

  const foldedStrings = [];
  const regexSpans = [];

  function walk(node, env) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Literal' && node.regex && Array.isArray(node.range)) {
      regexSpans.push(node.range);
      return;
    }
    if (node.type === 'BlockStatement' || node.type === 'FunctionDeclaration'
      || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      const childEnv = new Map(env);
      if (Array.isArray(node.body)) { for (const s of node.body) walk(s, childEnv); }
      else if (node.body) walk(node.body, childEnv);
      return;
    }
    if (node.type === 'VariableDeclaration') {
      for (const d of node.declarations || []) {
        if (d.init) {
          walk(d.init, env);
          if (d.id && d.id.type === 'Identifier') {
            const v = evalConstString(d.init, env);
            if (typeof v === 'string' && v.length <= 4096) env.set(d.id.name, v);
            else env.delete(d.id.name);
          }
        }
      }
      return;
    }
    if (node.type === 'BinaryExpression' && node.operator === '+') {
      const v = evalConstString(node, env);
      if (typeof v === 'string' && v.length >= 16) {
        const line = node.loc && node.loc.start ? node.loc.start.line : 1;
        foldedStrings.push({ value: v, line });
        return;
      }
    }
    if (node.type === 'TemplateLiteral' && node.expressions.length > 0) {
      const v = evalConstString(node, env);
      if (typeof v === 'string' && v.length >= 16) {
        const line = node.loc && node.loc.start ? node.loc.start.line : 1;
        foldedStrings.push({ value: v, line });
        return;
      }
    }
    if (node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression'
      && !node.callee.computed && node.callee.property && node.callee.property.name === 'join') {
      const v = evalConstString(node, env);
      if (typeof v === 'string' && v.length >= 16) {
        const line = node.loc && node.loc.start ? node.loc.start.line : 1;
        foldedStrings.push({ value: v, line });
        return;
      }
    }
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'range' || k === 'start' || k === 'end') continue;
      const val = node[k];
      if (Array.isArray(val)) { for (const ch of val) walk(ch, env); }
      else if (val && typeof val === 'object' && val.type) walk(val, env);
    }
  }

  walk(ast, new Map());
  return { foldedStrings, regexSpans };
}

module.exports = { extractAstSecretContext, JS_EXTS };
