'use strict';

/**
 * Single-pass, content-hash-cached AST & structural fact index.
 *
 * Eliminates redundant disk reads and regex re-walks across engine modules by
 * parsing each source file at most once per content SHA-256 hash inside a
 * memory-bounded LRU cache (`BoundedLru`).
 *
 * Supported parsers:
 *   - JavaScript (.js, .mjs, .cjs): parsed directly with `acorn` (ESTree AST)
 *   - TypeScript & JSX (.ts, .tsx, .mts, .cts, .jsx): parsed with `typescript`
 *     compiler API when available (falling back gracefully to explicit
 *     `{ ok: false, reason: 'parser_unavailable' }` — never silently pretending
 *     an unparsed file is clean).
 *   - Non-JS/TS files: explicitly return `{ ok: false, reason: 'unsupported_language' }`.
 *
 * All structural facts (`imports`, `exports`, `functions`, `calls`, `assignments`)
 * are extracted lazily once per cached parse entry and reused by every consumer.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { BoundedLru } = require('./bounded-lru');

const JS_EXTS = new Set(['.js', '.mjs', '.cjs']);
const TS_OR_JSX_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.jsx']);
const MAX_PARSE_BYTES = 1024 * 1024; // 1 MB guard against minified bundles
const DEFAULT_MAX_ENTRIES = 2000;
const DEFAULT_MAX_WEIGHT = 64 * 1024 * 1024; // ~64 MB char-weighted budget

let _acornCached;
function loadAcorn() {
  if (_acornCached !== undefined) return _acornCached;
  try {
    _acornCached = require('acorn');
    return _acornCached;
  } catch {
    _acornCached = null;
    return null;
  }
}

let _tsCached;
function loadTypeScript() {
  if (_tsCached !== undefined) return _tsCached;
  try {
    _tsCached = require('typescript');
    return _tsCached;
  } catch {
    // Fallback to website's vendored TypeScript when running inside the monorepo
    try {
      const localTs = path.join(__dirname, '..', '..', 'website', 'node_modules', 'typescript');
      _tsCached = require(localTs);
      return _tsCached;
    } catch {
      _tsCached = null;
      return null;
    }
  }
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function detectLanguage(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return 'typescript';
  if (ext === '.tsx') return 'tsx';
  if (ext === '.jsx') return 'jsx';
  if (JS_EXTS.has(ext)) return 'javascript';
  if (ext === '.py' || ext === '.pyw') return 'python';
  if (ext === '.go') return 'go';
  if (ext === '.java') return 'java';
  if (ext === '.rs') return 'rust';
  if (ext === '.rb') return 'ruby';
  if (ext === '.php') return 'php';
  return 'other';
}

function parseEstree(content, filePath, acorn) {
  const ext = path.extname(filePath).toLowerCase();
  const baseOpts = {
    ecmaVersion: 'latest',
    locations: true,
    ranges: true,
    allowHashBang: true,
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    allowImportExportEverywhere: true,
  };
  if (ext === '.mjs') {
    return acorn.parse(content, { ...baseOpts, sourceType: 'module' });
  }
  if (ext === '.cjs') {
    return acorn.parse(content, { ...baseOpts, sourceType: 'script' });
  }
  try {
    return acorn.parse(content, { ...baseOpts, sourceType: 'module' });
  } catch {
    return acorn.parse(content, { ...baseOpts, sourceType: 'script' });
  }
}

function tsScriptKind(ts, ext) {
  switch (ext) {
    case '.tsx': return ts.ScriptKind.TSX;
    case '.jsx': return ts.ScriptKind.JSX;
    case '.ts':
    case '.mts':
    case '.cts':
      return ts.ScriptKind.TS;
    default:
      return ts.ScriptKind.JS;
  }
}

function parseTypeScriptAst(content, filePath, ts) {
  const ext = path.extname(filePath).toLowerCase();
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, tsScriptKind(ts, ext));
  // Check for fatal parse diagnostics (TypeScript produces a partial AST even on syntax errors)
  const diagnostics = sf.parseDiagnostics || [];
  if (diagnostics.length > 0) {
    const first = diagnostics[0];
    const msg = typeof first.messageText === 'string'
      ? first.messageText
      : (first.messageText && first.messageText.messageText) || 'syntax error';
    return { ok: false, error: msg, ast: null };
  }
  return { ok: true, ast: sf };
}

// ---------------------------------------------------------------------------
// ESTree structural fact extractor (JS/MJS/CJS)
// ---------------------------------------------------------------------------

function estreeName(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'ThisExpression') return 'this';
  if (node.type === 'Super') return 'super';
  if (node.type === 'Literal') return String(node.value);
  if (node.type === 'MemberExpression') {
    const obj = estreeName(node.object);
    const prop = node.computed ? null : estreeName(node.property);
    if (obj && prop) return `${obj}.${prop}`;
    return obj || prop;
  }
  return null;
}

function estreeParamNames(params) {
  const out = [];
  for (const p of params || []) {
    if (!p) continue;
    if (p.type === 'Identifier') out.push(p.name);
    else if (p.type === 'AssignmentPattern' && p.left && p.left.type === 'Identifier') out.push(p.left.name);
    else if (p.type === 'RestElement' && p.argument && p.argument.type === 'Identifier') out.push(`...${p.argument.name}`);
    else if (p.type === 'ObjectPattern') {
      for (const prop of p.properties || []) {
        if (prop.type === 'Property' && prop.value && prop.value.type === 'Identifier') out.push(prop.value.name);
        else if (prop.type === 'RestElement' && prop.argument && prop.argument.type === 'Identifier') out.push(`...${prop.argument.name}`);
      }
    } else if (p.type === 'ArrayPattern') {
      for (const el of p.elements || []) {
        if (el && el.type === 'Identifier') out.push(el.name);
      }
    }
  }
  return out;
}

function extractEstreeFacts(ast) {
  const imports = [];
  const exports = [];
  const functions = [];
  const calls = [];
  const assignments = [];

  function walk(node, parent) {
    if (!node || typeof node.type !== 'string') return;
    const line = node.loc ? node.loc.start.line : 0;

    switch (node.type) {
      case 'ImportDeclaration': {
        const source = node.source && typeof node.source.value === 'string' ? node.source.value : null;
        if (source) {
          const specifiers = (node.specifiers || []).map((s) => {
            if (s.type === 'ImportDefaultSpecifier') return { imported: 'default', local: s.local.name, isDefault: true, isNamespace: false };
            if (s.type === 'ImportNamespaceSpecifier') return { imported: '*', local: s.local.name, isDefault: false, isNamespace: true };
            return { imported: s.imported ? s.imported.name : s.local.name, local: s.local.name, isDefault: false, isNamespace: false };
          });
          imports.push({ source, kind: 'esm', specifiers, line, typeOnly: false });
        }
        break;
      }

      case 'ImportExpression': {
        if (node.source && node.source.type === 'Literal' && typeof node.source.value === 'string') {
          imports.push({ source: node.source.value, kind: 'dynamic', specifiers: [], line, typeOnly: false });
        }
        break;
      }

      case 'ExportNamedDeclaration': {
        const source = node.source && typeof node.source.value === 'string' ? node.source.value : null;
        if (source) {
          imports.push({ source, kind: 'esm', specifiers: [], line, typeOnly: false });
        }
        if (node.declaration) {
          if (node.declaration.type === 'FunctionDeclaration' && node.declaration.id) {
            exports.push({ name: node.declaration.id.name, local: node.declaration.id.name, source, isDefault: false, line });
          } else if (node.declaration.type === 'ClassDeclaration' && node.declaration.id) {
            exports.push({ name: node.declaration.id.name, local: node.declaration.id.name, source, isDefault: false, line });
          } else if (node.declaration.type === 'VariableDeclaration') {
            for (const d of node.declaration.declarations || []) {
              if (d.id && d.id.type === 'Identifier') {
                exports.push({ name: d.id.name, local: d.id.name, source, isDefault: false, line });
              }
            }
          }
        }
        for (const s of node.specifiers || []) {
          exports.push({
            name: s.exported ? s.exported.name : null,
            local: s.local ? s.local.name : null,
            source,
            isDefault: Boolean(s.exported && s.exported.name === 'default'),
            line,
          });
        }
        break;
      }

      case 'ExportDefaultDeclaration': {
        const decl = node.declaration;
        const local = decl && decl.id ? decl.id.name : (decl && decl.type === 'Identifier' ? decl.name : null);
        exports.push({ name: 'default', local, source: null, isDefault: true, line });
        break;
      }

      case 'ExportAllDeclaration': {
        const source = node.source && typeof node.source.value === 'string' ? node.source.value : null;
        if (source) {
          imports.push({ source, kind: 'esm', specifiers: [], line, typeOnly: false });
          exports.push({ name: node.exported ? node.exported.name : '*', local: '*', source, isDefault: false, line });
        }
        break;
      }

      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        let name = node.id ? node.id.name : null;
        if (!name && parent) {
          if (parent.type === 'VariableDeclarator' && parent.id && parent.id.type === 'Identifier') name = parent.id.name;
          else if (parent.type === 'MethodDefinition' && parent.key && parent.key.type === 'Identifier') name = parent.key.name;
          else if (parent.type === 'Property' && parent.key && parent.key.type === 'Identifier') name = parent.key.name;
          else if (parent.type === 'AssignmentExpression') name = estreeName(parent.left);
        }
        const exported = Boolean(
          parent && (parent.type === 'ExportNamedDeclaration' || parent.type === 'ExportDefaultDeclaration')
        );
        functions.push({
          name,
          params: estreeParamNames(node.params),
          async: Boolean(node.async),
          exported,
          startLine: line,
          endLine: node.loc ? node.loc.end.line : line,
          node,
        });
        break;
      }

      case 'CallExpression': {
        const callee = estreeName(node.callee);
        let object = null;
        let property = null;
        if (node.callee && node.callee.type === 'MemberExpression') {
          object = estreeName(node.callee.object);
          property = node.callee.computed ? null : estreeName(node.callee.property);
        }
        calls.push({ callee, object, property, argCount: (node.arguments || []).length, line, node });

        // Track CommonJS require('...')
        if (
          node.callee && node.callee.type === 'Identifier' && node.callee.name === 'require'
          && node.arguments && node.arguments.length >= 1
          && node.arguments[0].type === 'Literal' && typeof node.arguments[0].value === 'string'
        ) {
          const specifiers = [];
          if (parent && parent.type === 'VariableDeclarator' && parent.id) {
            if (parent.id.type === 'Identifier') {
              specifiers.push({ imported: 'default', local: parent.id.name, isDefault: true, isNamespace: false });
            } else if (parent.id.type === 'ObjectPattern') {
              for (const prop of parent.id.properties || []) {
                if (prop.type === 'Property' && prop.key && prop.key.type === 'Identifier') {
                  const local = prop.value && prop.value.type === 'Identifier' ? prop.value.name : prop.key.name;
                  specifiers.push({ imported: prop.key.name, local, isDefault: false, isNamespace: false });
                }
              }
            }
          }
          imports.push({ source: node.arguments[0].value, kind: 'cjs', specifiers, line, typeOnly: false });
        }
        break;
      }

      case 'AssignmentExpression': {
        const target = estreeName(node.left);
        assignments.push({ target, operator: node.operator, line, node });
        // Track module.exports = ... and exports.foo = ...
        if (target === 'module.exports') {
          if (node.right && node.right.type === 'ObjectExpression') {
            for (const prop of node.right.properties || []) {
              if (prop.type === 'Property' && prop.key && prop.key.type === 'Identifier') {
                const local = prop.value && prop.value.type === 'Identifier' ? prop.value.name : prop.key.name;
                exports.push({ name: prop.key.name, local, source: null, isDefault: false, line });
              }
            }
          } else {
            exports.push({ name: 'default', local: estreeName(node.right), source: null, isDefault: true, line });
          }
        } else if (target && (target.startsWith('exports.') || target.startsWith('module.exports.'))) {
          const name = target.replace(/^(?:module\.)?exports\./, '');
          exports.push({ name, local: estreeName(node.right) || name, source: null, isDefault: false, line });
        }
        break;
      }

      case 'VariableDeclarator': {
        if (node.init && node.id && node.id.type === 'Identifier') {
          assignments.push({ target: node.id.name, operator: '=', line, node });
        }
        break;
      }

      default:
        break;
    }

    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
      const val = node[key];
      if (!val) continue;
      if (Array.isArray(val)) {
        for (const child of val) {
          if (child && typeof child.type === 'string') walk(child, node);
        }
      } else if (typeof val === 'object' && typeof val.type === 'string') {
        walk(val, node);
      }
    }
  }

  walk(ast, null);
  return { imports, exports, functions, calls, assignments };
}

// ---------------------------------------------------------------------------
// TypeScript Compiler API structural fact extractor (TS/TSX/JSX)
// ---------------------------------------------------------------------------

function tsLineOf(sf, node) {
  if (!node) return 0;
  const pos = typeof node.getStart === 'function' ? node.getStart(sf) : node.pos;
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function tsEndLineOf(sf, node) {
  if (!node) return 0;
  return sf.getLineAndCharacterOfPosition(node.end).line + 1;
}

function tsExprName(ts, expr) {
  if (!expr) return null;
  if (ts.isIdentifier(expr)) return expr.text;
  if (expr.kind === ts.SyntaxKind.ThisKeyword) return 'this';
  if (expr.kind === ts.SyntaxKind.SuperKeyword) return 'super';
  if (ts.isPropertyAccessExpression(expr)) {
    const obj = tsExprName(ts, expr.expression);
    const prop = expr.name ? expr.name.text : null;
    if (obj && prop) return `${obj}.${prop}`;
    return obj || prop;
  }
  return null;
}

function tsHasModifier(ts, node, kind) {
  const mods = ts.canHaveModifiers && ts.canHaveModifiers(node)
    ? ts.getModifiers(node)
    : node.modifiers;
  return Boolean(mods && mods.some((m) => m.kind === kind));
}

function tsParamNames(ts, params) {
  const out = [];
  for (const p of params || []) {
    if (!p || !p.name) continue;
    if (ts.isIdentifier(p.name)) {
      out.push(p.dotDotDotToken ? `...${p.name.text}` : p.name.text);
    } else if (ts.isObjectBindingPattern(p.name)) {
      for (const el of p.name.elements || []) {
        if (el.name && ts.isIdentifier(el.name)) out.push(el.name.text);
      }
    } else if (ts.isArrayBindingPattern(p.name)) {
      for (const el of p.name.elements || []) {
        if (ts.isBindingElement(el) && el.name && ts.isIdentifier(el.name)) out.push(el.name.text);
      }
    }
  }
  return out;
}

function extractTypeScriptFacts(sf, ts) {
  const imports = [];
  const exports = [];
  const functions = [];
  const calls = [];
  const assignments = [];

  function visit(node) {
    const line = tsLineOf(sf, node);

    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const source = node.moduleSpecifier.text;
      const clause = node.importClause;
      const typeOnly = Boolean(clause && clause.isTypeOnly);
      const specifiers = [];
      if (clause) {
        if (clause.name) {
          specifiers.push({ imported: 'default', local: clause.name.text, isDefault: true, isNamespace: false });
        }
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            specifiers.push({ imported: '*', local: clause.namedBindings.name.text, isDefault: false, isNamespace: true });
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              specifiers.push({
                imported: el.propertyName ? el.propertyName.text : el.name.text,
                local: el.name.text,
                isDefault: false,
                isNamespace: false,
              });
            }
          }
        }
      }
      imports.push({ source, kind: 'esm', specifiers, line, typeOnly });
    } else if (ts.isExportDeclaration(node)) {
      const source = node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : null;
      const typeOnly = Boolean(node.isTypeOnly);
      if (source) imports.push({ source, kind: 'esm', specifiers: [], line, typeOnly });
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          exports.push({
            name: el.name.text,
            local: el.propertyName ? el.propertyName.text : el.name.text,
            source,
            isDefault: el.name.text === 'default',
            line,
          });
        }
      } else if (source) {
        exports.push({ name: '*', local: '*', source, isDefault: false, line });
      }
    } else if (ts.isExportAssignment(node)) {
      exports.push({ name: 'default', local: tsExprName(ts, node.expression), source: null, isDefault: true, line });
    } else if (
      ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)
      || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)
    ) {
      let name = node.name && ts.isIdentifier(node.name) ? node.name.text : null;
      if (!name && node.parent) {
        if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) name = node.parent.name.text;
        else if (ts.isPropertyAssignment(node.parent) && ts.isIdentifier(node.parent.name)) name = node.parent.name.text;
      }
      const exported = tsHasModifier(ts, node, ts.SyntaxKind.ExportKeyword);
      const isDefault = tsHasModifier(ts, node, ts.SyntaxKind.DefaultKeyword);
      if (exported && name) {
        exports.push({ name: isDefault ? 'default' : name, local: name, source: null, isDefault, line });
      }
      functions.push({
        name,
        params: tsParamNames(ts, node.parameters),
        async: tsHasModifier(ts, node, ts.SyntaxKind.AsyncKeyword),
        exported,
        startLine: line,
        endLine: tsEndLineOf(sf, node),
        node,
      });
    } else if (ts.isCallExpression(node)) {
      // Dynamic import('...')
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0])) {
        imports.push({ source: node.arguments[0].text, kind: 'dynamic', specifiers: [], line, typeOnly: false });
      } else {
        const callee = tsExprName(ts, node.expression);
        let object = null;
        let property = null;
        if (ts.isPropertyAccessExpression(node.expression)) {
          object = tsExprName(ts, node.expression.expression);
          property = node.expression.name.text;
        }
        calls.push({ callee, object, property, argCount: node.arguments.length, line, node });

        if (callee === 'require' && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0])) {
          const specifiers = [];
          if (node.parent && ts.isVariableDeclaration(node.parent)) {
            if (ts.isIdentifier(node.parent.name)) {
              specifiers.push({ imported: 'default', local: node.parent.name.text, isDefault: true, isNamespace: false });
            } else if (ts.isObjectBindingPattern(node.parent.name)) {
              for (const el of node.parent.name.elements) {
                if (ts.isIdentifier(el.name)) {
                  const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
                  specifiers.push({ imported, local: el.name.text, isDefault: false, isNamespace: false });
                }
              }
            }
          }
          imports.push({ source: node.arguments[0].text, kind: 'cjs', specifiers, line, typeOnly: false });
        }
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
      assignments.push({ target: node.name.text, operator: '=', line, node });
      const stmt = node.parent && node.parent.parent;
      if (stmt && ts.isVariableStatement(stmt) && tsHasModifier(ts, stmt, ts.SyntaxKind.ExportKeyword)) {
        exports.push({ name: node.name.text, local: node.name.text, source: null, isDefault: false, line });
      }
    } else if (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      const target = tsExprName(ts, node.left);
      assignments.push({ target, operator: ts.tokenToString(node.operatorToken.kind) || '=', line, node });
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return { imports, exports, functions, calls, assignments };
}

// ---------------------------------------------------------------------------
// ParseIndex — content-hash-cached single-pass AST store
// ---------------------------------------------------------------------------

class ParseIndex {
  constructor(projectRoot, options = {}) {
    this.projectRoot = projectRoot || process.cwd();
    this._sourceCache = options.sourceCache || null;
    this._cache = new BoundedLru({
      maxEntries: options.maxEntries || DEFAULT_MAX_ENTRIES,
      maxWeight: options.maxWeight || DEFAULT_MAX_WEIGHT,
      weigh: (entry) => (entry && typeof entry.size === 'number' ? entry.size : 256),
    });
    this._stats = { hits: 0, misses: 0, parseErrors: 0, unsupported: 0 };
  }

  _resolve(filePath) {
    return path.isAbsolute(filePath) ? filePath : path.join(this.projectRoot, filePath);
  }

  _readContent(absPath) {
    if (this._sourceCache && typeof this._sourceCache.read === 'function') {
      return this._sourceCache.read(absPath);
    }
    try {
      const st = fs.statSync(absPath);
      if (!st.isFile() || st.size > MAX_PARSE_BYTES) return null;
      return fs.readFileSync(absPath, 'utf8');
    } catch {
      return null;
    }
  }

  /**
   * Parse (or retrieve from content-hash cache) a single source file.
   * Callers may pass `content` directly to avoid any disk I/O (e.g. virtual
   * buffers, hosted scans, unit tests).
   *
   * @param {string} filePath
   * @param {string} [content]
   * @returns {{ok:boolean, filePath:string, language:string, dialect?:string, hash:string|null, ast:object|null, facts?:object, reason?:string, error?:string}}
   */
  parse(filePath, content) {
    const absPath = this._resolve(filePath);
    const ext = path.extname(absPath).toLowerCase();
    const language = detectLanguage(absPath);

    const text = typeof content === 'string' ? content : this._readContent(absPath);
    if (typeof text !== 'string') {
      return { ok: false, filePath: absPath, language, hash: null, ast: null, reason: 'unreadable' };
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_PARSE_BYTES) {
      return { ok: false, filePath: absPath, language, hash: null, ast: null, reason: 'file_too_large' };
    }

    const hash = sha256(text);
    const cacheKey = `${absPath}\0${hash}`;
    const cached = this._cache.get(cacheKey);
    if (cached) {
      this._stats.hits += 1;
      return cached;
    }

    this._stats.misses += 1;
    let entry;

    if (JS_EXTS.has(ext)) {
      const acorn = loadAcorn();
      if (!acorn) {
        this._stats.unsupported += 1;
        entry = {
          ok: false,
          filePath: absPath,
          language,
          hash,
          ast: null,
          size: 256,
          reason: 'parser_unavailable',
        };
      } else {
        try {
          const ast = parseEstree(text, absPath, acorn);
          entry = {
            ok: true,
            filePath: absPath,
            language,
            dialect: 'estree',
            hash,
            ast,
            size: text.length * 4,
            _facts: null,
            get facts() {
              if (!this._facts) this._facts = extractEstreeFacts(this.ast);
              return this._facts;
            },
          };
        } catch (err) {
          this._stats.parseErrors += 1;
          entry = {
            ok: false,
            filePath: absPath,
            language,
            hash,
            ast: null,
            size: 256,
            reason: 'parse_error',
            error: err && err.message ? err.message : String(err),
          };
        }
      }
    } else if (TS_OR_JSX_EXTS.has(ext)) {
      const ts = loadTypeScript();
      if (!ts) {
        this._stats.unsupported += 1;
        entry = {
          ok: false,
          filePath: absPath,
          language,
          hash,
          ast: null,
          size: 256,
          reason: 'parser_unavailable',
        };
      } else {
        const res = parseTypeScriptAst(text, absPath, ts);
        if (res.ok) {
          entry = {
            ok: true,
            filePath: absPath,
            language,
            dialect: 'typescript',
            hash,
            ast: res.ast,
            size: text.length * 4,
            _facts: null,
            get facts() {
              if (!this._facts) this._facts = extractTypeScriptFacts(this.ast, ts);
              return this._facts;
            },
          };
        } else {
          this._stats.parseErrors += 1;
          entry = {
            ok: false,
            filePath: absPath,
            language,
            hash,
            ast: null,
            size: 256,
            reason: 'parse_error',
            error: res.error,
          };
        }
      }
    } else {
      this._stats.unsupported += 1;
      entry = {
        ok: false,
        filePath: absPath,
        language,
        hash,
        ast: null,
        size: 128,
        reason: 'unsupported_language',
      };
    }

    this._cache.set(cacheKey, entry);
    return entry;
  }

  /**
   * Convenience helper: return extracted structural facts (`imports`, `exports`,
   * `functions`, `calls`, `assignments`) or `null` when the file could not be parsed.
   */
  facts(filePath, content) {
    const parsed = this.parse(filePath, content);
    return parsed.ok ? parsed.facts : null;
  }

  stats() {
    return {
      ...this._stats,
      entries: this._cache.size,
    };
  }
}

module.exports = {
  ParseIndex,
  detectLanguage,
  JS_EXTS,
  TS_OR_JSX_EXTS,
  MAX_PARSE_BYTES,
};
