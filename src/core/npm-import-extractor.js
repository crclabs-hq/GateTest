'use strict';

/**
 * AST-backed npm import and export-usage extractor for JS/TS source trees.
 * Parses JS/MJS/CJS/JSX/TS/TSX/MTS/CTS via `acorn` (plus JSX neutralization
 * and Node TypeScript stripping) and records unreadable/unparseable files in `unparsedFiles`.
 */

const fs = require('fs');
const path = require('path');
const { isExcludedDirAt } = require('./walk-excludes');
const { isTestPath } = require('./test-paths');
const { repoRelative } = require('./repo-path');
const { neutralizeJsx } = require('./jsx-neutralize');
const { stripTypeScriptWithSourceMap, resolveOriginalLocation } = require('./ts-strip-sourcemap');

const SOURCE_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);
const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
const ACORN_OPTS = Object.freeze({
  ecmaVersion: 'latest', locations: true, allowHashBang: true,
  allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true,
});
const NON_REF_DECL = new Set(['ImportSpecifier', 'ImportDefaultSpecifier', 'ImportNamespaceSpecifier']);
const NON_REF_ID = new Set(['FunctionDeclaration', 'FunctionExpression', 'ClassDeclaration', 'ClassExpression']);
const NON_REF_LABEL = new Set(['LabeledStatement', 'BreakStatement', 'ContinueStatement']);

let _acorn;
function loadAcorn() { if (_acorn === undefined) { try { _acorn = require('acorn'); } catch { _acorn = null; } } return _acorn; }
function remapAstLocations(root, sourceMap, hasBom) {
  if (!root || (!sourceMap && !hasBom)) return root;
  const visitedNodes = new WeakSet();
  const visitedLocs = new WeakSet();
  const mapPos = (pos) => {
    if (!pos || typeof pos !== 'object') return pos;
    const mapped = sourceMap ? resolveOriginalLocation(sourceMap, pos) : { line: pos.line, column: pos.column };
    return { line: mapped.line, column: hasBom && mapped.line === 1 ? mapped.column + 1 : mapped.column };
  };
  const visit = (node) => {
    if (!node || typeof node !== 'object' || visitedNodes.has(node)) return;
    visitedNodes.add(node);
    if (node.loc && typeof node.loc === 'object' && !visitedLocs.has(node.loc)) {
      visitedLocs.add(node.loc);
      node.loc.start = mapPos(node.loc.start);
      node.loc.end = mapPos(node.loc.end);
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'parent') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const item of val) if (item && typeof item === 'object' && typeof item.type === 'string') visit(item);
      } else if (val && typeof val === 'object' && typeof val.type === 'string') visit(val);
    }
  };
  visit(root);
  return root;
}
function parsePackageSpec(spec) {
  if (typeof spec !== 'string') return null;
  const t = spec.trim();
  if (!t || /^[./#]/.test(t) || /^(?:node|https?|file|data):/i.test(t)) return null;
  const parts = t.split('/').filter(Boolean);
  const n = t.startsWith('@') ? 2 : 1;
  if (parts.length < n) return null;
  const pkg = parts.slice(0, n).join('/');
  if (parts.length === n) return { pkg, subpath: null, leaf: null };
  const rawSub = parts.slice(n).join('/').replace(/\.[cm]?[jt]sx?$/i, '');
  const subParts = rawSub.split('/').filter(Boolean);
  return { pkg, subpath: rawSub || null, leaf: subParts.length ? subParts[subParts.length - 1] : null };
}
function getPkgRecord(packages, pkgName) {
  let rec = packages.get(pkgName);
  if (!rec) { rec = { packageName: pkgName, namedExports: new Set(), subpaths: new Set(), memberAccesses: new Set(), opaque: false, locations: [] }; packages.set(pkgName, rec); }
  return rec;
}
function recordLoc(rec, file, line, kind, exportName) { if (rec.locations.length < 25) rec.locations.push(exportName ? { file, line, kind, exportName } : { file, line, kind }); }
function recordSubpath(rec, parsed, file, line, kind) {
  if (parsed.subpath) rec.subpaths.add(parsed.subpath);
  if (parsed.leaf) rec.subpaths.add(parsed.leaf);
  recordLoc(rec, file, line, kind, parsed.leaf || parsed.subpath);
}
function literalString(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  return (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) ? node.quasis[0].value.cooked : null;
}
function recordOpaqueOrSubpath(packages, specNode, file, line, kind) {
  const parsed = parsePackageSpec(literalString(specNode));
  if (!parsed) return;
  const rec = getPkgRecord(packages, parsed.pkg);
  if (parsed.subpath) recordSubpath(rec, parsed, file, line, `${kind}-subpath`);
  else { rec.opaque = true; recordLoc(rec, file, line, kind); }
}
function tryAcornParse(acorn, src, ext) {
  let ast = null;
  for (const sourceType of (ext === '.cjs' ? ['script'] : ['module', 'script'])) { try { ast = acorn.parse(src, { ...ACORN_OPTS, sourceType }); break; } catch { ast = null; } }
  return ast;
}
function parseFileToEstree(code, ext) {
  const acorn = loadAcorn();
  if (!acorn) return { ok: false, reason: 'parser_unavailable', ast: null };
  if (!TS_EXTS.has(ext)) { const ast = tryAcornParse(acorn, code, ext) || tryAcornParse(acorn, neutralizeJsx(code), ext); return ast ? { ok: true, ast, reason: null } : { ok: false, reason: 'parse_error', ast: null }; }
  const prepared = ext === '.tsx' ? neutralizeJsx(code) : code;
  const stripped = stripTypeScriptWithSourceMap(prepared);
  if (!stripped.ok) return { ok: false, reason: stripped.reason, ast: null };
  const ast = tryAcornParse(acorn, stripped.code, ext);
  if (!ast) return { ok: false, reason: 'parse_error', ast: null };
  const hasBom = typeof code === 'string' && code.startsWith('\uFEFF');
  if (stripped.sourceMap || hasBom) remapAstLocations(ast, stripped.sourceMap, hasBom);
  return { ok: true, ast, reason: null };
}
function walkAst(node, parent, parentKey, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node, parent, parentKey);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end') continue;
    const val = node[key];
    if (Array.isArray(val)) for (const item of val) walkAst(item, node, key, visit);
    else if (val && typeof val === 'object' && val.type) walkAst(val, node, key, visit);
  }
}
function staticPropName(member) {
  if (!member || member.type !== 'MemberExpression') return null;
  if (!member.computed && member.property && member.property.type === 'Identifier') return member.property.name;
  return member.computed ? literalString(member.property) : null;
}
function extractPatternKeys(pattern, targetSet, rec, file, line, kind) {
  let hasRest = false;
  for (const prop of pattern.properties || []) {
    if (prop.type !== 'Property' || prop.computed) { hasRest = true; continue; }
    const name = prop.key && (prop.key.type === 'Identifier' ? prop.key.name : literalString(prop.key));
    if (name) { targetSet.add(name); recordLoc(rec, file, line, kind, name); }
  }
  return hasRest;
}
function handleImportDecl(node, relFile, packages, bindings) {
  const line = (node.loc && node.loc.start && node.loc.start.line) || 1;
  const specs = node.specifiers || [];
  if (specs.length === 0) { recordOpaqueOrSubpath(packages, node.source, relFile, line, 'side-effect'); return; }
  const parsed = parsePackageSpec(literalString(node.source));
  if (!parsed) return;
  const rec = getPkgRecord(packages, parsed.pkg);
  if (parsed.subpath) recordSubpath(rec, parsed, relFile, line, 'import-subpath');
  for (const sp of specs) {
    const local = sp.local && sp.local.name;
    if (sp.type === 'ImportSpecifier') {
      const exp = (sp.imported && (sp.imported.name || sp.imported.value)) || local;
      if (exp) { rec.namedExports.add(String(exp)); recordLoc(rec, relFile, line, 'named', String(exp)); }
    } else if ((sp.type === 'ImportDefaultSpecifier' || sp.type === 'ImportNamespaceSpecifier') && local) {
      const isNs = sp.type === 'ImportNamespaceSpecifier';
      bindings.set(local, { kind: parsed.subpath ? 'subpath' : (isNs ? 'namespace' : 'default'), subpath: parsed.subpath, rec, line, hasMemberAccess: false, escaped: false });
      recordLoc(rec, relFile, line, isNs ? 'namespace' : (parsed.subpath ? 'subpath-default' : 'default'), isNs ? undefined : (parsed.leaf || undefined));
    }
  }
}
function handleRequireCall(node, parent, parentKey, relFile, packages, bindings) {
  const parsed = parsePackageSpec(literalString(node.arguments && node.arguments[0]));
  if (!parsed) return;
  const rec = getPkgRecord(packages, parsed.pkg);
  const line = (node.loc && node.loc.start && node.loc.start.line) || 1;
  if (parsed.subpath) recordSubpath(rec, parsed, relFile, line, 'require-subpath');
  if (parent && parent.type === 'VariableDeclarator' && parentKey === 'init') {
    if (parent.id && parent.id.type === 'Identifier') {
      bindings.set(parent.id.name, { kind: parsed.subpath ? 'subpath' : 'cjs', subpath: parsed.subpath, rec, line, hasMemberAccess: false, escaped: false });
      recordLoc(rec, relFile, line, parsed.subpath ? 'require-subpath' : 'require', parsed.leaf || undefined);
    } else if (parent.id && parent.id.type === 'ObjectPattern') {
      if (extractPatternKeys(parent.id, rec.namedExports, rec, relFile, line, 'require-destructure') && !parsed.subpath) rec.opaque = true;
    } else if (!parsed.subpath) { rec.opaque = true; recordLoc(rec, relFile, line, 'require'); }
    return;
  }
  if (parent && parent.type === 'MemberExpression' && parentKey === 'object') {
    const prop = staticPropName(parent);
    if (prop) {
      rec.namedExports.add(prop);
      if (parsed.subpath) rec.subpaths.add(`${parsed.subpath}/${prop}`);
      recordLoc(rec, relFile, line, 'require-member', prop);
    } else if (!parsed.subpath) { rec.opaque = true; recordLoc(rec, relFile, line, 'require-computed'); }
    return;
  }
  if (!parsed.subpath) { rec.opaque = true; recordLoc(rec, relFile, line, 'require'); }
}
function isNonRefId(parent, key) {
  if (!parent) return false;
  const t = parent.type;
  if (NON_REF_DECL.has(t) || (t === 'VariableDeclarator' && key === 'id') || (t === 'ExportSpecifier' && key === 'exported')) return true;
  if ((t === 'MemberExpression' && key === 'property') || ((t === 'Property' || t === 'MethodDefinition' || t === 'PropertyDefinition') && key === 'key')) return !parent.computed;
  return (NON_REF_ID.has(t) && key === 'id') || (NON_REF_LABEL.has(t) && key === 'label');
}
function resolveBindingUsages(ast, bindings, relFile) {
  if (bindings.size === 0) return;
  walkAst(ast, null, null, (node, parent, parentKey) => {
    if (node.type !== 'Identifier' || !bindings.has(node.name) || isNonRefId(parent, parentKey)) return;
    const b = bindings.get(node.name);
    const line = (node.loc && node.loc.start && node.loc.start.line) || b.line;
    if (parent && parent.type === 'MemberExpression' && parentKey === 'object') {
      const prop = staticPropName(parent);
      if (prop) {
        b.hasMemberAccess = true;
        b.rec.memberAccesses.add(prop);
        if (b.subpath) b.rec.memberAccesses.add(`${b.subpath}/${prop}`);
        recordLoc(b.rec, relFile, line, 'member', prop);
      } else b.escaped = true;
    } else if (parent && parent.type === 'VariableDeclarator' && parentKey === 'init' && parent.id && parent.id.type === 'ObjectPattern') {
      b.hasMemberAccess = true;
      if (extractPatternKeys(parent.id, b.rec.memberAccesses, b.rec, relFile, line, 'member-destructure')) b.escaped = true;
    } else b.escaped = true;
  });
  for (const b of bindings.values()) {
    if (b.kind !== 'subpath' && (b.escaped || ((b.kind === 'default' || b.kind === 'cjs') && !b.hasMemberAccess))) b.rec.opaque = true;
  }
}
function analyseEstreeFile(ast, relFile, packages) {
  const bindings = new Map();
  walkAst(ast, null, null, (node, parent, parentKey) => {
    const line = (node.loc && node.loc.start && node.loc.start.line) || 1;
    if (node.type === 'ImportDeclaration') handleImportDecl(node, relFile, packages, bindings);
    else if (node.type === 'ImportExpression') recordOpaqueOrSubpath(packages, node.source, relFile, line, 'dynamic');
    else if (node.type === 'ExportAllDeclaration' && node.source) recordOpaqueOrSubpath(packages, node.source, relFile, line, 'reexport-all');
    else if (node.type === 'ExportNamedDeclaration' && node.source) {
      const parsed = parsePackageSpec(literalString(node.source));
      if (!parsed) return;
      const rec = getPkgRecord(packages, parsed.pkg);
      if (parsed.subpath) recordSubpath(rec, parsed, relFile, line, 'reexport-subpath');
      for (const sp of node.specifiers || []) {
        const exp = sp.local && (sp.local.name || sp.local.value);
        if (exp) { rec.namedExports.add(String(exp)); recordLoc(rec, relFile, line, 'reexport', String(exp)); }
      }
    } else if (node.type === 'CallExpression' && node.callee && node.callee.type === 'Identifier' && node.callee.name === 'require') {
      handleRequireCall(node, parent, parentKey, relFile, packages, bindings);
    }
  });
  resolveBindingUsages(ast, bindings, relFile);
}
function walkSourceFiles(projectRoot, options) {
  const files = [];
  const unreadableDirs = [];
  const excludeTests = options.excludeTests !== false;
  const extraExcludes = new Set(Array.isArray(options.excludeDirs) ? options.excludeDirs : []);
  const walk = (dir, ancestors) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { unreadableDirs.push({ file: ancestors.join('/') || '.', reason: 'unreadable_dir' }); return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!isExcludedDirAt(ancestors, e.name) && !extraExcludes.has(e.name)) walk(path.join(dir, e.name), [...ancestors, e.name]);
      } else if (e.isFile() && SOURCE_EXTS.has(path.extname(e.name).toLowerCase())) {
        const abs = path.join(dir, e.name);
        const rel = repoRelative(projectRoot, abs);
        if (!excludeTests || !isTestPath(rel)) files.push({ abs, rel });
      }
    }
  };
  walk(projectRoot, []);
  return { files, unreadableDirs };
}
function extractProjectImports(projectRoot, options = {}) {
  const packages = new Map();
  const unparsedFiles = [];
  const failRoot = (rootError) => ({ ecosystem: 'npm', projectRoot: projectRoot || null, ok: false, rootError, scannedFiles: 0, unparsedFiles, packages });
  if (!projectRoot || typeof projectRoot !== 'string') return failRoot('Missing projectRoot path');
  let stat;
  try { stat = fs.statSync(projectRoot); } catch { return failRoot(`Project root is unreadable or does not exist: ${projectRoot}`); }
  if (!stat.isDirectory()) return failRoot(`Project root is not a directory: ${projectRoot}`);
  const maxBytes = typeof options.maxFileBytes === 'number' ? options.maxFileBytes : DEFAULT_MAX_FILE_BYTES;
  const { files, unreadableDirs } = walkSourceFiles(projectRoot, options);
  unparsedFiles.push(...unreadableDirs);
  let scannedFiles = 0;
  for (const { abs, rel } of files) {
    let code;
    try {
      if (fs.statSync(abs).size > maxBytes) { unparsedFiles.push({ file: rel, reason: 'file_too_large' }); continue; }
      code = fs.readFileSync(abs, 'utf8');
    } catch { unparsedFiles.push({ file: rel, reason: 'unreadable' }); continue; }
    const parsed = parseFileToEstree(code, path.extname(abs).toLowerCase());
    if (!parsed.ok) { unparsedFiles.push({ file: rel, reason: parsed.reason }); continue; }
    analyseEstreeFile(parsed.ast, rel, packages);
    scannedFiles += 1;
  }
  return { ecosystem: 'npm', projectRoot, ok: true, rootError: null, scannedFiles, unparsedFiles, packages };
}

module.exports = { extractProjectImports, parsePackageSpec };
