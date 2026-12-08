'use strict';

/**
 * AST parser & Next.js aliased/re-exported route collector for `src/core/ast-auth-bypass.js`.
 * Zero require-time dependencies (lazy-loads `acorn`, optional `typescript`, and canonical
 * `ts-strip-sourcemap` strip/transform + SourceMap remapping fallback).
 */

const path = require('path');
const { tsToEstree } = require('./ts-estree-adapter');
const { stripTypeScriptWithSourceMap, resolveOriginalLocation } = require('./ts-strip-sourcemap');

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
    const stripped = stripTypeScriptWithSourceMap(content);
    if (stripped.ok) {
      const ast = tryAcornParse(acorn, stripped.code, baseOpts);
      if (ast) return { ast: remapAstLocations(ast, content, stripped.code, stripped.sourceMap), tsSf: null, ts: null };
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
