'use strict';

/**
 * Architectural Ratchet: No New Regex-Based Security Modules for Parsed Languages.
 *
 * Enforces the enterprise engineering bar: new security detection modules in
 * `src/modules/` must use AST or formal program analysis (`parse-index`,
 * `cfg-taint`, `regex-ast`, `acorn`, `typescript`, `tree-sitter`) rather than
 * adding more regex-over-raw-text scanners.
 *
 * Existing legacy regex security modules are grandfathered in the shrink-only
 * `LEGACY_REGEX_SECURITY_MODULES` set. Any NEW regex-based security module
 * fails CI immediately; migrating a legacy module to AST parsing records it as
 * migrated progress and lets the legacy set shrink permanently.
 */

const fs = require('fs');
const path = require('path');

const SECURITY_MODULE_NAME_RE = /(?:security|secret|taint|ssrf|xss|sql|auth|csrf|cors|cookie|jwt|crypto|injection|traversal|prompt|prototype|deserial|redirect|redos|iac|terraform|docker|k8s|helm|workflow|ci-security|bash|python|java|go-lang|rust|php|ruby)/i;
const AST_PARSER_IMPORT_RE = /require\s*\(\s*['"][^'"]*(?:acorn|typescript|parse-index|cfg-taint|regex-ast|tree-sitter|babel|espree)[^'"]*['"]\s*\)/;
const REGEX_SCAN_RE = /(?:\.test\s*\(|\.exec\s*\(|\.match(?:All)?\s*\(|new\s+RegExp\s*\()/;
const SOURCE_WALK_RE = /(?:_collectFiles|readdirSync|readFileSync|_read\s*\(|runLanguageChecks)/;

/**
 * Shrink-only baseline of pre-existing regex-based security modules.
 * NEVER add new entries here — migrate existing ones to AST analysis and delete them.
 */
const LEGACY_REGEX_SECURITY_MODULES = Object.freeze([
  'auth-bypass.js',
  'bash-safety.js',
  'ci-security.js',
  'cookie-security.js',
  'cross-file-taint.js',
  'dockerfile.js',
  'prompt-safety.js',
  'secret-rotation.js',
  'secrets.js',
  'security.js',
  'sql-migrations.js',
  'ssrf.js',
  'terraform.js',
  'tls-security.js',
]);

/**
 * Classify a single module file's parser architecture.
 * @param {string} fileName basename e.g. `sql-scanner.js`
 * @param {string} content UTF-8 source text
 * @returns {'non-security'|'ast-backed'|'regex-scanner'|'other'}
 */
function classifySecurityModule(fileName, content) {
  if (!SECURITY_MODULE_NAME_RE.test(fileName)) return 'non-security';
  if (AST_PARSER_IMPORT_RE.test(content)) return 'ast-backed';
  if (REGEX_SCAN_RE.test(content) && SOURCE_WALK_RE.test(content)) return 'regex-scanner';
  return 'other';
}

/**
 * Audit `src/modules/` against the shrink-only anti-regex ratchet.
 * @param {string} repoRoot
 * @param {{ legacyAllowlist?: string[] }} [options]
 */
function auditSecurityParserArchitecture(repoRoot, options = {}) {
  const modulesDir = path.join(repoRoot, 'src', 'modules');
  const allow = new Set(options.legacyAllowlist || LEGACY_REGEX_SECURITY_MODULES);
  const violations = [];
  const astBacked = [];
  const legacyRemaining = [];
  const migrated = [];

  if (!fs.existsSync(modulesDir)) {
    return { status: 'not-checked', reason: 'src/modules directory not found', violations, astBacked, legacyRemaining, migrated, staleMissing: [] };
  }

  const diskFiles = new Set(fs.readdirSync(modulesDir).filter((f) => f.endsWith('.js')).sort());
  for (const fileName of diskFiles) {
    const content = fs.readFileSync(path.join(modulesDir, fileName), 'utf8');
    const kind = classifySecurityModule(fileName, content);
    if (kind === 'ast-backed') {
      astBacked.push(fileName);
      if (allow.has(fileName)) migrated.push(fileName);
    } else if (kind === 'regex-scanner') {
      if (allow.has(fileName)) legacyRemaining.push(fileName);
      else violations.push({ file: `src/modules/${fileName}`, reason: 'New regex-based security module without AST/formal parser import (use parse-index, cfg-taint, regex-ast, acorn, or typescript)' });
    }
  }

  const staleMissing = [...allow].filter((f) => !diskFiles.has(f)).sort();
  return {
    status: 'checked',
    violations,
    astBacked: astBacked.sort(),
    legacyRemaining: legacyRemaining.sort(),
    migrated: migrated.sort(),
    staleMissing,
  };
}

module.exports = {
  LEGACY_REGEX_SECURITY_MODULES,
  classifySecurityModule,
  auditSecurityParserArchitecture,
};
