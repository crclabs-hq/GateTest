'use strict';

/**
 * AST parser & Next.js aliased/re-exported route collector for `src/core/ast-auth-bypass.js`.
 * Zero require-time dependencies (lazy-loads `acorn`, optional `typescript`, and Node built-in
 * `stripTypeScriptTypes` fallback).
 */

const path = require('path');
const { tsToEstree } = require('./ts-estree-adapter');

const JS_TS_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts']);
const TS_STRIPPABLE_EXTS = new Set(['.ts', '.mts', '.cts']);
const NEXT_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'ALL']);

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

function parseEstreeWithRanges(filePath, content, parseIndex) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (!JS_TS_EXTS.has(ext)) return { ast: null, tsSf: null, ts: null };

  const acorn = loadAcorn();
  const baseOpts = {
    ecmaVersion: 'latest',
    locations: true,
    ranges: true,
    allowHashBang: true,
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    allowImportExportEverywhere: true,
  };
  if (acorn && (ext === '.js' || ext === '.mjs' || ext === '.cjs')) {
    if (parseIndex && typeof parseIndex.parse === 'function') {
      const parsed = parseIndex.parse(filePath, content);
      if (parsed && parsed.ok && parsed.dialect === 'estree' && parsed.ast) {
        return { ast: parsed.ast, tsSf: null, ts: null };
      }
      return { ast: null, tsSf: null, ts: null };
    }
    return { ast: tryAcornParse(acorn, content, baseOpts), tsSf: null, ts: null };
  }

  if (parseIndex && typeof parseIndex.parse === 'function') {
    const parsed = parseIndex.parse(filePath, content);
    if (parsed && parsed.ok && parsed.dialect === 'typescript' && parsed.ast) {
      const ts = loadTypeScript();
      if (ts) return { ast: tsToEstree(parsed.ast, parsed.ast, ts), tsSf: parsed.ast, ts };
    }
  }

  if (acorn && TS_STRIPPABLE_EXTS.has(ext)) {
    const strip = loadStripTypeScriptTypes();
    if (strip) {
      let stripped = null;
      try {
        stripped = strip(content, { mode: 'strip' });
      } catch (stripErr) {
        stripped = stripErr ? null : null;
      }
      if (stripped !== null) {
        const ast = tryAcornParse(acorn, stripped, baseOpts);
        if (ast) return { ast, tsSf: null, ts: null };
      }
    }
  }

  return { ast: null, tsSf: null, ts: null };
}

function lineOf(node) {
  return (node && node.loc && node.loc.start && node.loc.start.line) || 1;
}

function isFunctionNode(node) {
  return Boolean(
    node && (
      node.type === 'FunctionDeclaration'
      || node.type === 'FunctionExpression'
      || node.type === 'ArrowFunctionExpression'
    )
  );
}

function sliceLineRange(lines, startLine, endLine) {
  return lines.slice(Math.max(0, startLine - 1), Math.min(lines.length, endLine)).join('\n');
}

function collectSupplementalNextExportsFromAcorn(ast, content, lines) {
  const localFns = new Map();
  const out = [];

  for (const stmt of ast.body || []) {
    if (stmt.type === 'FunctionDeclaration' && stmt.id && stmt.id.name) {
      const text = typeof stmt.start === 'number' && typeof stmt.end === 'number'
        ? content.slice(stmt.start, stmt.end)
        : sliceLineRange(lines, lineOf(stmt), lineOf(stmt) + 80);
      const paramList = (stmt.params || []).map((p) => (p.type === 'Identifier' ? p.name : '')).filter(Boolean).join(', ');
      localFns.set(stmt.id.name, { text, paramList });
    } else if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations || []) {
        if (d.id && d.id.type === 'Identifier' && d.init && isFunctionNode(d.init)) {
          const text = typeof d.init.start === 'number' && typeof d.init.end === 'number'
            ? content.slice(d.init.start, d.init.end)
            : sliceLineRange(lines, lineOf(d), lineOf(d) + 80);
          const paramList = (d.init.params || []).map((p) => (p.type === 'Identifier' ? p.name : '')).filter(Boolean).join(', ');
          localFns.set(d.id.name, { text, paramList });
        }
      }
    }
  }

  for (const stmt of ast.body || []) {
    if (stmt.type !== 'ExportNamedDeclaration') continue;
    if (stmt.declaration && stmt.declaration.type === 'VariableDeclaration') {
      for (const d of stmt.declaration.declarations || []) {
        if (d.id && d.id.type === 'Identifier' && NEXT_METHODS.has(d.id.name) && d.init && d.init.type === 'Identifier') {
          const target = localFns.get(d.init.name);
          if (target) {
            out.push({ method: d.id.name, line: lineOf(d), targetName: d.init.name, handlerText: target.text, paramList: target.paramList });
          }
        }
      }
    }
    for (const spec of stmt.specifiers || []) {
      const exported = spec.exported && spec.exported.name;
      const local = spec.local && spec.local.name;
      if (exported && local && NEXT_METHODS.has(exported) && localFns.has(local)) {
        const target = localFns.get(local);
        out.push({ method: exported, line: lineOf(spec), targetName: local, handlerText: target.text, paramList: target.paramList });
      }
    }
  }

  return out;
}

function collectSupplementalNextExportsFromTs(sf, ts, content) {
  const localFns = new Map();
  const out = [];

  for (const stmt of sf.statements || []) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const paramList = (stmt.parameters || []).map((p) => (ts.isIdentifier(p.name) ? p.name.text : '')).filter(Boolean).join(', ');
      localFns.set(stmt.name.text, { text: content.slice(stmt.getStart(sf), stmt.getEnd()), paramList });
    } else if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations || []) {
        if (ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) {
          const paramList = (d.initializer.parameters || []).map((p) => (ts.isIdentifier(p.name) ? p.name.text : '')).filter(Boolean).join(', ');
          localFns.set(d.name.text, { text: content.slice(d.initializer.getStart(sf), d.initializer.getEnd()), paramList });
        }
      }
    }
  }

  for (const stmt of sf.statements || []) {
    const isExported = Boolean(stmt.modifiers && stmt.modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
    if (isExported && ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations || []) {
        if (ts.isIdentifier(d.name) && NEXT_METHODS.has(d.name.text) && d.initializer && ts.isIdentifier(d.initializer)) {
          const target = localFns.get(d.initializer.text);
          if (target) {
            out.push({
              method: d.name.text,
              line: sf.getLineAndCharacterOfPosition(d.getStart(sf)).line + 1,
              targetName: d.initializer.text,
              handlerText: target.text,
              paramList: target.paramList,
            });
          }
        }
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements || []) {
        const exported = el.name && el.name.text;
        const local = (el.propertyName && el.propertyName.text) || exported;
        if (exported && local && NEXT_METHODS.has(exported) && localFns.has(local)) {
          const target = localFns.get(local);
          out.push({
            method: exported,
            line: sf.getLineAndCharacterOfPosition(el.getStart(sf)).line + 1,
            targetName: local,
            handlerText: target.text,
            paramList: target.paramList,
          });
        }
      }
    }
  }

  return out;
}

module.exports = {
  parseEstreeWithRanges,
  lineOf,
  isFunctionNode,
  sliceLineRange,
  collectSupplementalNextExportsFromAcorn,
  collectSupplementalNextExportsFromTs,
};
