'use strict';

/**
 * Language-to-engine-module dispatch for the paid-fix security-regression
 * screen (`website/app/lib/fix-security-regression.js`).
 *
 * Three-state classification by file extension (and shell shebang on
 * extensionless scripts):
 *   1. Supported languages — JS/TS, Python, Ruby, Shell/Bash, PHP, Go, Rust,
 *      and Java — run GateTest's own engine modules for that language.
 *   2. Unscreened source-code extensions (.c, .cpp, .cs, .kt, .swift, .sql,
 *      etc.) classify as `unsupported`, so the screen withholds the fix as
 *      `not_checked` (`ok: false`) instead of silently passing it.
 *   3. Non-code documentation/data files (README.md, .txt, .json, .csv, .svg,
 *      etc.) classify as `not_applicable` (`ok: true`, not a security claim).
 */

const path = require('path');
const SecurityModule = require('../../../src/modules/security');
const CrossFileTaintModule = require('../../../src/modules/cross-file-taint');
const SsrfModule = require('../../../src/modules/ssrf');
const AuthBypassModule = require('../../../src/modules/auth-bypass');
const PythonModule = require('../../../src/modules/python');
const RubyModule = require('../../../src/modules/ruby');
const ShellModule = require('../../../src/modules/shell');
const BashSafetyModule = require('../../../src/modules/bash-safety');
const PhpModule = require('../../../src/modules/php');
const GoModule = require('../../../src/modules/go-lang');
const RustModule = require('../../../src/modules/rust-lang');
const JavaModule = require('../../../src/modules/java');
const { SHELL_SHEBANG_RE, NON_SCRIPT_NAME_RE } = require('../../../src/core/shell-files');

const JS_MODULES = Object.freeze([
  { id: 'security', Module: SecurityModule },
  { id: 'crossFileTaint', Module: CrossFileTaintModule },
  { id: 'ssrf', Module: SsrfModule },
  { id: 'authBypass', Module: AuthBypassModule },
]);
const PYTHON_MODULES = Object.freeze([
  { id: 'python', Module: PythonModule },
  { id: 'authBypass', Module: AuthBypassModule },
]);
const RUBY_MODULES = Object.freeze([{ id: 'ruby', Module: RubyModule }]);
const SHELL_MODULES = Object.freeze([
  { id: 'shell', Module: ShellModule },
  { id: 'bashSafety', Module: BashSafetyModule },
]);
const PHP_MODULES = Object.freeze([{ id: 'php', Module: PhpModule }]);
const GO_MODULES = Object.freeze([{ id: 'go', Module: GoModule }]);
const RUST_MODULES = Object.freeze([{ id: 'rust', Module: RustModule }]);
const JAVA_MODULES = Object.freeze([{ id: 'java', Module: JavaModule }]);

const JS_PROFILE = Object.freeze({ kind: 'supported', language: 'javascript', modules: JS_MODULES, jsHeuristics: true });
const PYTHON_PROFILE = Object.freeze({ kind: 'supported', language: 'python', modules: PYTHON_MODULES, jsHeuristics: false });
const RUBY_PROFILE = Object.freeze({ kind: 'supported', language: 'ruby', modules: RUBY_MODULES, jsHeuristics: false });
const SHELL_PROFILE = Object.freeze({ kind: 'supported', language: 'shell', modules: SHELL_MODULES, jsHeuristics: false });
const PHP_PROFILE = Object.freeze({ kind: 'supported', language: 'php', modules: PHP_MODULES, jsHeuristics: false });
const GO_PROFILE = Object.freeze({ kind: 'supported', language: 'go', modules: GO_MODULES, jsHeuristics: false });
const RUST_PROFILE = Object.freeze({ kind: 'supported', language: 'rust', modules: RUST_MODULES, jsHeuristics: false });
const JAVA_PROFILE = Object.freeze({ kind: 'supported', language: 'java', modules: JAVA_MODULES, jsHeuristics: false });

const LANGUAGE_PROFILES = Object.freeze({
  '.js': JS_PROFILE,
  '.jsx': JS_PROFILE,
  '.ts': JS_PROFILE,
  '.tsx': JS_PROFILE,
  '.mjs': JS_PROFILE,
  '.cjs': JS_PROFILE,
  '.py': PYTHON_PROFILE,
  '.rb': RUBY_PROFILE,
  '.sh': SHELL_PROFILE,
  '.bash': SHELL_PROFILE,
  '.zsh': SHELL_PROFILE,
  '.ksh': SHELL_PROFILE,
  '.php': PHP_PROFILE,
  '.go': GO_PROFILE,
  '.rs': RUST_PROFILE,
  '.java': JAVA_PROFILE,
});

/** Source-code extensions not yet covered by a fix-screen engine profile -> fail-closed `not_checked`. */
const UNSCREENED_CODE_EXTS = new Set([
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx', '.m', '.mm',
  '.cs', '.fs', '.fsx', '.vb',
  '.kt', '.kts', '.swift', '.scala', '.sc', '.groovy', '.clj', '.cljs', '.cljc',
  '.ex', '.exs', '.erl', '.hrl', '.hs', '.ml', '.mli',
  '.pl', '.pm', '.lua', '.r', '.jl', '.dart', '.zig', '.nim', '.cr', '.v', '.sol',
  '.ps1', '.psm1', '.bat', '.cmd', '.fish', '.csh', '.tcsh',
  '.sql',
  '.mts', '.cts', '.pyw', '.pyi', '.phtml', '.php5',
  '.vue', '.svelte', '.astro', '.erb', '.ejs', '.jsp', '.jspx', '.aspx', '.cshtml', '.razor',
]);

function firstLineOf(text) {
  return typeof text === 'string' ? text.split(/\r?\n/, 1)[0] : '';
}

function hasShebang(text) {
  return /^#!\s*\//.test(firstLineOf(text));
}

function hasShellShebang(text) {
  return SHELL_SHEBANG_RE.test(firstLineOf(text));
}

/**
 * Classify a fix target path into:
 *   - `{ kind: 'supported', language, modules, jsHeuristics, forceExt? }`
 *   - `{ kind: 'unsupported', ext }` (unscreened source code -> `not_checked`)
 *   - `{ kind: 'not_applicable' }` (non-code docs/data -> `not_applicable`)
 */
function classifyFixFile(filePath, before = '', after = '') {
  const raw = String(filePath || '');
  const base = path.basename(raw.replace(/\\/g, '/'));
  const ext = path.extname(base).toLowerCase();
  if (Object.prototype.hasOwnProperty.call(LANGUAGE_PROFILES, ext)) {
    return LANGUAGE_PROFILES[ext];
  }
  if (UNSCREENED_CODE_EXTS.has(ext)) {
    return { kind: 'unsupported', ext };
  }
  if (ext === '' && base && !NON_SCRIPT_NAME_RE.test(base)) {
    const beforeShell = hasShellShebang(before);
    const afterShell = hasShellShebang(after);
    if (!afterShell && hasShebang(after)) return { kind: 'unsupported', ext: 'shebang' };
    if (afterShell) return SHELL_PROFILE;
    if (beforeShell) return { ...SHELL_PROFILE, forceExt: '.sh' };
    if (hasShebang(before)) return { kind: 'unsupported', ext: 'shebang' };
  }
  return { kind: 'not_applicable' };
}

/** Resolve engine modules for a relative path (defaults to JS modules for direct callers). */
function modulesForPath(filePath, content = '') {
  const profile = classifyFixFile(filePath, content, content);
  return profile.kind === 'supported' ? profile.modules : JS_MODULES;
}

module.exports = {
  classifyFixFile,
  modulesForPath,
  LANGUAGE_PROFILES,
  UNSCREENED_CODE_EXTS,
};
