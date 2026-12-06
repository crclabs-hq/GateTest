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
  selectIncrementalTaintFiles,
};
