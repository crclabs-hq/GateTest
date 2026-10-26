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

const path = require('path');

const ENGINE_ROOT = path.resolve(__dirname, '..', '..');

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
  const fs = require('fs');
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

// A git argument: no quotes, no shell syntax. Paths and refs go through
// `_execFile` (argv); this only admits the fixed literals modules write.
const GIT_WORD = /^[\w@~^.:/=%+,-]+$/;

/** True when a shell string is only `git …` commands joined by `||` / `&&`, with only stderr redirects. */
function isGitOnlyShell(command) {
  const stripped = String(command).replace(/\s2>\s*\/dev\/null/g, '').replace(/\s2>&1/g, '');
  const segments = stripped.split(/\|\||&&/);
  return segments.every((segment) => {
    const words = segment.trim().split(/\s+/);
    return words[0] === 'git' && words.length > 1 && words.slice(1).every((w) => w === '--' || GIT_WORD.test(w));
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
  if (fileOrCommand === 'git') return true;
  if (fileOrCommand === 'node') return Array.isArray(args) && args[0] === '--check';
  if (fileOrCommand === process.execPath) return Array.isArray(args) && OWN_TOOLS.has(args[0]);
  return false;
}

/** Throws HostedModeViolation unless `isAllowedHostedExec` says yes. */
function assertHostedExec(fileOrCommand, args) {
  if (isAllowedHostedExec(fileOrCommand, args)) return;
  const shown = args === undefined ? String(fileOrCommand) : `${fileOrCommand} ${(args || []).join(' ')}`;
  throw new HostedModeViolation(`\`${shown.trim().slice(0, 120)}\``);
}

module.exports = {
  isHosted,
  hostedNotCheckedReason,
  resolveOwnTypeScript,
  isAllowedHostedExec,
  assertHostedExec,
  isGitOnlyShell,
  HostedModeViolation,
};
