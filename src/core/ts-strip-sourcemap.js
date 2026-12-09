'use strict';

/**
 * Shared zero-dependency TypeScript stripping helper with SourceMap location remapping.
 * Uses Node's built-in `module.stripTypeScriptTypes` in fast `mode: 'strip'` first
 * (preserving 1:1 line numbers), falling back to `mode: 'transform'` with an inline
 * SourceMap when TS-only runtime syntax (`enum`, `namespace`, parameter properties)
 * requires transformation. Maps generated `(line, column)` coordinates back to exact
 * original source locations via Node's built-in `module.SourceMap`.
 */

const INLINE_SOURCE_MAP_RE = /(?:^|\r?\n)\/\/# sourceMappingURL=data:application\/json;(?:charset=[^;]+;)?base64,([A-Za-z0-9+/=]+)\s*$/;

let _tsTools;

function loadTsTools() {
  if (_tsTools === undefined) {
    try {
      const mod = require('module');
      _tsTools = {
        stripTypeScriptTypes: typeof mod.stripTypeScriptTypes === 'function' ? mod.stripTypeScriptTypes : null,
        SourceMap: typeof mod.SourceMap === 'function' ? mod.SourceMap : null,
      };
    } catch {
      /* error-ok: older/restricted runtimes without module TS helpers fail closed via parser_unavailable */
      _tsTools = { stripTypeScriptTypes: null, SourceMap: null };
    }
  }
  return _tsTools;
}

function extractTrailingSourceMap(transformed, SourceMapCtor) {
  const match = INLINE_SOURCE_MAP_RE.exec(transformed);
  if (!match) return { code: transformed, sourceMap: null };
  const strippedCode = transformed.slice(0, match.index);
  if (typeof SourceMapCtor !== 'function') return { code: strippedCode, sourceMap: null };
  try {
    const raw = Buffer.from(match[1], 'base64').toString('utf8');
    const payload = JSON.parse(raw);
    if (!payload || typeof payload !== 'object' || typeof payload.mappings !== 'string') {
      return { code: strippedCode, sourceMap: null };
    }
    return { code: strippedCode, sourceMap: new SourceMapCtor(payload) };
  } catch {
    /* error-ok: malformed inline source map falls back to unmapped generated locations without crashing */
    return { code: transformed, sourceMap: null };
  }
}

/**
 * Strip or transform TypeScript syntax into Acorn-parseable JavaScript.
 * @param {string} source
 * @returns {{ ok: true, code: string, sourceMap: import('module').SourceMap | null } | { ok: false, reason: string }}
 */
function stripTypeScriptWithSourceMap(source) {
  if (typeof source !== 'string') return { ok: false, reason: 'invalid_source' };
  const { stripTypeScriptTypes, SourceMap } = loadTsTools();
  if (!stripTypeScriptTypes) return { ok: false, reason: 'parser_unavailable' };
  try {
    const code = stripTypeScriptTypes(source, { mode: 'strip' });
    return { ok: true, code, sourceMap: null };
  } catch {
    /* error-ok: TS constructs like enum/namespace/parameter-properties require transform mode */
  }
  try {
    const transformed = stripTypeScriptTypes(source, { mode: 'transform', sourceMap: true });
    const { code, sourceMap } = extractTrailingSourceMap(transformed, SourceMap);
    return { ok: true, code, sourceMap };
  } catch {
    /* error-ok: malformed TS syntax fails closed as parse_error */
    return { ok: false, reason: 'parse_error' };
  }
}

/**
 * Remap a 1-based line and 0-based column from transformed JS back to original TS source.
 * @param {import('module').SourceMap | null | undefined} sourceMap
 * @param {{ line?: number, column?: number } | null | undefined} loc
 * @returns {{ line: number, column: number }}
 */
function resolveOriginalLocation(sourceMap, loc) {
  const line = loc && Number.isInteger(loc.line) && loc.line > 0 ? loc.line : 1;
  const column = loc && Number.isInteger(loc.column) && loc.column >= 0 ? loc.column : 0;
  if (!sourceMap || typeof sourceMap.findEntry !== 'function') return { line, column };
  try {
    const entry = sourceMap.findEntry(line - 1, column);
    if (entry && Number.isInteger(entry.originalLine) && entry.originalLine >= 0) {
      return {
        line: entry.originalLine + 1,
        column: Number.isInteger(entry.originalColumn) && entry.originalColumn >= 0 ? entry.originalColumn : column,
      };
    }
  } catch {
    /* error-ok: unmapped or invalid source-map lookup preserves generated location */
  }
  return { line, column };
}

const UNICODE_LINE_SEP_RE = /[\u2028\u2029]/;

function buildLineTable(source) {
  const starts = [0];
  const lengths = [];
  let lineStart = 0;
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) {
      const end = i > lineStart && source.charCodeAt(i - 1) === 13 ? i - 1 : i;
      lengths.push(end - lineStart);
      lineStart = i + 1;
      starts.push(lineStart);
    }
  }
  lengths.push(source.length - lineStart);
  return { starts, lengths };
}

function offsetToPos(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: Math.max(0, offset - starts[lo]) };
}

function isPosBefore(a, b) {
  return Boolean(a && b && (a.line < b.line || (a.line === b.line && a.column < b.column)));
}

function remapPosition(pos, sourceMap, lengths, bomOffset, isEnd) {
  if (!pos || !Number.isInteger(pos.line) || pos.line < 1) return pos;
  const col = Number.isInteger(pos.column) && pos.column >= 0 ? pos.column : 0;
  let orig = sourceMap
    ? resolveOriginalLocation(sourceMap, { line: pos.line, column: col })
    : { line: pos.line, column: col };
  if (isEnd && sourceMap && typeof sourceMap.findEntry === 'function') {
    try {
      const entry = sourceMap.findEntry(pos.line - 1, col);
      if (entry && Number.isInteger(entry.originalLine) && entry.originalLine >= 0
        && Number.isInteger(entry.originalColumn) && entry.originalColumn >= 0
        && entry.generatedLine === pos.line - 1
        && Number.isInteger(entry.generatedColumn) && col > entry.generatedColumn) {
        orig = { line: orig.line, column: orig.column + (col - entry.generatedColumn) };
      }
    } catch {
      /* error-ok: unmapped end segment preserves resolved location */
    }
  }
  const line = lengths ? Math.min(Math.max(1, orig.line), lengths.length) : Math.max(1, orig.line);
  const adjustedCol = line === 1 ? orig.column + bomOffset : orig.column;
  const maxCol = lengths ? (lengths[line - 1] || 0) : Infinity;
  return { line, column: Math.min(Math.max(0, adjustedCol), maxCol) };
}

/**
 * Remap ESTree AST node `loc` (and optionally `start`/`end`/`range`) from stripped/transformed TS
 * back to original TS coordinates. Iterative traversal guarded by `visitedNodes` and `visitedLocs`.
 * @param {object} ast
 * @param {import('module').SourceMap | null | undefined} sourceMap
 * @param {string | null | undefined} [originalCode]
 * @param {{ bomStripped?: boolean, strippedCode?: string, remapRanges?: boolean }} [opts]
 * @returns {object}
 */
function remapAstLocations(ast, sourceMap, originalCode, opts = {}) {
  if (!ast || typeof ast !== 'object') return ast;
  const options = opts && typeof opts === 'object' ? opts : {};
  const hasOrig = typeof originalCode === 'string';
  const strippedCode = typeof options.strippedCode === 'string' ? options.strippedCode : null;
  const bomOffset = typeof options.bomStripped === 'boolean'
    ? (options.bomStripped ? 1 : 0)
    : (hasOrig && originalCode.charCodeAt(0) === 0xFEFF
      && (strippedCode === null || !strippedCode.startsWith('\uFEFF')) ? 1 : 0);
  const genTable = strippedCode && UNICODE_LINE_SEP_RE.test(strippedCode) ? buildLineTable(strippedCode) : null;
  if (!sourceMap && bomOffset === 0 && !genTable) return ast;

  const table = hasOrig ? buildLineTable(originalCode) : null;
  const remapRanges = options.remapRanges !== undefined
    ? Boolean(options.remapRanges) && table !== null
    : table !== null;
  const toOffset = table
    ? (pos) => {
      if (!pos || !Number.isInteger(pos.line) || pos.line < 1) return 0;
      const idx = Math.min(Math.max(0, pos.line - 1), table.starts.length - 1);
      const col = Number.isInteger(pos.column) && pos.column >= 0 ? pos.column : 0;
      return Math.min(originalCode.length, table.starts[idx] + col);
    }
    : null;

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
        const rawStart = genTable && typeof node.start === 'number' ? offsetToPos(genTable.starts, node.start) : node.loc.start;
        const rawEnd = genTable && typeof node.end === 'number' ? offsetToPos(genTable.starts, node.end) : node.loc.end;
        if (rawStart) {
          node.loc.start = remapPosition(rawStart, sourceMap, table ? table.lengths : null, bomOffset, false);
        }
        if (rawEnd) {
          node.loc.end = remapPosition(rawEnd, sourceMap, table ? table.lengths : null, bomOffset, true);
        }
        if (node.loc.start && node.loc.end
          && (isPosBefore(node.loc.end, node.loc.start)
            || (toOffset && toOffset(node.loc.end) < toOffset(node.loc.start)))) {
          node.loc.end = { ...node.loc.start };
        }
      }
      if (remapRanges && toOffset) {
        const oStart = toOffset(node.loc.start);
        const oEnd = Math.max(oStart, toOffset(node.loc.end));
        if (typeof node.start === 'number') node.start = oStart;
        if (typeof node.end === 'number') node.end = oEnd;
        if (Array.isArray(node.range)) node.range = [oStart, oEnd];
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'parent') continue;
      const child = node[key];
      if (child && typeof child === 'object') stack.push(child);
    }
  }
  return ast;
}

module.exports = { stripTypeScriptWithSourceMap, resolveOriginalLocation, remapAstLocations };
