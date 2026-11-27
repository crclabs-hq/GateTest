'use strict';

/**
 * AST parser helper for `src/core/ast-prompt-safety.js`.
 * Uses shared `ParseIndex` (Acorn for JS, TypeScript compiler API adapted via
 * `ts-estree-adapter` for TS/JSX/TSX, with Node built-in `stripTypeScriptTypes`
 * fallback when optional `typescript` peer is absent).
 */

const path = require('path');
const { tsToEstree } = require('./ts-estree-adapter');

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
  let source = content;
  if (TS_STRIPPABLE_EXTS.has(ext)) {
    const strip = loadStripTypeScriptTypes();
    if (!strip) return null;
    try {
      source = strip(content, { mode: 'strip' });
    } catch (stripErr) {
      return stripErr ? null : null;
    }
  } else if (ext === '.tsx' || ext === '.jsx') {
    return null;
  }

  return tryAcornParse(acorn, source, {
    ecmaVersion: 'latest',
    locations: true,
    ranges: true,
    allowHashBang: true,
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    allowImportExportEverywhere: true,
  });
}

module.exports = { parseToEstree };
