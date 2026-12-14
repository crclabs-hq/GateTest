'use strict';

/**
 * Language-to-engine-module dispatch for the paid-fix security-regression
 * screen (`website/app/lib/fix-security-regression.js`).
 *
 * Three-state classification by file extension (and path / shell shebang):
 *   1. Supported languages — JS/TS (incl. .mts/.cts), Python, Ruby, Shell/Bash,
 *      PHP (.php), Go, Rust, Java, C# (.cs), Kotlin (.kt/.kts), Swift (.swift),
 *      and forward SQL migrations under recognised migration trees (.sql) —
 *      run GateTest's own engine modules for that language.
 *   2. Unscreened source-code extensions (.c, .cpp, .phtml, non-migration .sql,
 *      etc.) classify as `unsupported`, so the screen withholds the fix as
 *      `not_checked` (`ok: false`) instead of silently passing it.
 *   3. Non-code docs/data (README.md, .txt, .json, .csv, .svg, etc.) classify
 *      as `not_applicable` (`ok: true`, not a security claim).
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
const CSharpModule = require('../../../src/modules/csharp');
const KotlinModule = require('../../../src/modules/kotlin');
const SwiftModule = require('../../../src/modules/swift');
const SqlMigrationsModule = require('../../../src/modules/sql-migrations');
const { SHELL_SHEBANG_RE, NON_SCRIPT_NAME_RE } = require('../../../src/core/shell-files');
const { migrationDirKind, ORDERED_NAME_RE, WALK_EXCLUDES } = require('../../../src/core/migration-dirs');

const profile = (language, modules, jsHeuristics = false) => Object.freeze({
  kind: 'supported', language, modules: Object.freeze(modules), jsHeuristics,
});

const JS_PROFILE = profile('javascript', [
  { id: 'security', Module: SecurityModule },
  { id: 'crossFileTaint', Module: CrossFileTaintModule },
  { id: 'ssrf', Module: SsrfModule },
  { id: 'authBypass', Module: AuthBypassModule },
], true);
const PYTHON_PROFILE = profile('python', [{ id: 'python', Module: PythonModule }, { id: 'authBypass', Module: AuthBypassModule }]);
const RUBY_PROFILE = profile('ruby', [{ id: 'ruby', Module: RubyModule }]);
const SHELL_PROFILE = profile('shell', [{ id: 'shell', Module: ShellModule }, { id: 'bashSafety', Module: BashSafetyModule }]);
const PHP_PROFILE = profile('php', [{ id: 'php', Module: PhpModule }]);
const GO_PROFILE = profile('go', [{ id: 'go', Module: GoModule }]);
const RUST_PROFILE = profile('rust', [{ id: 'rust', Module: RustModule }]);
const JAVA_PROFILE = profile('java', [{ id: 'java', Module: JavaModule }]);
const CSHARP_PROFILE = profile('csharp', [{ id: 'csharp', Module: CSharpModule }]);
const KOTLIN_PROFILE = profile('kotlin', [{ id: 'kotlin', Module: KotlinModule }]);
const SWIFT_PROFILE = profile('swift', [{ id: 'swift', Module: SwiftModule }]);
const SQL_PROFILE = profile('sql', [{ id: 'sqlMigrations', Module: SqlMigrationsModule }]);

const LANGUAGE_PROFILES = Object.freeze(Object.fromEntries([
  [JS_PROFILE, ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts']],
  [PYTHON_PROFILE, ['.py']],
  [RUBY_PROFILE, ['.rb']],
  [SHELL_PROFILE, ['.sh', '.bash', '.zsh', '.ksh']],
  [PHP_PROFILE, ['.php']],
  [GO_PROFILE, ['.go']],
  [RUST_PROFILE, ['.rs']],
  [JAVA_PROFILE, ['.java']],
  [CSHARP_PROFILE, ['.cs']],
  [KOTLIN_PROFILE, ['.kt', '.kts']],
  [SWIFT_PROFILE, ['.swift']],
].flatMap(([p, exts]) => exts.map((ext) => [ext, p]))));

/** Source-code extensions not covered unconditionally -> fail-closed `not_checked` (.sql screened only inside recognised forward migration trees; .phtml waits for PhpModule .phtml support). */
const UNSCREENED_CODE_EXTS = new Set([
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx', '.m', '.mm',
  '.fs', '.fsx', '.vb',
  '.scala', '.sc', '.groovy', '.clj', '.cljs', '.cljc',
  '.ex', '.exs', '.erl', '.hrl', '.hs', '.ml', '.mli',
  '.pl', '.pm', '.lua', '.r', '.jl', '.dart', '.zig', '.nim', '.cr', '.v', '.sol',
  '.ps1', '.psm1', '.bat', '.cmd', '.fish', '.csh', '.tcsh',
  '.sql',
  '.pyw', '.pyi', '.phtml', '.php5',
  '.vue', '.svelte', '.astro', '.erb', '.ejs', '.jsp', '.jspx', '.aspx', '.cshtml', '.razor',
]);

const ROLLBACK_SQL_RE = /(?:^|\/)(?:down|rollback|revert|undo)\.sql$|(?:^|\/)rollback[._-][^/]*\.sql$|[._-](?:down|rollback)\.sql$|(?:^|\/)(?:down|rollback|rollbacks)\//i;
const FLYWAY_UNDO_SQL_RE = /(?:^|\/)U\d[\w.]*__[^/]*\.sql$/;

/** True only when `SqlMigrationsModule` will actually scan this `.sql` file on a single-file diff. */
function isScreenedSqlMigration(raw) {
  const segs = raw.split(/[\\/]+/).filter((p) => p && p !== '.' && p !== '..');
  if (segs.length < 2) return false;
  const rel = `${segs.slice(0, -1).join('/')}/${segs[segs.length - 1].replace(/\.sql$/i, '.sql')}`;
  if (ROLLBACK_SQL_RE.test(rel) || FLYWAY_UNDO_SQL_RE.test(rel)) return false;
  for (let i = 0; i < segs.length - 1; i += 1) {
    const seg = segs[i];
    if (seg.startsWith('.') || WALK_EXCLUDES.has(seg)) return false;
    const kind = migrationDirKind(segs.slice(0, i + 1).join('/'));
    if (!kind) continue;
    const sub = segs.slice(i + 1);
    if (sub.some((s) => s.startsWith('.') || WALK_EXCLUDES.has(s))) return false;
    if (sub.slice(0, -1).some((s) => s.toLowerCase() === 'meta')) return false;
    return sub.length === 1 || kind === 'liquibase'
      || ORDERED_NAME_RE.test(sub[0]) || (sub.length >= 2 && ORDERED_NAME_RE.test(sub[1]));
  }
  return false;
}

const firstLineOf = (text) => (typeof text === 'string' ? text.split(/\r?\n/, 1)[0] : '');
const hasShebang = (text) => /^#!\s*\//.test(firstLineOf(text));
const hasShellShebang = (text) => SHELL_SHEBANG_RE.test(firstLineOf(text));

/** Classify a fix target into `{ kind: 'supported', ... }`, `{ kind: 'unsupported', ext }`, or `{ kind: 'not_applicable' }`. */
function classifyFixFile(filePath, before = '', after = '') {
  const raw = String(filePath || '');
  const base = path.basename(raw.replace(/\\/g, '/'));
  const ext = path.extname(base).toLowerCase();
  if (Object.prototype.hasOwnProperty.call(LANGUAGE_PROFILES, ext)) return LANGUAGE_PROFILES[ext];
  if (ext === '.sql' && isScreenedSqlMigration(raw)) return SQL_PROFILE;
  if (UNSCREENED_CODE_EXTS.has(ext)) return { kind: 'unsupported', ext };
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
  const p = classifyFixFile(filePath, content, content);
  return p.kind === 'supported' ? p.modules : JS_PROFILE.modules;
}

module.exports = { classifyFixFile, modulesForPath, LANGUAGE_PROFILES, SQL_PROFILE, UNSCREENED_CODE_EXTS };
