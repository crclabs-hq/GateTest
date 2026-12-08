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
const { stripTypeScriptWithSourceMap, resolveOriginalLocation } = require('./ts-strip-sourcemap');

const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);
const UNKNOWN = Symbol('unknown');

let _acorn;

function loadAcorn() {
  if (_acorn === undefined) { try { _acorn = require('acorn'); } catch { _acorn = null; } }
  return _acorn;
}

function parseProgram(code, filePath, parseIndex) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (!JS_EXTS.has(ext)) return { ok: false, reason: 'unsupported_language' };
  if (parseIndex && typeof parseIndex.parse === 'function') {
    const entry = parseIndex.parse(filePath, code);
    if (entry.ok && entry.dialect === 'estree' && entry.ast) {
      return { ok: true, ast: entry.ast, sourceMap: null, bomStripped: false };
    }
  }
  const acorn = loadAcorn();
  if (!acorn) return { ok: false, reason: 'parser_unavailable' };
  let src = code;
  let sourceMap = null;
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') {
    const stripped = stripTypeScriptWithSourceMap(code);
    if (!stripped.ok) return { ok: false, reason: stripped.reason };
    src = stripped.code;
    sourceMap = stripped.sourceMap;
  } else if (ext === '.tsx' || ext === '.jsx') {
    return { ok: false, reason: 'parser_unavailable' };
  }
  const bomStripped = code.charCodeAt(0) === 0xFEFF && src.charCodeAt(0) !== 0xFEFF;
  const opts = { ecmaVersion: 'latest', locations: true, ranges: true, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true };
  try { return { ok: true, ast: acorn.parse(src, { ...opts, sourceType: ext === '.cjs' ? 'script' : 'module' }), sourceMap, bomStripped }; } catch {
    try { return { ok: true, ast: acorn.parse(src, { ...opts, sourceType: 'script' }), sourceMap, bomStripped }; } catch { return { ok: false, reason: 'parse_error' }; }
  }
}

function buildLineStarts(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i += 1) {
    if (src.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function isInsideStringOrComment(code, lineStart, target) {
  let quote = null;
  let inBlock = false;
  for (let i = lineStart; i < target; i += 1) {
    const ch = code[i];
    if (inBlock) {
      if (ch === '*' && code[i + 1] === '/') { inBlock = false; i += 1; }
      continue;
    }
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === '/' && code[i + 1] === '*') { inBlock = true; i += 1; }
    else if (ch === '/' && code[i + 1] === '/') return true;
  }
  return Boolean(quote || inBlock);
}

function overlapsAny(start, end, spans) {
  return spans.some(([s, e]) => start < e && end > s);
}

function findNearestRegexOnLine(code, lineStart, lineEnd, raw, expectedStart, claimedSpans) {
  let best = null;
  let bestDist = Infinity;
  let cursor = lineStart;
  while (cursor + raw.length <= lineEnd) {
    const pos = code.indexOf(raw, cursor);
    if (pos < 0 || pos + raw.length > lineEnd) break;
    const end = pos + raw.length;
    if (!overlapsAny(pos, end, claimedSpans) && !isInsideStringOrComment(code, lineStart, pos)) {
      const dist = Math.abs(pos - expectedStart);
      if (dist < bestDist || (dist === bestDist && best !== null && pos >= expectedStart && best[0] < expectedStart)) {
        best = [pos, end];
        bestDist = dist;
      }
    }
    cursor = pos + 1;
  }
  return best;
}

function remapRegexRange(node, sourceMap, bomStripped, code, lineStartsRef, claimedSpans) {
  const raw = typeof node.raw === 'string' && node.raw.length > 0 ? node.raw : null;
  if (!sourceMap && !bomStripped && Array.isArray(node.range)) {
    const [rStart, rEnd] = node.range;
    if ((!raw || code.slice(rStart, rEnd) === raw) && !overlapsAny(rStart, rEnd, claimedSpans)) return node.range;
  }
  if (!node.loc || !node.loc.start) return null;
  if (!lineStartsRef.starts) lineStartsRef.starts = buildLineStarts(code);
  const startLoc = resolveOriginalLocation(sourceMap, node.loc.start);
  const lineStart = lineStartsRef.starts[startLoc.line - 1];
  if (typeof lineStart !== 'number') return null;
  const bomOffset = bomStripped && startLoc.line === 1 ? 1 : 0;
  const origStart = lineStart + startLoc.column + bomOffset;
  const rawLen = raw ? raw.length : (Array.isArray(node.range) ? node.range[1] - node.range[0] : 0);
  if (rawLen > 0 && origStart >= 0 && origStart + rawLen <= code.length && !overlapsAny(origStart, origStart + rawLen, claimedSpans)) {
    if (!raw || code.slice(origStart, origStart + rawLen) === raw) {
      return [origStart, origStart + rawLen];
    }
  }
  if (raw) {
    const nextLineStart = lineStartsRef.starts[startLoc.line];
    const lineEnd = typeof nextLineStart === 'number' ? nextLineStart : code.length;
    const nearest = findNearestRegexOnLine(code, lineStart, lineEnd, raw, origStart, claimedSpans);
    if (nearest) return nearest;
  }
  if (node.loc.end) {
    const endLoc = resolveOriginalLocation(sourceMap, node.loc.end);
    const endLineStart = lineStartsRef.starts[endLoc.line - 1];
    if (typeof endLineStart === 'number') {
      const endBomOffset = bomStripped && endLoc.line === 1 ? 1 : 0;
      const origEnd = endLineStart + endLoc.column + endBomOffset;
      if (origEnd > origStart && origEnd <= code.length && !overlapsAny(origStart, origEnd, claimedSpans)) {
        return [origStart, origEnd];
      }
    }
  }
  return null;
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
 * @returns {{ ok: boolean, unparsed: boolean, reason?: string, foldedStrings: Array<{ value: string, line: number }>, regexSpans: Array<[number, number]> }}
 */
function extractAstSecretContext(code, filePath, parseIndex) {
  const parsed = parseProgram(code, filePath, parseIndex);
  if (!parsed.ok) return { ok: false, unparsed: true, reason: parsed.reason, foldedStrings: [], regexSpans: [] };

  const { ast, sourceMap, bomStripped } = parsed;
  const foldedStrings = [];
  const regexSpans = [];
  const lineStartsRef = { starts: null };
  const originalLine = (node) => resolveOriginalLocation(sourceMap, node && node.loc ? node.loc.start : null).line;

  function walk(node, env) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Literal' && node.regex && Array.isArray(node.range)) {
      const span = remapRegexRange(node, sourceMap, bomStripped, code, lineStartsRef, regexSpans);
      if (span) regexSpans.push(span);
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
        foldedStrings.push({ value: v, line: originalLine(node) });
        return;
      }
    }
    if (node.type === 'TemplateLiteral' && node.expressions.length > 0) {
      const v = evalConstString(node, env);
      if (typeof v === 'string' && v.length >= 16) {
        foldedStrings.push({ value: v, line: originalLine(node) });
        return;
      }
    }
    if (node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression'
      && !node.callee.computed && node.callee.property && node.callee.property.name === 'join') {
      const v = evalConstString(node, env);
      if (typeof v === 'string' && v.length >= 16) {
        foldedStrings.push({ value: v, line: originalLine(node) });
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
  return { ok: true, unparsed: false, foldedStrings, regexSpans };
}

module.exports = { extractAstSecretContext, JS_EXTS };
