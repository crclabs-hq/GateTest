'use strict';
/**
 * Does a .gitignore's text ignore this path? One definition for the hygiene
 * advisories in security.js and secrets.js, built on the engine's one pattern
 * compiler (`compilePattern`, src/core/gitignore.js), so syntax is not
 * re-implemented.
 *
 * It replaces `content.includes('.env')`, which `!.env.example`, `.envrc`,
 * `.environment` and a `# .env` comment all satisfied. Real gitignore rules:
 * blank and `#` lines are skipped, a later line overrides an earlier one, a
 * `!` line un-ignores, and a trailing-slash pattern only matches directories.
 */

const { compilePattern } = require('./gitignore');

/**
 * @param {string} content  the .gitignore text
 * @param {string} relPath  repo-relative, slash-separated path to test (`.env`, `key.pem`)
 * @param {boolean} [isDir] whether the path is a directory (`node_modules`)
 * @returns {boolean} true when the path ends up ignored
 */
function gitignoreCovers(content, relPath, isDir = false) {
  let ignored = false;
  for (const line of String(content || '').split(/\r?\n/)) {
    const compiled = compilePattern(line, '');
    if (!compiled) continue;
    if (compiled.dirOnly && !isDir) continue;
    if (compiled.regex.test(relPath)) ignored = !compiled.negate;
  }
  return ignored;
}

module.exports = { gitignoreCovers };
