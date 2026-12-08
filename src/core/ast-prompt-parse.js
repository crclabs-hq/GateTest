'use strict';

/**
 * AST parser helper for `src/core/ast-prompt-safety.js`.
 * Uses shared `ParseIndex` (Acorn for JS, TypeScript compiler API adapted via
 * `ts-estree-adapter` for TS/JSX/TSX, with canonical `ts-strip-sourcemap`
 * strip/transform + SourceMap remapping fallback when optional `typescript` peer is absent).
 */

const path = require('path');
const { tsToEstree } = require('./ts-estree-adapter');
const { stripTypeScriptWithSourceMap, resolveOriginalLocation } = require('./ts-strip-sourcemap');

const JS_TS_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts']);
const TS_STRIPPABLE_EXTS = new Set(['.ts', '.mts', '.cts']);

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
  let source = content;
  let sourceMap = null;
  const isTsStrippable = TS_STRIPPABLE_EXTS.has(ext);
  if (isTsStrippable) {
    const stripped = stripTypeScriptWithSourceMap(content);
    if (!stripped.ok) return null;
    source = stripped.code;
    sourceMap = stripped.sourceMap;
  } else if (ext === '.tsx' || ext === '.jsx') {
    return null;
  }

  const ast = tryAcornParse(acorn, source, {
    ecmaVersion: 'latest',
    locations: true,
    ranges: true,
    allowHashBang: true,
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    allowImportExportEverywhere: true,
  });
  if (!ast) return null;
  return isTsStrippable ? remapAstLocations(ast, content, source, sourceMap) : ast;
}

module.exports = { parseToEstree };
