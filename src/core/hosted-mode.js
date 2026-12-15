/**
 * HOSTED MODE — the one definition of "this scan runs on our box, over a
 * repository we do not control" (GT-3.7).
 *
 * The hosted runner (website/app/lib/cli-engine-runner.js) materialises a
 * customer's repository on the production host and runs the engine over it.
 * Anything in that tree the engine would EXECUTE is remote code execution with
 * the platform's credentials. In hosted mode no module may run:
 *
 *   - a binary, shim or script that lives in the scanned project
 *     (`node_modules/.bin/tsc`, a package.json `bin`, `npx` resolving inside it);
 *   - a JavaScript config the project controls (eslint.config.js, prisma
 *     config, jest/babel/next/postcss configs…);
 *   - a custom engine module from `.gatetest/modules/`;
 *   - a package manager that reads the project's own `.npmrc` (env-var
 *     interpolation there hands the box's environment to a registry the
 *     customer chose).
 *
 * The flag is an EXPLICIT option (`new GateTest(root, { hosted: true })`), set
 * by the hosted runner and by nothing else, so a CLI user is never affected.
 * It reaches modules as `module.hosted` (set by the runner) and as
 * `config._runnerOptions.hosted`; `isHosted()` reads either.
 *
 * What hosted mode refuses is REPORTED, never silently passed (Doctrine #1):
 * a skipped check is recorded as "not checked" with the reason. The refusal in
 * `BaseModule._exec` / `_execFile` is the backstop that holds even when a
 * module's own guard is missing: it throws, loudly, instead of running.
 */

'use strict';

const os = require('node:os');
const path = require('node:path');
const { PACKAGE_ROOT } = require('./package-root');

const ENGINE_ROOT = PACKAGE_ROOT;

/** Absolute paths of compilers WE resolved — the only non-git, non-`node --check` programs hosted mode lets a module run. */
const OWN_TOOLS = new Set();

class HostedModeViolation extends Error {
  constructor(what) {
    super(`hosted mode refuses to run ${what}: hosted scans never execute anything from the scanned repository`);
    this.name = 'HostedModeViolation';
    this.hostedModeViolation = true;
  }
}

/**
 * Is this a hosted run? Accepts the engine options (`{ hosted }`), a module
 * config (`config._runnerOptions.hosted`) or a module (`mod.hosted`).
 */
function isHosted(source) {
  if (!source || typeof source !== 'object') return false;
  if (source.hosted === true) return true;
  const opts = source._runnerOptions;
  return Boolean(opts && opts.hosted === true);
}

/** One sentence every "not checked" record uses, so the wording cannot drift. */
function hostedNotCheckedReason(what, why) {
  return `${what} NOT run: hosted scans never execute anything from the scanned repository${why ? ` (${why})` : ''}. ` +
    'It runs where you run it yourself: the CLI or the GitHub Action.';
}

/** Is `child` the same path as, or inside, `parent`? Segment-aware (`/a/bc` is not inside `/a/b`). */
function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * GateTest's OWN TypeScript compiler, found by walking UP from GateTest's own
 * install (`node_modules/typescript` at each level) — never from the scanned
 * project, and with Node's global fallback folders left out so the answer does
 * not depend on the box's NODE_PATH. Returns `{ tscJs, version }` (run it with
 * `process.execPath`) or null when this deployment has no TypeScript; the
 * caller must then report the type check as "not checked".
 *
 * @param {string[]} [roots] where to start; defaults to the engine checkout and
 *   its `website/` (where the platform's TypeScript is installed).
 * @param {string} [notInside] a directory the compiler must NOT live in — the
 *   scanned project. A match inside it is skipped, not trusted.
 */
function resolveOwnTypeScript(roots, notInside) {
  const fs = require('node:fs');
  const starts = Array.isArray(roots) ? roots : [ENGINE_ROOT, path.join(ENGINE_ROOT, 'website')];
  for (const start of starts) {
    for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
      const pkgDir = path.join(dir, 'node_modules', 'typescript');
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
        const tscJs = path.join(pkgDir, 'bin', 'tsc');
        if (pkg && pkg.name === 'typescript' && fs.existsSync(tscJs) && !(notInside && isInside(notInside, tscJs))) {
          OWN_TOOLS.add(tscJs);
          return { tscJs, version: String(pkg.version || 'unknown') };
        }
      } catch { /* error-ok — no TypeScript at this level; keep walking up, and null at the top makes the caller report "not checked" */ }
      if (path.dirname(dir) === dir) break;
    }
  }
  return null;
}

// A git word in a shell string: no quotes, no shell syntax. Paths and refs go
// through `_execFile` (argv); this only admits the fixed literals modules write.
// No leading `~`: the shell expands `~/x` and `~user/x` to paths outside the repo (review of PR 7131).
const GIT_WORD = /^(?!~)[\w@~^.:/=%+,-]+$/;

// Control characters (NUL..US except TAB, and DEL). A newline or CR is a command
// separator to the shell; `\s` used to treat it as an ordinary space.
const CONTROL_CHARS = /[\x00-\x08\x0a-\x1f\x7f]/;

// ---------------------------------------------------------------------------
// The git ALLOW-LIST (GT-3.10). A deny list lost to value-taking options
// (`--namespace x -c …` hid the -c as the "subcommand"), to option
// abbreviations (`--upload-p=` is `--upload-pack=`), to subcommands that run or
// write things (`config`, `clone`, `submodule foreach`, `grep -O`, `ls-remote
// ext::sh`) and to `diff --output=`. So hosted mode names what it permits and
// refuses the rest:
//   - global options before the subcommand: only the three below, none of
//     which takes a value, so the first word that does not start with `-` IS
//     the subcommand;
//   - subcommands: only those src/ calls through the guarded `_exec` /
//     `_execFile` (plus the read-only ones other modules use directly);
//   - options: EXACT spellings per subcommand — a bare flag, or `--name=` with
//     an exact `--name`. Git accepts unambiguous abbreviations, and exact-match
//     is what stops them; short options are exact tokens, never clustered;
//   - positionals (revisions, paths) may not start with `-`, and nothing may
//     contain `::` (git's transport syntax, `ext::sh -c id`). After `--` git
//     treats every word as a path, so only the `::` rule applies there;
//   - `diff` positionals (before AND after `--`) may not be an absolute path or
//     step out with a `..` segment (GT-3.11): `git diff /etc/passwd /dev/null`
//     is git's implicit `--no-index` form — two paths outside the repository
//     are diffed as plain files, which reads anything the box can read.
// Never allowed, by omission: arbitrary -c (only the exact frozen SAFE_GIT_FLAGS
// prefix that disables core.fsmonitor / core.hooksPath / core.untrackedCache is
// accepted before the subcommand), -C (global), --config-env, --exec-path,
// --git-dir, --work-tree, --namespace, --super-prefix, --output*, --ext-diff,
// --textconv, --upload-pack, --receive-pack, --exec, --remote, -O,
// --open-files-in-pager, and the subcommands config, clone, fetch, pull, push,
// ls-remote, submodule, grep, archive, difftool, mergetool, am, apply, hook…
// ---------------------------------------------------------------------------
const SAFE_GIT_FLAGS = Object.freeze([
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.untrackedCache=false',
]);

/** True only when `args` opens with the exact frozen SAFE_GIT_FLAGS prefix (never arbitrary `-c`). */
function hasSafeGitFlagsPrefix(args) {
  return Array.isArray(args)
    && args.length >= SAFE_GIT_FLAGS.length
    && SAFE_GIT_FLAGS.every((flag, idx) => args[idx] === flag);
}

const GIT_GLOBAL_OPTIONS = new Set(['--no-optional-locks', '--no-pager', '--literal-pathspecs']);

/** `flags`: exact tokens. `valued`: exact names that may carry `=value`. */
const gitSpec = (flags, valued = []) => ({ flags: new Set(flags), valued: new Set(valued) });
const GIT_SUBCOMMANDS = {
  'rev-parse': gitSpec(['--is-inside-work-tree', '--abbrev-ref', '--verify', '--quiet', '--show-toplevel'], ['--short']),
  diff: gitSpec(
    ['--numstat', '--name-only', '--name-status', '--stat', '--shortstat', '--cached', '--staged', '--no-color', '--no-ext-diff', '-C', '-M'],
    ['--unified', '--diff-filter'],
  ),
  log: gitSpec(
    ['--oneline', '--follow', '--name-only', '--no-color', '--no-merges', '--no-ext-diff', '--fixed-strings', '-n'],
    ['--format', '--max-count', '--grep'],
  ),
  show: gitSpec(['--name-only', '--numstat', '--stat', '--no-color', '--no-ext-diff', '--no-patch'], ['--format']),
  'diff-tree': gitSpec(['--no-commit-id', '-r', '--name-only', '--numstat', '--no-ext-diff']),
  'ls-files': gitSpec(['--error-unmatch', '--cached', '--others', '--exclude-standard', '-z']),
  'check-ignore': gitSpec(['-q', '--quiet', '--no-index']),
  'merge-base': gitSpec(['--is-ancestor']),
  status: gitSpec(['--porcelain', '--short', '--branch'], ['--untracked-files']),
  'rev-list': gitSpec(['--count', '--no-merges'], ['--max-count']),
};

const WINDOWS_DRIVE = /^[A-Za-z]:/;

/** An absolute path, or one with a `..` SEGMENT (`a..b` is a revision range, not an escape). */
function escapesRepo(word) {
  if (word.startsWith('/') || word.startsWith('\\') || WINDOWS_DRIVE.test(word) || path.isAbsolute(word)) return true;
  return word.split(/[\\/]+/).includes('..');
}

/** True when these git arguments (everything after the `git` word) are on the allow-list. */
function gitArgsAllowed(args) {
  if (!Array.isArray(args)) return false;
  let i = hasSafeGitFlagsPrefix(args) ? SAFE_GIT_FLAGS.length : 0;
  while (i < args.length && typeof args[i] === 'string' && args[i].startsWith('-')) {
    if (!GIT_GLOBAL_OPTIONS.has(args[i])) return false;
    i += 1;
  }
  const spec = i < args.length && typeof args[i] === 'string'
    && Object.prototype.hasOwnProperty.call(GIT_SUBCOMMANDS, args[i]) ? GIT_SUBCOMMANDS[args[i]] : null;
  if (!spec) return false;
  const isDiff = args[i] === 'diff';
  let pathsOnly = false;
  for (i += 1; i < args.length; i += 1) {
    const arg = args[i];
    if (typeof arg !== 'string' || arg === '' || arg.includes('::')) return false;
    if (pathsOnly) {
      if (isDiff && escapesRepo(arg)) return false;
      continue;
    }
    if (arg === '--') { pathsOnly = true; continue; }
    if (!arg.startsWith('-')) {
      if (isDiff && escapesRepo(arg)) return false;
      continue;
    }
    const eq = arg.indexOf('=');
    const known = eq === -1 ? spec.flags.has(arg) : spec.valued.has(arg.slice(0, eq));
    if (!known) return false;
  }
  return true;
}

/** ASCII-only trim: `String.trim` also strips NBSP and Unicode spaces the shell treats as word characters. */
const trimAscii = (text) => text.replace(/^[ \t]+|[ \t]+$/g, '');
const SHELL_REDIRECTS = new Set(['2>/dev/null', '2>&1']);

/** True when a shell string is only allow-listed `git …` commands joined by `||` / `&&`, with only stderr redirects. */
function isGitOnlyShell(command) {
  const text = String(command);
  if (CONTROL_CHARS.test(text)) return false;
  return text.split(/\|\||&&/).every((segment) => {
    // A redirect counts only as a whole word; `2>/dev/nullx` stays a (refused) word.
    const words = trimAscii(segment).split(/[ \t]+/).filter((w) => !SHELL_REDIRECTS.has(w));
    return words[0] === 'git' && words.slice(1).every((w) => GIT_WORD.test(w)) && gitArgsAllowed(words.slice(1));
  });
}

/**
 * May hosted mode run this? Two shapes:
 *   isAllowedHostedExec('git diff --name-only HEAD 2>/dev/null')   // shell string
 *   isAllowedHostedExec('git', ['status'])                         // argv
 * Allowed: git (the workspace's `.git` is the one we seeded), `node --check`
 * (parse only), and a compiler this module resolved itself.
 */
function isAllowedHostedExec(fileOrCommand, args) {
  if (typeof fileOrCommand !== 'string') return false;
  if (args === undefined) return isGitOnlyShell(fileOrCommand);
  if (fileOrCommand === 'git') return Array.isArray(args) && gitArgsAllowed(args);
  // Exactly `node --check <file>`: a later `--require`/`--import` would load code.
  if (fileOrCommand === 'node') {
    return Array.isArray(args) && args.length === 2 && args[0] === '--check'
      && typeof args[1] === 'string' && args[1] !== '' && !args[1].startsWith('-');
  }
  if (fileOrCommand === process.execPath) return Array.isArray(args) && OWN_TOOLS.has(args[0]);
  return false;
}

/** Throws HostedModeViolation unless `isAllowedHostedExec` says yes. */
function assertHostedExec(fileOrCommand, args) {
  if (isAllowedHostedExec(fileOrCommand, args)) return;
  const shown = args === undefined ? String(fileOrCommand) : `${fileOrCommand} ${(args || []).join(' ')}`;
  throw new HostedModeViolation(`\`${shown.trim().slice(0, 120)}\``);
}

/**
 * The environment a hosted git (or compiler) child gets: the box's own, minus
 * every `GIT_*` variable (GT-3.11). git reads them as instructions —
 * GIT_EXTERNAL_DIFF runs a program on `git diff`, GIT_SSH_COMMAND / GIT_ASKPASS
 * / GIT_PAGER / GIT_EDITOR run commands, GIT_CONFIG_COUNT/KEY_n/VALUE_n inject
 * config (`core.fsmonitor`, `diff.external`), GIT_DIR / GIT_WORK_TREE /
 * GIT_INDEX_FILE point git at another repository. Nothing in the scanned
 * workspace can set the box's environment, but a hosted scan must not depend
 * on the operator's shell being clean either. The variables we pin ourselves
 * are GIT_TERMINAL_PROMPT=0 (never wait on a credential prompt),
 * GIT_CONFIG_NOSYSTEM=1 (never read /etc/gitconfig), and
 * GIT_CONFIG_GLOBAL=os.devNull (never read ~/.gitconfig or XDG git config;
 * GT-F.261 / KI 197). Case-folded: a Windows environment is case-insensitive.
 * Returns a copy; `env` is untouched.
 */
function hostedGitEnv(env = process.env) {
  const clean = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (!/^git_/i.test(key)) clean[key] = value;
  }
  clean.GIT_TERMINAL_PROMPT = '0';
  clean.GIT_CONFIG_NOSYSTEM = '1';
  clean.GIT_CONFIG_GLOBAL = os.devNull;
  return clean;
}

/**
 * `execFileSync('git', args, options)` for code outside BaseModule (core code
 * has no `_execFile`). `options.hosted` is EXPLICIT — callers pass
 * `isHosted(this.options)`; there is no global flag. Hosted: the argv must be on
 * the allow-list (else HostedModeViolation, thrown) and the child gets
 * `hostedGitEnv`. Not hosted: exactly `execFileSync('git', args, options)`, the
 * child inherits the environment as before. Throws like execFileSync.
 */
function gitSync(args, options = {}) {
  const { hosted, ...execOptions } = options;
  if (hosted === true) {
    assertHostedExec('git', args);
    execOptions.env = hostedGitEnv(execOptions.env);
  }
  return require('node:child_process').execFileSync('git', args, execOptions);
}

/**
 * Modules a hosted scan never runs, because each executes the scanned project's
 * own tests, config or tooling. The hosted runner (website/app/lib/cli-engine-runner.js)
 * skips them and the standalone App server (src/app-scan-child.js) skips the same
 * set; tests/app-server-hosted-mode.test.js pins the two lists equal.
 */
const HOSTED_UNSAFE_MODULES = Object.freeze(['mutation', 'chaos', 'unitTests', 'integrationTests', 'e2e', 'lint']);

const HOSTED_ENV_KEEP = /^(PATH|LANG|LANGUAGE|TZ|LC_[A-Z_]+)$/;

/** PATH without empty or relative entries ('', '.', 'bin', './x'): those resolve against the scanned tree's working directory. */
function absolutePathOnly(value) {
  return value.split(path.delimiter).filter((d) => d !== '' && path.isAbsolute(d)).join(path.delimiter);
}

/**
 * The ALLOW-LIST environment of a child that touches a repository we do not
 * control: PATH, the locale, a private HOME and TMPDIR, and the explicit
 * `extra` variables, and nothing else (no tokens, API keys, database URLs,
 * SSH_AUTH_SOCK, NODE_OPTIONS, npm_config_*, GIT_*). `passthrough` names
 * extra ambient variables a caller needs (a proxy, a CA bundle).
 *
 * @param {NodeJS.ProcessEnv} base
 * @param {{home: string, tmp?: string, extra?: object, passthrough?: string[]}} o
 */
function hostedScanEnv(base, o) {
  const src = base || {};
  const env = {};
  for (const [k, v] of Object.entries(src)) {
    if (v !== undefined && (HOSTED_ENV_KEEP.test(k) || (o.passthrough || []).includes(k))) env[k] = v;
  }
  if (typeof env.PATH === 'string') env.PATH = absolutePathOnly(env.PATH);
  env.HOME = o.home;
  env.USERPROFILE = o.home;
  env.XDG_CONFIG_HOME = o.home;
  env.TMPDIR = o.tmp || o.home;
  return { ...env, ...(o.extra || {}) };
}

module.exports = {
  isHosted,
  HOSTED_UNSAFE_MODULES,
  hostedScanEnv,
  hostedGitEnv,
  gitSync,
  SAFE_GIT_FLAGS,
  hasSafeGitFlagsPrefix,
  hostedNotCheckedReason,
  resolveOwnTypeScript,
  isAllowedHostedExec,
  assertHostedExec,
  isGitOnlyShell,
  HostedModeViolation,
};
