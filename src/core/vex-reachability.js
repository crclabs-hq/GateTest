'use strict';

/**
 * Multi-Language Offline Symbol-Level SCA Reachability & CycloneDX 1.6 VEX Exporter.
 *
 * Extracts package imports and actual symbol invocations offline across JS/TS
 * (`parseJsAst`), Python (`ast-python-lexer`), and PHP (`ast-php-lexer`),
 * evaluates offline advisories with four-state honesty (`BLOCKED` / `ADVISORY`
 * / `PASSED` / `NOT CHECKED`), and emits strict CycloneDX 1.6 VEX JSON.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseJsAst, loadTypeScript } = require('./cfg-taint-domain');
const { tokenizePython, splitLogicalLines } = require('./ast-python-lexer');
const { tokenizePhp } = require('./ast-php-lexer');
const { purlFor } = require('./sbom-cyclonedx');
const { isExcludedDirAt } = require('./walk-excludes');
const { isTestPath } = require('./test-paths');
const { stripTypeScriptWithSourceMap, resolveOriginalLocation } = require('./ts-strip-sourcemap');
const PKG_VERSION = require('../../package.json').version;
const MAX_FILE_BYTES = 512 * 1024;
const JS_EXTS = new Set(['.js', '.mjs', '.cjs']);
const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.jsx']);
const PY_EXTS = new Set(['.py', '.pyi']);
const PHP_EXTS = new Set(['.php', '.phtml', '.inc']);
const SUPPORTED_EXTS = new Set([...JS_EXTS, ...TS_EXTS, ...PY_EXTS, ...PHP_EXTS]);
const CDX_SEVERITIES = new Set(['critical', 'high', 'medium', 'low', 'info', 'none', 'unknown']);
const PYPI_ALIASES = Object.freeze({ pyyaml: 'yaml', pillow: 'pil', beautifulsoup4: 'bs4', 'scikit-learn': 'sklearn', pyjwt: 'jwt', 'python-dateutil': 'dateutil' });

const normPath = (p) => String(p || '').replace(/\\/g, '/');
function deterministicUrnUuid(seed) {
  const h = crypto.createHash('sha256').update(seed).digest('hex');
  const v = ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  return `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${v}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}
function parseJsSpec(spec) {
  if (typeof spec !== 'string' || !spec || /^[./#]|^node:/.test(spec)) return null;
  const parts = spec.split('/');
  const min = spec.startsWith('@') ? 2 : 1;
  if (parts.length < min) return null;
  return { pkg: parts.slice(0, min).join('/'), sub: parts.length > min ? parts[parts.length - 1].replace(/\.[cm]?[jt]sx?$/, '') : null };
}
function getPkg(pkgMap, pkg) {
  let e = pkgMap.get(pkg);
  if (!e) { e = { imports: [], calls: [], importedSymbols: new Set(), calledSymbols: new Set() }; pkgMap.set(pkg, e); }
  return e;
}
function addImport(pkgMap, pkg, symbol, file, line) { const e = getPkg(pkgMap, pkg); e.imports.push({ symbol, file, line }); e.importedSymbols.add(symbol); }
function addCall(pkgMap, pkg, symbol, file, line, callee) { const e = getPkg(pkgMap, pkg); e.calls.push({ symbol, file, line, callee }); e.calledSymbols.add(symbol); }
function addMemberCall(pkgMap, b, prop, file, line, callee) {
  if (b.kind === 'named') { addCall(pkgMap, b.pkg, b.symbol, file, line, callee); addCall(pkgMap, b.pkg, `${b.symbol}.${prop}`, file, line, callee); }
  else addCall(pkgMap, b.pkg, prop, file, line, callee);
}
function makeBinder(pkgMap, bindings, relFile) {
  return {
    named(local, pkg, sym, line) { bindings.set(local, { pkg, kind: 'named', symbol: sym }); addImport(pkgMap, pkg, sym, relFile, line); },
    def(local, spec, line) {
      const sym = spec.sub || 'default';
      bindings.set(local, { pkg: spec.pkg, kind: spec.sub ? 'named' : 'default', symbol: sym });
      addImport(pkgMap, spec.pkg, sym, relFile, line);
    },
    ns(local, pkg, line) { bindings.set(local, { pkg, kind: 'namespace', symbol: '*' }); addImport(pkgMap, pkg, '*', relFile, line); },
  };
}
function walkEstree(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const k of Object.keys(node)) {
    if (k === 'loc' || k === 'range') continue;
    const v = node[k];
    if (Array.isArray(v)) { for (const x of v) walkEstree(x, visit); }
    else if (v && typeof v === 'object' && v.type) walkEstree(v, visit);
  }
}
function propNameOf(n) {
  if (!n || n.type !== 'MemberExpression') return null;
  if (!n.computed && n.property && n.property.type === 'Identifier') return n.property.name;
  return (n.computed && n.property && n.property.type === 'Literal' && typeof n.property.value === 'string') ? n.property.value : null;
}
function reqSpecOf(n) {
  if (!n || n.type !== 'CallExpression' || !n.callee || n.callee.type !== 'Identifier' || n.callee.name !== 'require') return null;
  const a0 = n.arguments && n.arguments[0];
  return (a0 && a0.type === 'Literal' && typeof a0.value === 'string') ? parseJsSpec(a0.value) : null;
}
function bindDestructure(pat, pkg, bind, line) {
  for (const p of pat.properties || []) {
    if (p.type !== 'Property') continue;
    const exp = p.key && (p.key.name || (p.key.type === 'Literal' ? String(p.key.value) : null));
    const loc = p.value && (p.value.type === 'Identifier' ? p.value.name : (p.value.type === 'AssignmentPattern' && p.value.left && p.value.left.name));
    if (exp && loc) bind.named(loc, pkg, exp, line);
  }
}

function analyzeEstree(ast, relFile, pkgMap, sourceMap = null) {
  const bindings = new Map();
  const bind = makeBinder(pkgMap, bindings, relFile);
  const lineOf = (n) => (sourceMap ? resolveOriginalLocation(sourceMap, n && n.loc && n.loc.start).line : ((n && n.loc && n.loc.start && n.loc.start.line) || 1));
  walkEstree(ast, (n) => {
    const line = lineOf(n);
    if (n.type === 'ImportDeclaration' && n.source && typeof n.source.value === 'string') {
      const p = parseJsSpec(n.source.value);
      if (!p) return;
      const specs = n.specifiers || [];
      if (specs.length === 0) { addImport(pkgMap, p.pkg, p.sub || '*', relFile, line); return; }
      for (const sp of specs) {
        const local = sp.local && sp.local.name;
        if (!local) continue;
        if (sp.type === 'ImportSpecifier') bind.named(local, p.pkg, (sp.imported && (sp.imported.name || sp.imported.value)) || local, line);
        else if (sp.type === 'ImportDefaultSpecifier') bind.def(local, p, line);
        else if (sp.type === 'ImportNamespaceSpecifier') bind.ns(local, p.pkg, line);
      }
    } else if (n.type === 'VariableDeclarator' && n.init) {
      const r = reqSpecOf(n.init);
      if (r && n.id && n.id.type === 'Identifier') bind.def(n.id.name, r, line);
      else if (r && n.id && n.id.type === 'ObjectPattern') bindDestructure(n.id, r.pkg, bind, line);
      else if (n.init.type === 'MemberExpression' && n.id && n.id.type === 'Identifier') {
        const prop = propNameOf(n.init); const pr = reqSpecOf(n.init.object);
        if (pr && prop) bind.named(n.id.name, pr.pkg, prop, line);
      } else if (n.id && n.id.type === 'ObjectPattern' && n.init.type === 'Identifier' && bindings.has(n.init.name) && bindings.get(n.init.name).kind !== 'named') {
        bindDestructure(n.id, bindings.get(n.init.name).pkg, bind, line);
      }
    }
  });
  walkEstree(ast, (n) => {
    if (n.type !== 'CallExpression' && n.type !== 'NewExpression' && n.type !== 'TaggedTemplateExpression') return;
    const line = lineOf(n);
    const tgt = n.type === 'TaggedTemplateExpression' ? n.tag : n.callee;
    if (!tgt) return;
    if (tgt.type === 'Identifier' && bindings.has(tgt.name)) {
      const b = bindings.get(tgt.name);
      addCall(pkgMap, b.pkg, b.symbol || 'default', relFile, line, tgt.name);
    } else if (tgt.type === 'MemberExpression') {
      const prop = propNameOf(tgt);
      if (!prop) return;
      if (tgt.object && tgt.object.type === 'Identifier' && bindings.has(tgt.object.name)) addMemberCall(pkgMap, bindings.get(tgt.object.name), prop, relFile, line, `${tgt.object.name}.${prop}`);
      else {
        const ro = reqSpecOf(tgt.object);
        if (ro) { addImport(pkgMap, ro.pkg, prop, relFile, line); addCall(pkgMap, ro.pkg, prop, relFile, line, `require('${ro.pkg}').${prop}`); }
      }
    }
  });
}

function analyzeTypeScript(sf, ts, relFile, pkgMap) {
  const bindings = new Map();
  const bind = makeBinder(pkgMap, bindings, relFile);
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const visitImports = (n) => {
    if (ts.isImportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) && !(n.importClause && n.importClause.isTypeOnly)) {
      const p = parseJsSpec(n.moduleSpecifier.text);
      const ic = n.importClause;
      if (p && !ic) addImport(pkgMap, p.pkg, p.sub || '*', relFile, lineOf(n));
      else if (p && ic) {
        const ln = lineOf(n);
        if (ic.name) bind.def(ic.name.text, p, ln);
        if (ic.namedBindings && ts.isNamespaceImport(ic.namedBindings)) bind.ns(ic.namedBindings.name.text, p.pkg, ln);
        else if (ic.namedBindings && ts.isNamedImports(ic.namedBindings)) {
          for (const el of ic.namedBindings.elements) if (!el.isTypeOnly) bind.named(el.name.text, p.pkg, (el.propertyName || el.name).text, ln);
        }
      }
    } else if (ts.isVariableDeclaration(n) && n.initializer && ts.isCallExpression(n.initializer) && ts.isIdentifier(n.initializer.expression)
      && n.initializer.expression.text === 'require' && n.initializer.arguments[0] && ts.isStringLiteral(n.initializer.arguments[0])) {
      const p = parseJsSpec(n.initializer.arguments[0].text);
      if (p && ts.isIdentifier(n.name)) bind.def(n.name.text, p, lineOf(n));
      else if (p && ts.isObjectBindingPattern(n.name)) {
        for (const el of n.name.elements) if (el.name.text) bind.named(el.name.text, p.pkg, (el.propertyName || el.name).text, lineOf(n));
      }
    }
    ts.forEachChild(n, visitImports);
  };
  visitImports(sf);
  if (bindings.size === 0) return;
  const visitCalls = (n) => {
    if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n)) {
      const tgt = ts.isTaggedTemplateExpression(n) ? n.tag : n.expression;
      const ln = lineOf(n);
      if (tgt && ts.isIdentifier(tgt) && bindings.has(tgt.text)) addCall(pkgMap, bindings.get(tgt.text).pkg, bindings.get(tgt.text).symbol || 'default', relFile, ln, tgt.text);
      else if (tgt && ts.isPropertyAccessExpression(tgt) && ts.isIdentifier(tgt.expression) && bindings.has(tgt.expression.text)) {
        addMemberCall(pkgMap, bindings.get(tgt.expression.text), tgt.name.text, relFile, ln, `${tgt.expression.text}.${tgt.name.text}`);
      }
    }
    ts.forEachChild(n, visitCalls);
  };
  visitCalls(sf);
}

function analyzePython(code, relFile, pkgMap) {
  const lines = splitLogicalLines(tokenizePython(code));
  const bindings = new Map();
  for (const { tokens: t } of lines) {
    if (t.length < 2 || t[0].type !== 'ident') continue;
    if (t[0].value === 'import') {
      for (let i = 1; i < t.length;) {
        if (t[i].type !== 'ident') { i += 1; continue; }
        const parts = [t[i].value]; const ln = t[i].line; i += 1;
        while (i + 1 < t.length && t[i].value === '.' && t[i + 1].type === 'ident') { parts.push(t[i + 1].value); i += 2; }
        const alias = (i + 1 < t.length && t[i].value === 'as' && t[i + 1].type === 'ident') ? t[i + 1].value : null;
        if (alias) i += 2;
        const sym = parts.length > 1 ? parts[parts.length - 1] : '*';
        bindings.set(alias || parts[0], { pkg: parts[0], kind: alias && parts.length > 1 ? 'named' : 'module', symbol: alias ? sym : '*' });
        addImport(pkgMap, parts[0], sym, relFile, ln);
        if (i < t.length && t[i].value === ',') i += 1;
      }
    } else if (t[0].value === 'from' && t[1].value !== '.') {
      let i = 1; const mods = [];
      while (i < t.length && t[i].type === 'ident' && t[i].value !== 'import') { mods.push(t[i].value); i += (i + 1 < t.length && t[i + 1].value === '.') ? 2 : 1; }
      if (mods.length === 0 || i >= t.length || t[i].value !== 'import') continue;
      for (i += 1; i < t.length;) {
        if (t[i].value === '*') { addImport(pkgMap, mods[0], '*', relFile, t[i].line); i += 1; continue; }
        if (t[i].type !== 'ident') { i += 1; continue; }
        const sym = t[i].value; const ln = t[i].line; i += 1;
        const local = (i + 1 < t.length && t[i].value === 'as' && t[i + 1].type === 'ident') ? t[i + 1].value : sym;
        if (local !== sym) i += 2;
        bindings.set(local, { pkg: mods[0], kind: 'named', symbol: sym });
        addImport(pkgMap, mods[0], sym, relFile, ln);
      }
    }
  }
  if (bindings.size === 0) return;
  for (const { tokens: t } of lines) {
    if (t.length === 0 || (t[0].type === 'ident' && (t[0].value === 'import' || t[0].value === 'from'))) continue;
    for (let i = 0; i < t.length; i += 1) {
      if (t[i].type !== 'ident' || !bindings.has(t[i].value)) continue;
      const prev = i > 0 ? t[i - 1].value : '';
      if (prev === '.' || prev === 'def' || prev === 'class') continue;
      const b = bindings.get(t[i].value);
      if (i + 1 < t.length && t[i + 1].value === '(') addCall(pkgMap, b.pkg, b.symbol, relFile, t[i].line, t[i].value);
      else if (i + 3 < t.length && t[i + 1].value === '.' && t[i + 2].type === 'ident' && t[i + 3].value === '(') addMemberCall(pkgMap, b, t[i + 2].value, relFile, t[i].line, `${t[i].value}.${t[i + 2].value}`);
    }
  }
}

class PhpBudgetExceeded extends Error {}

function analyzePhp(code, relFile, pkgMap, opts = {}) {
  const tokens = tokenizePhp(code);
  let steps = 0;
  const maxSteps = Number.isFinite(opts.phpStepBudget) ? opts.phpStepBudget : Math.max(100000, tokens.length * 64);
  const tick = () => { steps += 1; if (steps > maxSteps) throw new PhpBudgetExceeded(`PHP walk exceeded its ${maxSteps}-step budget`); };
  const bindings = new Map(); const instances = new Map();
  const readSegs = (idx) => {
    let i = idx < tokens.length && tokens[idx].value === '\\' ? idx + 1 : idx;
    const parts = [];
    while (i < tokens.length && tokens[i].type === 'ident') { parts.push(tokens[i].value); i += (i + 1 < tokens.length && tokens[i + 1].value === '\\') ? 2 : 1; }
    return { parts, next: i };
  };
  const reg = (full, j, ln) => {
    const hasAs = j + 1 < tokens.length && tokens[j].type === 'ident' && tokens[j].value.toLowerCase() === 'as' && tokens[j + 1].type === 'ident';
    const pkg = full.length >= 2 ? `${full[0].toLowerCase()}/${full[1].toLowerCase()}` : full[0].toLowerCase();
    bindings.set(hasAs ? tokens[j + 1].value : full[full.length - 1], { pkg, symbol: full[full.length - 1] });
    addImport(pkgMap, pkg, full[full.length - 1], relFile, ln);
    return hasAs ? j + 2 : j;
  };
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type !== 'ident' || tokens[i].value.toLowerCase() !== 'use' || (tokens[i + 1] && tokens[i + 1].value === '(')) continue;
    let j = i + 1;
    if (j < tokens.length && tokens[j].type === 'ident' && /^(?:function|const)$/i.test(tokens[j].value)) j += 1;
    // Class-body trait use with an adaptation block (`use T { a as b; }`, `use A, B { ... }`): its `{`
    // is not preceded by a namespace `\`. It imports nothing; skip the whole statement, balanced.
    let k = j;
    while (k < tokens.length && tokens[k].value !== ';' && tokens[k].value !== '{') { tick(); k += 1; }
    if (k < tokens.length && tokens[k].value === '{' && tokens[k - 1].value !== '\\') {
      for (let depth = 0; k < tokens.length; k += 1) {
        tick();
        if (tokens[k].value === '{') depth += 1;
        else if (tokens[k].value === '}' && (depth -= 1) === 0) { k += 1; break; }
      }
      i = k - 1;
      continue;
    }
    while (j < tokens.length && tokens[j].value !== ';') {
      tick();
      const base = readSegs(j); j = base.next;
      if (base.parts.length === 0) { j += 1; continue; }
      if (j < tokens.length && tokens[j].value === '{') {
        for (j += 1; j < tokens.length && tokens[j].value !== '}';) {
          tick();
          const sub = readSegs(j); j = sub.next;
          if (sub.parts.length === 0) { j += 1; continue; }
          if (sub.parts.length > 0) j = reg([...base.parts, ...sub.parts], j, tokens[i].line);
          if (j < tokens.length && tokens[j].value === ',') j += 1;
        }
        if (j < tokens.length && tokens[j].value === '}') j += 1;
      } else j = reg(base.parts, j, tokens[i].line);
      if (j < tokens.length && tokens[j].value === ',') j += 1;
    }
    i = j;
  }
  if (bindings.size === 0) return;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'ident' && t.value.toLowerCase() === 'new' && i + 1 < tokens.length && bindings.has(tokens[i + 1].value)) {
      const b = bindings.get(tokens[i + 1].value);
      addCall(pkgMap, b.pkg, b.symbol, relFile, t.line, `new ${tokens[i + 1].value}`);
      if (i >= 2 && tokens[i - 1].value === '=' && tokens[i - 2].type === 'var') instances.set(tokens[i - 2].value, b);
    } else if (t.type === 'ident' && bindings.has(t.value) && i + 3 < tokens.length && tokens[i + 1].value === '::' && tokens[i + 2].type === 'ident' && tokens[i + 3].value === '(') {
      const b = bindings.get(t.value);
      addCall(pkgMap, b.pkg, tokens[i + 2].value, relFile, t.line, `${t.value}::${tokens[i + 2].value}`);
      addCall(pkgMap, b.pkg, `${b.symbol}::${tokens[i + 2].value}`, relFile, t.line, `${t.value}::${tokens[i + 2].value}`);
    } else if (t.type === 'var' && instances.has(t.value) && i + 3 < tokens.length && (tokens[i + 1].value === '->' || tokens[i + 1].value === '?->') && tokens[i + 2].type === 'ident' && tokens[i + 3].value === '(') {
      addCall(pkgMap, instances.get(t.value).pkg, tokens[i + 2].value, relFile, t.line, `${t.value}->${tokens[i + 2].value}`);
    }
  }
}

function extractImportedSymbols(files, opts = {}) {
  const pkgMap = new Map(); const notChecked = [];
  let parsedFiles = 0; let skippedTestFiles = 0;
  if (!Array.isArray(files) || files.length === 0) {
    return { status: 'not_checked', parsedFiles: 0, skippedTestFiles: 0, notChecked: [{ file: '<input>', reason: 'no source files supplied' }], packages: pkgMap };
  }
  for (const item of files) {
    const rel = normPath(item && (item.path || item.file || item.filePath));
    if (!rel) continue;
    if (!opts.includeTests && isTestPath(rel)) { skippedTestFiles += 1; continue; }
    const content = item.content ?? item.code ?? item.source;
    if (typeof content !== 'string') { notChecked.push({ file: rel, reason: 'unreadable or missing file content' }); continue; }
    const ext = path.extname(rel).toLowerCase();
    if (JS_EXTS.has(ext) || TS_EXTS.has(ext)) {
      let parsed = parseJsAst(content, rel, opts.parseIndex || null, opts.ts || null);
      let sourceMap = null;
      if (parsed.status === 'parser_unavailable' && (ext === '.ts' || ext === '.mts' || ext === '.cts')) {
        const stripped = stripTypeScriptWithSourceMap(content);
        if (!stripped.ok) parsed = { status: stripped.reason || 'parse_error', ast: null };
        else { parsed = parseJsAst(stripped.code, rel.replace(/\.([mc]?)ts$/i, '.$1js')); sourceMap = stripped.sourceMap; }
      }
      if (parsed.status !== 'ok' || !parsed.ast) { notChecked.push({ file: rel, reason: parsed.error ? `${parsed.status}: ${parsed.error}` : parsed.status }); continue; }
      if (parsed.dialect === 'typescript') {
        const ts = opts.ts || (opts.parseIndex && opts.parseIndex._ts) || loadTypeScript();
        if (!ts) { notChecked.push({ file: rel, reason: 'parser_unavailable' }); continue; }
        analyzeTypeScript(parsed.ast, ts, rel, pkgMap);
      } else if (parsed.dialect === 'estree') analyzeEstree(parsed.ast, rel, pkgMap, sourceMap);
      else { notChecked.push({ file: rel, reason: 'unsupported_dialect' }); continue; }
      parsedFiles += 1;
    } else if (PY_EXTS.has(ext)) { analyzePython(content, rel, pkgMap); parsedFiles += 1; }
    else if (PHP_EXTS.has(ext)) {
      try { analyzePhp(content, rel, pkgMap, opts); parsedFiles += 1; }
      catch (err) { if (!(err instanceof PhpBudgetExceeded)) throw err; notChecked.push({ file: rel, reason: err.message }); }
    }
  }
  return { status: parsedFiles === 0 ? 'not_checked' : 'checked', parsedFiles, skippedTestFiles, notChecked, packages: pkgMap };
}

function findPackageEntry(packages, adv) {
  const raw = String(adv.packageName || '').trim();
  if (!raw) return null;
  if (packages.has(raw)) return packages.get(raw);
  const lower = raw.toLowerCase();
  if (packages.has(lower)) return packages.get(lower);
  const eco = String(adv.ecosystem || '').toLowerCase();
  if ((eco === 'pypi' || eco === 'python') && PYPI_ALIASES[lower] && packages.has(PYPI_ALIASES[lower])) return packages.get(PYPI_ALIASES[lower]);
  const norm = lower.replace(/[-_]+/g, '_');
  for (const [k, v] of packages.entries()) if (k.toLowerCase() === lower || k.toLowerCase().replace(/[-_]+/g, '_') === norm) return v;
  return null;
}
function dedupeCallSites(calls) {
  const seen = new Set(); const out = [];
  for (const c of calls) { const k = `${c.file}:${c.line}:${c.symbol}`; if (!seen.has(k)) { seen.add(k); out.push({ file: c.file, line: c.line, symbol: c.symbol }); } }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.symbol.localeCompare(b.symbol));
}

function evaluateAdvisoryReachability(files, advisories, opts = {}) {
  const idx = (files && !Array.isArray(files) && files.packages instanceof Map) ? files : extractImportedSymbols(files, opts);
  const list = Array.isArray(advisories) ? advisories : [];
  const mk = (a, vexState, justification, verdict, callSites, detail) => ({
    id: a.id, packageName: a.packageName, version: a.version || 'unspecified', ecosystem: a.ecosystem || 'npm',
    purl: a.purl || purlFor(a.packageName, a.version || '', a.ecosystem || 'npm'),
    severity: a.severity || 'unknown', description: a.description || '', source: a.source || 'offline-advisory-feed',
    vexState, justification, verdict, callSites, detail,
  });
  if (idx.status === 'not_checked') {
    const findings = list.map((a) => mk(a, 'in_triage', null, 'NOT CHECKED', [], 'Application source files were empty, unreadable, or could not be parsed.'));
    return { status: 'not_checked', verdict: 'NOT CHECKED', parsedFiles: idx.parsedFiles, skippedTestFiles: idx.skippedTestFiles, notChecked: idx.notChecked, summary: { total: findings.length, exploitable: 0, inTriage: 0, notAffected: 0, notChecked: findings.length }, findings };
  }
  const hasUnparsed = Array.isArray(idx.notChecked) && idx.notChecked.length > 0;
  const findings = []; let exploitable = 0; let inTriage = 0; let notAffected = 0; let notCheckedCount = 0;
  for (const adv of list) {
    const pkgEntry = findPackageEntry(idx.packages, adv);
    const affected = Array.isArray(adv.affectedSymbols) ? adv.affectedSymbols.filter(Boolean) : [];
    if (!pkgEntry || pkgEntry.imports.length === 0) {
      if (hasUnparsed) { notCheckedCount += 1; findings.push(mk(adv, 'in_triage', null, 'NOT CHECKED', [], `Package ${adv.packageName} not seen in parsed files, but ${idx.notChecked.length} file(s) could not be parsed.`)); continue; }
      notAffected += 1;
      findings.push(mk(adv, 'not_affected', 'code_not_reachable', 'PASSED', [], `Package ${adv.packageName} is never imported in non-test application source.`));
      continue;
    }
    if (affected.length > 0) {
      const affSet = new Set(affected);
      const matched = dedupeCallSites(pkgEntry.calls.filter((c) => affSet.has(c.symbol)));
      if (matched.length > 0) {
        exploitable += 1;
        findings.push(mk(adv, 'exploitable', null, 'BLOCKED', matched, `Vulnerable symbol(s) directly invoked in application source: ${matched.slice(0, 5).map((c) => `${c.file}:${c.line} (${c.symbol})`).join(', ')}.`));
        continue;
      }
      const importedAffected = [...pkgEntry.importedSymbols].some((s) => affSet.has(s));
      const safeNamed = !pkgEntry.importedSymbols.has('*') && !pkgEntry.importedSymbols.has('default') && !importedAffected;
      if ((pkgEntry.calls.length > 0 && !importedAffected) || safeNamed) {
        if (hasUnparsed) { notCheckedCount += 1; findings.push(mk(adv, 'in_triage', null, 'NOT CHECKED', [], `Affected symbols [${affected.join(', ')}] not seen in parsed files, but ${idx.notChecked.length} file(s) could not be parsed.`)); continue; }
        notAffected += 1;
        const used = [...pkgEntry.calledSymbols].sort().join(', ') || [...pkgEntry.importedSymbols].sort().join(', ');
        findings.push(mk(adv, 'not_affected', 'code_not_reachable', 'PASSED', [], `Package ${adv.packageName} is imported (${used}), but zero affected symbols [${affected.join(', ')}] are invoked.`));
        continue;
      }
    }
    inTriage += 1;
    findings.push(mk(adv, 'in_triage', null, 'ADVISORY', dedupeCallSites(pkgEntry.calls), `Package ${adv.packageName} is imported in application source; symbol-level reachability requires triage.`));
  }
  return { status: 'checked', verdict: exploitable > 0 ? 'BLOCKED' : (notCheckedCount > 0 || hasUnparsed ? 'NOT CHECKED' : (inTriage > 0 ? 'ADVISORY' : 'PASSED')), parsedFiles: idx.parsedFiles, skippedTestFiles: idx.skippedTestFiles, notChecked: idx.notChecked, summary: { total: findings.length, exploitable, inTriage, notAffected, notChecked: notCheckedCount }, findings };
}

function buildCycloneDxVexBom(reachabilityResult, opts = {}) {
  const findings = Array.isArray(reachabilityResult && reachabilityResult.findings) ? reachabilityResult.findings : [];
  const s = (reachabilityResult && reachabilityResult.summary) || {};
  const compMap = new Map(); const vulnerabilities = [];
  for (const f of findings) {
    const bomRef = f.purl || `vex:pkg:${f.ecosystem || 'generic'}:${f.packageName}`;
    if (!compMap.has(bomRef)) {
      const comp = { type: 'library', 'bom-ref': bomRef, name: f.packageName, version: f.version || 'unspecified' };
      if (f.purl) comp.purl = f.purl;
      compMap.set(bomRef, comp);
    }
    const analysis = { state: f.vexState || 'in_triage', detail: f.detail || '' };
    if (f.vexState === 'not_affected' && f.justification) analysis.justification = f.justification;
    const rawSev = String(f.severity || 'unknown').toLowerCase();
    const sev = rawSev === 'moderate' ? 'medium' : (CDX_SEVERITIES.has(rawSev) ? rawSev : 'unknown');
    const vuln = { id: String(f.id || 'UNKNOWN'), source: { name: String(f.source || 'offline-advisory-feed') }, ratings: [{ severity: sev }], affects: [{ ref: bomRef }], analysis };
    if (f.description) vuln.description = String(f.description);
    vulnerabilities.push(vuln);
  }
  const components = [...compMap.values()].sort((a, b) => a['bom-ref'].localeCompare(b['bom-ref']));
  const seed = `vex:${opts.projectName || 'workspace'}:${vulnerabilities.map((v) => `${v.id}:${v.analysis.state}`).join('\n')}`;
  const metadata = {
    timestamp: opts.timestamp || new Date().toISOString(),
    tools: { components: [{ type: 'application', name: 'gatetest', version: PKG_VERSION }] },
    properties: [
      ['gatetest:bom-kind', 'vex'], ['gatetest:vex:verdict', String((reachabilityResult && reachabilityResult.verdict) || 'NOT CHECKED')],
      ['gatetest:vex:exploitable', String(s.exploitable || 0)], ['gatetest:vex:in-triage', String(s.inTriage || 0)],
      ['gatetest:vex:not-affected', String(s.notAffected || 0)], ['gatetest:vex:not-checked', String(s.notChecked || 0)],
    ].map(([name, value]) => ({ name, value })),
  };
  if (opts.projectName) metadata.component = { type: 'application', name: String(opts.projectName), 'bom-ref': 'root' };
  return { bomFormat: 'CycloneDX', specVersion: '1.6', serialNumber: deterministicUrnUuid(seed), version: 1, metadata, components, vulnerabilities };
}

function readBoundedNoToctou(fullPath, rel, notChecked) {
  let fd = null;
  try {
    fd = fs.openSync(fullPath, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    if (st.size > MAX_FILE_BYTES) { notChecked.push({ file: rel, reason: `exceeds ${MAX_FILE_BYTES} byte scan cap` }); return null; }
    return fs.readFileSync(fd, 'utf8');
  } catch (err) { notChecked.push({ file: rel, reason: `read failed: ${err.code || err.message}` }); return null; }
  finally { if (fd !== null) { try { fs.closeSync(fd); } catch (e) { notChecked.push({ file: rel, reason: `close failed: ${e.code || e.message}` }); } } }
}
function analyzeDirectoryReachability(rootDir, advisories, opts = {}) {
  const maxFiles = opts.maxFiles || 2000;
  const files = []; const notChecked = [];
  const queue = [{ dir: rootDir, ancestors: [] }];
  while (queue.length > 0 && files.length < maxFiles) {
    const { dir, ancestors } = queue.shift();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (err) { notChecked.push({ file: normPath(path.relative(rootDir, dir)) || '.', reason: `readdir failed: ${err.code || err.message}` }); continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (files.length >= maxFiles) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { if (!isExcludedDirAt(ancestors, ent.name)) queue.push({ dir: full, ancestors: [...ancestors, ent.name] }); continue; }
      if (!ent.isFile() || !SUPPORTED_EXTS.has(path.extname(ent.name).toLowerCase())) continue;
      const rel = normPath(path.relative(rootDir, full));
      if (!opts.includeTests && isTestPath(rel)) continue;
      const content = readBoundedNoToctou(full, rel, notChecked);
      if (content !== null) files.push({ path: rel, content });
    }
  }
  const idx = extractImportedSymbols(files, opts);
  const mergedIdx = notChecked.length > 0 ? { ...idx, notChecked: [...notChecked, ...idx.notChecked] } : idx;
  const result = evaluateAdvisoryReachability(mergedIdx, advisories, opts);
  return { ...result, bom: buildCycloneDxVexBom(result, { ...opts, projectName: opts.projectName || path.basename(path.resolve(rootDir)) }) };
}
module.exports = { extractImportedSymbols, evaluateAdvisoryReachability, buildCycloneDxVexBom, analyzeDirectoryReachability };
