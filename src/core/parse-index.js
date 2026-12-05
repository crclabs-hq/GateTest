'use strict';

/**
 * Single-pass, content-hash-cached AST & structural fact index.
 *
 * Eliminates redundant disk reads and regex re-walks across engine modules by
 * parsing each source file at most once per content SHA-256 hash inside a
 * memory-bounded LRU cache (`BoundedLru`).
 *
 * Supported parsers (lazy-loaded so zero-dependency CLI runs never crash):
 *   - JavaScript (.js, .mjs, .cjs): parsed with `acorn` (ESTree AST)
 *   - TypeScript & JSX (.ts, .tsx, .mts, .cts, .jsx): parsed with `typescript`
 *     compiler API when available (or injected via `options.ts`), falling back
 *     honestly to `{ ok: false, reason: 'parser_unavailable' }`.
 *   - Non-JS/TS files: explicitly return `{ ok: false, reason: 'unsupported_language' }`.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { BoundedLru } = require('./bounded-lru');
const { extractEstreeFacts, extractTypeScriptFacts } = require('./parse-index-facts');

const JS_EXTS = new Set(['.js', '.mjs', '.cjs']);
const TS_OR_JSX_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.jsx']);
const MAX_PARSE_BYTES = 1024 * 1024; // 1 MB guard against minified bundles
const DEFAULT_MAX_ENTRIES = 2000;
const DEFAULT_MAX_WEIGHT = 64 * 1024 * 1024; // bytes of AST heap the cache may hold (weights are estimated heap bytes, below)
// Heap bytes one source character costs once parsed. Measured 2026-11-30 (acorn, 150 files of src/core, 2.06 M chars,
// heap after GC): 44.9 B/char. The weight was text.length * 4, so a "64 MB" cache held about 720 MB of AST and the
// hosted engine child (512 MB heap) died in `secrets` and `ssrf` on this repo (154 V8 aborts in 24 h). The TypeScript
// tree keeps parent pointers and is larger; its figure is a conservative estimate (typescript is not installed here).
const AST_BYTES_PER_CHAR = 48;
const TS_AST_BYTES_PER_CHAR = 100;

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
    _tsCached = null;
    return null;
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
  if (ext === '.mjs') return acorn.parse(content, { ...baseOpts, sourceType: 'module' });
  if (ext === '.cjs') return acorn.parse(content, { ...baseOpts, sourceType: 'script' });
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

class ParseIndex {
  constructor(projectRoot, options = {}) {
    this.projectRoot = projectRoot || process.cwd();
    this._sourceCache = options.sourceCache || null;
    this._ts = options.ts || null;
    this._acorn = options.acorn || null;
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
      const acorn = this._acorn || loadAcorn();
      if (!acorn) {
        this._stats.unsupported += 1;
        entry = { ok: false, filePath: absPath, language, hash, ast: null, size: 256, reason: 'parser_unavailable' };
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
            size: text.length * AST_BYTES_PER_CHAR,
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
      const ts = this._ts || loadTypeScript();
      if (!ts) {
        this._stats.unsupported += 1;
        entry = { ok: false, filePath: absPath, language, hash, ast: null, size: 256, reason: 'parser_unavailable' };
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
            size: text.length * TS_AST_BYTES_PER_CHAR,
            _facts: null,
            get facts() {
              if (!this._facts) this._facts = extractTypeScriptFacts(this.ast, ts);
              return this._facts;
            },
          };
        } else {
          this._stats.parseErrors += 1;
          entry = { ok: false, filePath: absPath, language, hash, ast: null, size: 256, reason: 'parse_error', error: res.error };
        }
      }
    } else {
      this._stats.unsupported += 1;
      entry = { ok: false, filePath: absPath, language, hash, ast: null, size: 128, reason: 'unsupported_language' };
    }

    this._cache.set(cacheKey, entry);
    return entry;
  }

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
