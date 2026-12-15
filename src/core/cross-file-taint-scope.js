'use strict';

/**
 * Incremental 1-hop neighborhood scoping for CrossFileTaintModule.
 *
 * CrossFileTaintModule models same-file taint (Phase 2a) plus direct 1-hop
 * cross-file propagation across relative import/require boundaries (Phase 2b
 * tainted exports and Phase 2c call-site taint). When `--file` or `--diff`
 * sets `_incrementalContext.changedFilesAbs`, runner._scopeResultToChangedFiles
 * keeps only findings whose file or source is in the changed set. Analysing
 * only the changed files and their direct 1-hop relative import/importer
 * neighbors produces the exact same scoped findings without parsing thousands
 * of unrelated files.
 */

const fs = require('fs');
const path = require('path');

const RESOLVE_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];

// Linear, bounded superset of CrossFileTaintModule's relative import/require
// extractors so incremental discovery never misses an edge that _analyseFile
// would resolve.
const RELATIVE_IMPORT_SPEC_RE = /(?:from\s+|import\s+|require\s*\(\s*)(?:'(\.[^'\r\n]{0,256})'|"(\.[^"\r\n]{0,256})")/g;

// Top-level import/export/require matchers shared with CrossFileTaintModule.
const IMPORT_FROM_RE = /^\s*import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/;
const IMPORT_TYPE_ONLY_RE = /^\s*import\s+type\b/;
const EXPORT_FROM_RE = /^\s*export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/;
const REQUIRE_INDENT_RE = /^(?:const|let|var)\s+.*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/;
const NAMED_IMPORT_BINDINGS_RE = /import\s+(?:type\s+)?\{([^}]+)\}/;
const DEFAULT_IMPORT_RE = /import\s+(?:type\s+)?(\w+)\s+from\s+/;
const NAMESPACE_IMPORT_RE = /import\s+\*\s+as\s+(\w+)\s+from\s+/;
const REQUIRE_DESTRUCT_RE = /(?:const|let|var)\s+\{([^}]+)\}\s*=\s*require\s*\(/;
const REQUIRE_DEFAULT_RE = /(?:const|let|var)\s+(\w+)\s*=\s*require\s*\(/;

function recordBindingTarget(resolved, data) {
  data.importedFrom.add(resolved);
  let bindings = data.importedBindings.get(resolved);
  if (!bindings) {
    bindings = new Set();
    data.importedBindings.set(resolved, bindings);
  }
  return bindings;
}

/**
 * Parse one source line for top-level ESM import/re-export or CJS require.
 * Populates `data.importedFrom` and `data.importedBindings` for relative specs.
 * @returns {boolean} true when the line was an import/require statement.
 */
function extractLineImport(raw, dir, allFilesSet, data) {
  if (IMPORT_TYPE_ONLY_RE.test(raw)) return false;
  const importMatch = IMPORT_FROM_RE.exec(raw) || EXPORT_FROM_RE.exec(raw);
  if (importMatch) {
    const spec = importMatch[1];
    if (spec.startsWith('.')) {
      const resolved = resolveRelativeFile(spec, dir, allFilesSet);
      if (resolved) {
        const bindings = recordBindingTarget(resolved, data);
        const named = NAMED_IMPORT_BINDINGS_RE.exec(raw);
        if (named) {
          for (const part of named[1].split(',')) {
            const t = part.trim();
            if (!t) continue;
            bindings.add(t.includes(' as ') ? t.split(' as ')[1].trim() : t);
          }
        }
        const def = DEFAULT_IMPORT_RE.exec(raw);
        if (def && !NAMESPACE_IMPORT_RE.exec(raw)) bindings.add(def[1]);
        const ns = NAMESPACE_IMPORT_RE.exec(raw);
        if (ns) bindings.add(ns[1]);
      }
    }
    return true;
  }

  const reqMatch = REQUIRE_INDENT_RE.exec(raw);
  if (!reqMatch) return false;
  const spec = reqMatch[1];
  if (spec.startsWith('.')) {
    const resolved = resolveRelativeFile(spec, dir, allFilesSet);
    if (resolved) {
      const bindings = recordBindingTarget(resolved, data);
      const dest = REQUIRE_DESTRUCT_RE.exec(raw);
      if (dest) {
        for (const part of dest[1].split(',')) {
          const t = part.trim();
          if (!t) continue;
          bindings.add(t.includes(':') ? t.split(':')[1].trim() : t);
        }
      } else {
        const def = REQUIRE_DEFAULT_RE.exec(raw);
        if (def) bindings.add(def[1]);
      }
    }
  }
  return true;
}

/** Fast-path relative import collection for files with no local request sources. */
function collectRelativeImports(text, lines, dir, allFilesSet, data) {
  if (!text.includes('import') && !text.includes('export') && !text.includes('require')) return;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (!raw.includes('.')) continue;
    if (!raw.includes('import') && !raw.includes('export') && !raw.includes('require')) continue;
    extractLineImport(raw, dir, allFilesSet, data);
  }
}

/**
 * Read a UTF-8 source file, returning null when it cannot be read.
 * @param {string} absPath
 * @returns {string|null}
 */
function readFileTextSafe(absPath) {
  try {
    return fs.readFileSync(absPath, 'utf8');
  } catch (err) {
    return err ? null : null;
  }
}

/**
 * Resolve a relative JS/TS module specifier against the scanned file set.
 * @param {string} spec
 * @param {string} fromDir
 * @param {Set<string>} fileSet
 * @returns {string|null}
 */
function resolveRelativeFile(spec, fromDir, fileSet) {
  const base = path.resolve(fromDir, spec);
  if (fileSet.has(base)) return base;

  for (const ext of RESOLVE_EXTS) {
    const candidate = base + ext;
    if (fileSet.has(candidate)) return candidate;
  }

  for (const ext of RESOLVE_EXTS) {
    const candidate = path.join(base, `index${ext}`);
    if (fileSet.has(candidate)) return candidate;
  }

  return null;
}

/**
 * Select the deterministic subset of `files` needed for exact cross-file taint
 * analysis around `changedFilesAbs`: every changed JS/TS file plus its direct
 * 1-hop relative importees and importers.
 *
 * @param {string[]} files
 * @param {Set<string>} fileSet
 * @param {Set<string>} changedFilesAbs
 * @returns {{ changedInRun: Set<string>, filesToAnalyse: string[] }}
 */
function selectIncrementalTaintFiles(files, fileSet, changedFilesAbs) {
  const changedInRun = new Set();
  for (const abs of changedFilesAbs) {
    if (fileSet.has(abs)) changedInRun.add(abs);
  }
  if (changedInRun.size === 0) {
    return { changedInRun, filesToAnalyse: [] };
  }

  const needed = new Set(changedInRun);
  for (const abs of files) {
    const text = readFileTextSafe(abs);
    if (!text) continue;
    if (!text.includes('import') && !text.includes('export') && !text.includes('require')) continue;

    const dir = path.dirname(abs);
    const isChanged = changedInRun.has(abs);
    RELATIVE_IMPORT_SPEC_RE.lastIndex = 0;
    let match;
    while ((match = RELATIVE_IMPORT_SPEC_RE.exec(text)) !== null) {
      const spec = match[1] || match[2];
      const resolved = resolveRelativeFile(spec, dir, fileSet);
      if (!resolved) continue;
      if (isChanged) {
        needed.add(resolved);
      } else if (changedInRun.has(resolved)) {
        needed.add(abs);
        break;
      }
    }
  }

  return {
    changedInRun,
    filesToAnalyse: files.filter((abs) => needed.has(abs)),
  };
}

module.exports = {
  RESOLVE_EXTS,
  readFileTextSafe,
  resolveRelativeFile,
  extractLineImport,
  collectRelativeImports,
  selectIncrementalTaintFiles,
};
