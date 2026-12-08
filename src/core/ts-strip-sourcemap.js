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

module.exports = { stripTypeScriptWithSourceMap, resolveOriginalLocation };
