'use strict';

/**
 * AST parser helper for `src/core/ast-prompt-safety.js`.
 * Uses shared `ParseIndex` (Acorn for JS, TypeScript compiler API adapted via
 * `ts-estree-adapter` for TS/JSX/TSX, with canonical `ts-strip-sourcemap`
 * strip/transform + SourceMap remapping fallback when optional `typescript` peer is absent).
 */

const path = require('path');
const { loadAcorn, loadTypeScript } = require('./js-parser-loader');
const { tsToEstree } = require('./ts-estree-adapter');
const { stripTypeScriptWithSourceMap, remapAstLocations } = require('./ts-strip-sourcemap');

const JS_TS_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts']);
const TS_STRIPPABLE_EXTS = new Set(['.ts', '.mts', '.cts']);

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
  return isTsStrippable
    ? remapAstLocations(ast, sourceMap, content, { strippedCode: source, remapRanges: true })
    : ast;
}

module.exports = { parseToEstree };
