'use strict';

/**
 * Shared file walk for the request-sink rules of the security module
 * (reflected XSS, hard-coded JWT secret): one finding per file, test and
 * scanner paths skipped. Moved out of src/modules/security.js unchanged;
 * `mod` is the security module instance (its file collection and readers).
 */

const { JS_SOURCE_EXTS } = require('./source-extensions');
const { isOwnGateTestRepo } = require('./repo-root');
const { repoRelative } = require('./repo-path');
const { safeReadTextFile, recordFileNotChecked } = require('./module-file-guard');

function requestSinkRule(mod, projectRoot, result, finder, spec) {
  const SCANNER_PATH_RE = isOwnGateTestRepo(projectRoot)
    ? /(?:^|\/)(?:src\/modules|src\/core|tests)\//
    : /(?:^|\/)tests\//;
  for (const file of mod._within(mod._collectFiles(projectRoot, JS_SOURCE_EXTS))) {
    const relPath = repoRelative(projectRoot, file);
    if (SCANNER_PATH_RE.test(relPath.replace(/\\/g, '/')) || mod._isTestPath(relPath)) continue;
    let content;
    if (typeof mod._readSafe === 'function') {
      content = mod._readSafe(file, relPath, result);
      if (content === null) continue;
    } else {
      const read = safeReadTextFile(file);
      if (!read.ok) { recordFileNotChecked(result, 'security', relPath, read); continue; }
      content = read.content;
    }
    try {
      // Cheap text test first: masking is the expensive part, and most files
      // never mention the sink at all.
      if (!spec.prefilter.test(content)) continue;
      const lines = content.split(/\r?\n/);
      const hit = finder(lines, mod._maskedLines(content))[0];
      if (!hit) continue;
      result.addCheck(`security:${spec.id}:${relPath}:${hit.line}`, false, {
        file: relPath,
        impact: 'high',
        line: hit.line,
        severity: 'error',
        message: spec.message(`${relPath}:${hit.line}`, hit),
        suggestion: spec.suggestion,
      });
    } catch (err) {
      if (typeof mod._recordNotChecked === 'function') mod._recordNotChecked(result, relPath, err);
      else recordFileNotChecked(result, 'security', relPath, err);
    }
  }
}

module.exports = { requestSinkRule };
