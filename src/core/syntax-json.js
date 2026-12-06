'use strict';

const fs = require('fs');
const { stripJsonc, isJsoncPath } = require('./jsonc');
const { repoRelative } = require('./repo-path');
const { isTestPath } = require('./test-paths');

/**
 * Parse and classify a single `.json` file for JSON / JSONC syntax and
 * literal-null truncation (GT-F.263 / KI 200: `JSON.parse('null')` succeeds
 * silently on a truncated/mis-serialized document).
 *
 * Pure classification helper — callers emit the `json:*` checks on the result
 * sink so `src/modules/syntax.js` stays the single home of `json:` rule ids.
 *
 * @param {string} file - absolute path to the `.json` file
 * @param {string} projectRoot - repository root
 * @returns {{ kind: 'ok'|'jsonc'|'null-document'|'error', relPath: string, message?: string }}
 */
function classifyJsonFile(file, projectRoot) {
  const relPath = repoRelative(projectRoot, file);
  let content;
  try {
    // A UTF-8 BOM is not JSON to JSON.parse but every editor that writes
    // one (Visual Studio's launchSettings.json) reads it back fine.
    content = fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(content);
    if (parsed === null && !isTestPath(relPath)) {
      return {
        kind: 'null-document',
        relPath,
        message: `${relPath} parses as literal JSON null — likely a truncated or mis-serialized file`,
      };
    }
    return { kind: 'ok', relPath };
  } catch (err) {
    // tsconfig / jsconfig / devcontainer / .vscode files are JSONC by
    // specification — comments and trailing commas are legal there, and the
    // tools that own those formats read them without complaint.
    const jsoncByName = isJsoncPath(relPath);
    if (jsoncByName || /"compilerOptions"\s*:|schemastore\.org\/(?:tsconfig|jsconfig)/i.test(content || '')) {
      try {
        const parsed = JSON.parse(stripJsonc(content));
        if (!jsoncByName && !(parsed && typeof parsed === 'object' && ('compilerOptions' in parsed || /(?:tsconfig|jsconfig)/i.test(String(parsed.$schema || ''))))) {
          throw new SyntaxError(err.message);
        }
        return {
          kind: 'jsonc',
          relPath,
          message: 'Valid JSONC (comments / trailing commas permitted in this file type)',
        };
      } catch (retryErr) {
        if (retryErr instanceof ReferenceError || retryErr instanceof TypeError) throw retryErr;
      }
    }
    return { kind: 'error', relPath, message: err.message };
  }
}

module.exports = { classifyJsonFile };
