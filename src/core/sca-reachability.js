'use strict';

/**
 * Symbol-Level AST SCA Reachability Analyzer (JS/TS).
 *
 * Moves beyond package-level "is lodash imported?" to symbol-level call-site
 * proof: "is `lodash.template` actually invoked in shipped production code?"
 *
 * Parses production JS/TS files via `acorn` / `typescript` (lazy-loaded, or
 * consuming a shared `ParseIndex` when injected) to map:
 *   - Package imports (ESM named/default/namespace + CJS require + subpath imports
 *     such as `require('lodash/merge')` or `import merge from 'lodash/merge'`)
 *   - Actual AST `CallExpression` / `NewExpression` call sites resolving local
 *     bindings back to `(packageName, symbolName)` with exact `{ file, line }`.
 *
 * Classification states (honest, never silent):
 *   - `symbol_reachable`        a vulnerable symbol is imported AND invoked in prod
 *   - `imported_symbol_unused`  package is imported, but none of the vulnerable symbols are invoked
 *   - `package_reachable`       package is imported and called (no specific symbol list supplied)
 *   - `imported_never_called`   package is imported in prod, never called
 *   - `not_imported`            package is never imported in shipped production source
 *   - `not_checked`             parser unavailable or file failed to parse
 */

const fs = require('fs');
const path = require('path');
const { repoRelative } = require('./repo-path');
const { isTestPath } = require('./test-paths');
const { collectSourceFiles } = require('./import-graph');
const { stripTypeScriptWithSourceMap, resolveOriginalLocation } = require('./ts-strip-sourcemap');

const NOT_SHIPPED_RE = /(^|\/)(cypress|scripts?|tools?|bench(marks?)?|docs?)\/|\.bench\.[a-z]+$|\.config(?:\.[\w-]+)*\.[cm]?[jt]s$/i;
const JS_EXTS = new Set(['.js', '.mjs', '.cjs']);
const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.jsx']);
const ACORN_OPTS = {
  ecmaVersion: 'latest',
  locations: true,
  allowHashBang: true,
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  allowImportExportEverywhere: true,
};

let _acorn;
function loadAcorn() {
  if (_acorn !== undefined) return _acorn;
  try { _acorn = require('acorn'); } catch { _acorn = null; }
  return _acorn;
}

let _ts;
function loadTs() {
  if (_ts !== undefined) return _ts;
  try { _ts = require('typescript'); } catch { _ts = null; }
  return _ts;
}

function parseEstreeWithAcorn(acorn, code, isCjs) {
  try {
    return acorn.parse(code, { ...ACORN_OPTS, sourceType: isCjs ? 'script' : 'module' });
  } catch {
    /* error-ok: retry as script when module-mode parsing fails on CJS/ambient constructs */
    if (isCjs) return null;
    try {
      return acorn.parse(code, { ...ACORN_OPTS, sourceType: 'script' });
    } catch {
      /* error-ok: malformed JS/TS fails closed as parse_error in caller */
      return null;
    }
  }
}

/** Split specifier into `{ pkg, subpathSymbol }`. `'lodash/merge'` -> `{ pkg: 'lodash', subpathSymbol: 'merge' }`. */
function parsePackageSpec(spec) {
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:') || spec.startsWith('#')) return null;
  const parts = spec.split('/');
  if (spec.startsWith('@')) {
    if (parts.length < 2) return null;
    const pkg = `${parts[0]}/${parts[1]}`;
    const sub = parts.length > 2 ? parts[parts.length - 1].replace(/\.[cm]?[jt]sx?$/, '') : null;
    return { pkg, subpathSymbol: sub };
  }
  const pkg = parts[0];
  const sub = parts.length > 1 ? parts[parts.length - 1].replace(/\.[cm]?[jt]sx?$/, '') : null;
  return { pkg, subpathSymbol: sub };
}

function recordImport(pkgMap, pkg, symbol, file, line) {
  if (!pkgMap.has(pkg)) pkgMap.set(pkg, { imports: [], calls: [], calledSymbols: new Set() });
  pkgMap.get(pkg).imports.push({ symbol, file, line });
}

function recordCall(pkgMap, pkg, symbol, file, line, callee) {
  if (!pkgMap.has(pkg)) pkgMap.set(pkg, { imports: [], calls: [], calledSymbols: new Set() });
  const entry = pkgMap.get(pkg);
  entry.calls.push({ symbol, file, line, callee });
  entry.calledSymbols.add(symbol);
}

function walkEstree(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range') continue;
    const val = node[key];
    if (Array.isArray(val)) for (const item of val) walkEstree(item, visit);
    else if (val && typeof val === 'object' && val.type) walkEstree(val, visit);
  }
}

function analyseEstreeFile(ast, relFile, pkgMap, sourceMap = null) {
  // localName -> { pkg, kind: 'named'|'default'|'namespace', symbol: string|null }
  const bindings = new Map();
  const lineOf = (node) => {
    const start = node && node.loc && node.loc.start;
    return sourceMap ? resolveOriginalLocation(sourceMap, start).line : ((start && start.line) || 1);
  };

  // Pass 1: collect imports and require() declarations
  walkEstree(ast, (node) => {
    const line = lineOf(node);
    if (node.type === 'ImportDeclaration' && node.source && typeof node.source.value === 'string') {
      const parsed = parsePackageSpec(node.source.value);
      if (!parsed) return;
      if ((node.specifiers || []).length === 0) {
        recordImport(pkgMap, parsed.pkg, parsed.subpathSymbol || '*', relFile, line);
      }
      for (const sp of node.specifiers || []) {
        const local = sp.local && sp.local.name;
        if (!local) continue;
        if (sp.type === 'ImportSpecifier') {
          const sym = (sp.imported && sp.imported.name) || local;
          bindings.set(local, { pkg: parsed.pkg, kind: 'named', symbol: sym });
          recordImport(pkgMap, parsed.pkg, sym, relFile, line);
        } else if (sp.type === 'ImportDefaultSpecifier') {
          const sym = parsed.subpathSymbol || 'default';
          bindings.set(local, { pkg: parsed.pkg, kind: parsed.subpathSymbol ? 'named' : 'default', symbol: sym });
          recordImport(pkgMap, parsed.pkg, sym, relFile, line);
        } else if (sp.type === 'ImportNamespaceSpecifier') {
          bindings.set(local, { pkg: parsed.pkg, kind: 'namespace', symbol: '*' });
          recordImport(pkgMap, parsed.pkg, '*', relFile, line);
        }
      }
    } else if (node.type === 'VariableDeclarator' && node.init && node.init.type === 'CallExpression'
        && node.init.callee && node.init.callee.type === 'Identifier' && node.init.callee.name === 'require'
        && node.init.arguments && node.init.arguments[0] && node.init.arguments[0].type === 'Literal'
        && typeof node.init.arguments[0].value === 'string') {
      const parsed = parsePackageSpec(node.init.arguments[0].value);
      if (!parsed) return;
      if (node.id && node.id.type === 'Identifier') {
        const sym = parsed.subpathSymbol || 'default';
        bindings.set(node.id.name, { pkg: parsed.pkg, kind: parsed.subpathSymbol ? 'named' : 'default', symbol: sym });
        recordImport(pkgMap, parsed.pkg, sym, relFile, line);
      } else if (node.id && node.id.type === 'ObjectPattern') {
        for (const prop of node.id.properties || []) {
          if (prop.type !== 'Property') continue;
          const exported = prop.key && prop.key.name;
          const local = prop.value && prop.value.name;
          if (exported && local) {
            bindings.set(local, { pkg: parsed.pkg, kind: 'named', symbol: exported });
            recordImport(pkgMap, parsed.pkg, exported, relFile, line);
          }
        }
      }
    }
  });

  if (bindings.size === 0) return;

  // Pass 2: collect AST call sites on imported bindings
  walkEstree(ast, (node) => {
    if (node.type !== 'CallExpression' && node.type !== 'NewExpression') return;
    const line = lineOf(node);
    const callee = node.callee;
    if (callee && callee.type === 'Identifier' && bindings.has(callee.name)) {
      const b = bindings.get(callee.name);
      recordCall(pkgMap, b.pkg, b.symbol || 'default', relFile, line, callee.name);
    } else if (callee && callee.type === 'MemberExpression' && !callee.computed
        && callee.object && callee.object.type === 'Identifier' && bindings.has(callee.object.name)
        && callee.property && callee.property.name) {
      const b = bindings.get(callee.object.name);
      recordCall(pkgMap, b.pkg, callee.property.name, relFile, line, `${callee.object.name}.${callee.property.name}`);
    }
  });
}

function analyseTypeScriptFile(sf, ts, relFile, pkgMap) {
  const bindings = new Map();
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

  function visitImports(node) {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      // Skip `import type` — erased at compile time, never executes in prod
      if (node.importClause && node.importClause.isTypeOnly) return;
      const parsed = parsePackageSpec(node.moduleSpecifier.text);
      if (!parsed) return;
      const line = lineOf(node);
      const ic = node.importClause;
      if (!ic) {
        recordImport(pkgMap, parsed.pkg, parsed.subpathSymbol || '*', relFile, line);
        return;
      }
      if (ic.name) {
        const sym = parsed.subpathSymbol || 'default';
        bindings.set(ic.name.text, { pkg: parsed.pkg, kind: parsed.subpathSymbol ? 'named' : 'default', symbol: sym });
        recordImport(pkgMap, parsed.pkg, sym, relFile, line);
      }
      if (ic.namedBindings) {
        if (ts.isNamespaceImport(ic.namedBindings)) {
          bindings.set(ic.namedBindings.name.text, { pkg: parsed.pkg, kind: 'namespace', symbol: '*' });
          recordImport(pkgMap, parsed.pkg, '*', relFile, line);
        } else if (ts.isNamedImports(ic.namedBindings)) {
          for (const el of ic.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            const exported = (el.propertyName || el.name).text;
            const local = el.name.text;
            bindings.set(local, { pkg: parsed.pkg, kind: 'named', symbol: exported });
            recordImport(pkgMap, parsed.pkg, exported, relFile, line);
          }
        }
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)
        && ts.isIdentifier(node.initializer.expression) && node.initializer.expression.text === 'require'
        && node.initializer.arguments[0] && ts.isStringLiteral(node.initializer.arguments[0])) {
      const parsed = parsePackageSpec(node.initializer.arguments[0].text);
      if (!parsed) return;
      const line = lineOf(node);
      if (ts.isIdentifier(node.name)) {
        const sym = parsed.subpathSymbol || 'default';
        bindings.set(node.name.text, { pkg: parsed.pkg, kind: parsed.subpathSymbol ? 'named' : 'default', symbol: sym });
        recordImport(pkgMap, parsed.pkg, sym, relFile, line);
      } else if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          const exported = (el.propertyName || el.name).text;
          const local = el.name.text;
          if (exported && local) {
            bindings.set(local, { pkg: parsed.pkg, kind: 'named', symbol: exported });
            recordImport(pkgMap, parsed.pkg, exported, relFile, line);
          }
        }
      }
    }
    ts.forEachChild(node, visitImports);
  }
  visitImports(sf);
  if (bindings.size === 0) return;

  function visitCalls(node) {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const expr = node.expression;
      const line = lineOf(node);
      if (ts.isIdentifier(expr) && bindings.has(expr.text)) {
        const b = bindings.get(expr.text);
        recordCall(pkgMap, b.pkg, b.symbol || 'default', relFile, line, expr.text);
      } else if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) && bindings.has(expr.expression.text)) {
        const b = bindings.get(expr.expression.text);
        recordCall(pkgMap, b.pkg, expr.name.text, relFile, line, `${expr.expression.text}.${expr.name.text}`);
      }
    }
    ts.forEachChild(node, visitCalls);
  }
  visitCalls(sf);
}

/**
 * Build a symbol-level AST reachability index across all shipped production JS/TS files.
 */
function buildSymbolReachabilityIndex(projectRoot, options = {}) {
  const pkgMap = new Map();
  const notCheckedFiles = [];
  const parseIndex = options.parseIndex || null;

  const files = collectSourceFiles(projectRoot).filter((abs) => {
    const rel = repoRelative(projectRoot, abs);
    return !isTestPath(rel) && !NOT_SHIPPED_RE.test(rel);
  });

  let parsedFiles = 0;
  for (const abs of files) {
    const rel = repoRelative(projectRoot, abs);
    const ext = path.extname(abs).toLowerCase();
    let text;
    try { text = fs.readFileSync(abs, 'utf8'); } catch {
      notCheckedFiles.push({ file: rel, reason: 'unreadable' });
      continue;
    }

    if (parseIndex && typeof parseIndex.parse === 'function') {
      const entry = parseIndex.parse(abs, text);
      if (entry.ok && entry.ast) {
        if (entry.dialect === 'estree') {
          analyseEstreeFile(entry.ast, rel, pkgMap);
          parsedFiles += 1;
          continue;
        }
        if (entry.dialect === 'typescript') {
          const ts = options.ts || parseIndex._ts || loadTs();
          if (!ts) {
            notCheckedFiles.push({ file: rel, reason: 'parser_unavailable' });
            continue;
          }
          analyseTypeScriptFile(entry.ast, ts, rel, pkgMap);
          parsedFiles += 1;
          continue;
        }
        notCheckedFiles.push({ file: rel, reason: 'unsupported_dialect' });
        continue;
      }
      const canStripFallback = entry.reason === 'parser_unavailable' && (ext === '.ts' || ext === '.mts' || ext === '.cts');
      if (!canStripFallback) {
        notCheckedFiles.push({ file: rel, reason: entry.reason || 'parse_error' });
        continue;
      }
    }

    if (JS_EXTS.has(ext)) {
      const acorn = loadAcorn();
      if (!acorn) { notCheckedFiles.push({ file: rel, reason: 'parser_unavailable' }); continue; }
      const ast = parseEstreeWithAcorn(acorn, text, ext === '.cjs');
      if (!ast) { notCheckedFiles.push({ file: rel, reason: 'parse_error' }); continue; }
      analyseEstreeFile(ast, rel, pkgMap);
      parsedFiles += 1;
    } else if (TS_EXTS.has(ext)) {
      const ts = options.ts || loadTs();
      if (ts) {
        const kind = ext === '.tsx' ? ts.ScriptKind.TSX : ext === '.jsx' ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
        const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, kind);
        if (sf.parseDiagnostics && sf.parseDiagnostics.length > 0) {
          notCheckedFiles.push({ file: rel, reason: 'parse_error' });
          continue;
        }
        analyseTypeScriptFile(sf, ts, rel, pkgMap);
        parsedFiles += 1;
      } else if (ext === '.ts' || ext === '.mts' || ext === '.cts') {
        const acorn = loadAcorn();
        if (!acorn) { notCheckedFiles.push({ file: rel, reason: 'parser_unavailable' }); continue; }
        const stripped = stripTypeScriptWithSourceMap(text);
        if (!stripped.ok) { notCheckedFiles.push({ file: rel, reason: stripped.reason || 'parse_error' }); continue; }
        const ast = parseEstreeWithAcorn(acorn, stripped.code, ext === '.cts');
        if (!ast) { notCheckedFiles.push({ file: rel, reason: 'parse_error' }); continue; }
        analyseEstreeFile(ast, rel, pkgMap, stripped.sourceMap);
        parsedFiles += 1;
      } else {
        notCheckedFiles.push({ file: rel, reason: 'parser_unavailable' });
      }
    }
  }

  return {
    status: parsedFiles === 0 && notCheckedFiles.length > 0 ? 'not_checked' : 'checked',
    parsedFiles,
    totalFiles: files.length,
    notCheckedFiles,
    packages: pkgMap,
  };
}

/**
 * Classify a package (and optional vulnerable symbol names) against the AST call index.
 */
function classifySymbolReachability(pkgName, vulnerableSymbols, index) {
  if (!index || index.status === 'not_checked') {
    return { status: 'not_checked', callSites: [], reason: 'AST reachability parser unavailable or no files parsed' };
  }
  const hasUnparsed = Array.isArray(index.notCheckedFiles) && index.notCheckedFiles.length > 0;
  const info = index.packages.get(pkgName);
  if (!info || info.imports.length === 0) {
    if (hasUnparsed) {
      return { status: 'not_checked', callSites: [], reason: `${pkgName} not seen in parsed files, but ${index.notCheckedFiles.length} file(s) could not be parsed` };
    }
    return { status: 'not_imported', callSites: [], reason: `${pkgName} is not imported from shipped production source` };
  }
  const syms = Array.isArray(vulnerableSymbols) ? vulnerableSymbols.filter(Boolean) : [];
  if (syms.length > 0) {
    const matched = info.calls.filter((c) => syms.includes(c.symbol));
    if (matched.length > 0) {
      return {
        status: 'symbol_reachable',
        callSites: matched,
        reason: `vulnerable symbol(s) [${[...new Set(matched.map((c) => c.symbol))].join(', ')}] invoked in production source (${matched[0].file}:${matched[0].line})`,
      };
    }
    if (hasUnparsed) {
      return { status: 'not_checked', callSites: info.calls, reason: `${pkgName} vulnerable symbol(s) not seen in parsed files, but ${index.notCheckedFiles.length} file(s) could not be parsed` };
    }
    return {
      status: 'imported_symbol_unused',
      callSites: info.calls,
      reason: `${pkgName} is imported, but none of the vulnerable symbol(s) [${syms.join(', ')}] are called in shipped production source`,
    };
  }
  if (info.calls.length > 0) {
    return {
      status: 'package_reachable',
      callSites: info.calls,
      reason: `${pkgName} is imported and called in production source (${info.calls[0].file}:${info.calls[0].line})`,
    };
  }
  if (hasUnparsed) {
    return { status: 'not_checked', callSites: [], reason: `${pkgName} calls not seen in parsed files, but ${index.notCheckedFiles.length} file(s) could not be parsed` };
  }
  return {
    status: 'imported_never_called',
    callSites: [],
    reason: `${pkgName} is imported in production source (${info.imports[0].file}:${info.imports[0].line}) but no call site was found`,
  };
}

module.exports = {
  buildSymbolReachabilityIndex,
  classifySymbolReachability,
  parsePackageSpec,
};
