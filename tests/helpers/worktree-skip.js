'use strict';
/**
 * Canonical helper for skipping registered and nested git worktrees when tests
 * walk the repository tree (KI 217 / GT-F.279; Doctrine 4: one definition,
 * imported).
 *
 * Why: a git worktree created inside a checkout (e.g. `.worktrees/*`,
 * `.claude/worktrees/*`, `<repo>/rv-np3/`) holds a second copy of the tree.
 * Tree-walking tests must judge THIS checkout, never nested worktrees.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DEFAULT_SKIP_DIRS = Object.freeze([
  'node_modules',
  '.next',
  '.git',
  'dist',
  'coverage',
]);

/**
 * Ephemeral dot-directories created by mkdtemp-style test fixtures (e.g.
 * `.gt-lint-fixture-XXXXXX`, `.gt-*-fixture-XXXXXX`, `.gt-lint-nc-XXXXXX`).
 * Tree walkers skip entering these directories so parallel CI suites never race
 * on ephemeral temp dirs while never silently swallowing real missing files.
 */
const EPHEMERAL_FIXTURE_DIR_RE = /^\.gt-(?:[a-z0-9-]+-)?fixture-[A-Za-z0-9_-]+$|^\.gt-lint-nc-[A-Za-z0-9_-]+$/;

function isEphemeralFixtureDir(dirName) {
  return typeof dirName === 'string' && EPHEMERAL_FIXTURE_DIR_RE.test(dirName);
}

function cleanGitEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('GIT_')) env[k] = v;
  }
  return env;
}

function safeRealpath(targetPath) {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    /* error-ok: target may be pruned or not yet materialized on disk */
    return abs;
  }
}

/**
 * True when `dirPath` contains a `.git` file (linked git worktree marker) or a
 * `.git` directory (nested git repository/clone).
 */
function hasDotGitMarker(dirPath) {
  try {
    const stat = fs.lstatSync(path.join(dirPath, '.git'));
    return stat.isFile() || stat.isDirectory();
  } catch {
    /* error-ok: missing or unreadable .git entry means not a git marker */
    return false;
  }
}

/**
 * Returns sorted, normalized absolute paths of all git worktrees registered in
 * `git worktree list --porcelain` that are strictly nested inside `repoRoot`.
 * Never excludes `repoRoot` itself. Gracefully returns `[]` when `git` is
 * unavailable or `repoRoot` is not inside a git repository.
 */
function getRegisteredWorktreePaths(repoRoot) {
  const absRoot = path.resolve(repoRoot);
  if (!fs.existsSync(absRoot)) return [];
  const realRoot = safeRealpath(absRoot);
  let output;
  try {
    output = execFileSync(
      'git',
      ['-c', 'core.fsmonitor=false', 'worktree', 'list', '--porcelain'],
      {
        cwd: absRoot,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: 30000,
        env: cleanGitEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
  } catch {
    /* error-ok: git unavailable or repoRoot is not a git repository */
    return [];
  }
  const nested = new Set();
  const prefix = realRoot + path.sep;
  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine.startsWith('worktree ')) continue;
    const wt = rawLine.slice('worktree '.length).trim();
    if (!wt) continue;
    const normWt = safeRealpath(wt);
    if (normWt !== realRoot && normWt.startsWith(prefix)) {
      nested.add(normWt);
    }
  }
  return [...nested].sort();
}

/**
 * True when `candidatePath` equals or lies inside any path in `worktreePaths`.
 * Enforces a path-separator boundary so `/repo/wt` never matches `/repo/wt-2`.
 */
function isInsideWorktree(candidatePath, worktreePaths) {
  if (!candidatePath || !Array.isArray(worktreePaths) || worktreePaths.length === 0) {
    return false;
  }
  const normCandidate = safeRealpath(candidatePath);
  for (const wt of worktreePaths) {
    if (!wt) continue;
    const normWt = safeRealpath(wt);
    if (normCandidate === normWt || normCandidate.startsWith(normWt + path.sep)) {
      return true;
    }
  }
  return false;
}

function matchesExt(fileName, exts) {
  if (!exts) return true;
  if (exts instanceof RegExp) return exts.test(fileName);
  return exts.has(path.extname(fileName));
}

function buildSkipSet(skipDirs) {
  const skip = new Set(DEFAULT_SKIP_DIRS);
  if (skipDirs) {
    for (const dir of skipDirs) skip.add(dir);
  }
  return skip;
}

/**
 * Walks `repoRoot` (or `options.under`), skipping standard build/dependency
 * directories plus any registered or `.git`-marked nested worktrees. Never
 * skips `repoRoot` itself (even when `repoRoot` is a linked worktree).
 */
function walkRepoFiles(repoRoot, options = {}) {
  const realRoot = safeRealpath(repoRoot);
  const startDir = options.under ? path.resolve(realRoot, options.under) : realRoot;
  if (!fs.existsSync(startDir)) return [];

  const skipDirs = buildSkipSet(options.skipDirs);
  const worktreePaths = Array.isArray(options.worktreePaths)
    ? options.worktreePaths.map(safeRealpath)
    : getRegisteredWorktreePaths(realRoot);
  const includeSymlinks = Boolean(options.includeSymlinks);
  const out = [];

  const visit = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      /* error-ok: unreadable directory during walk */
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name) || isEphemeralFixtureDir(entry.name)) continue;
        if (isInsideWorktree(full, worktreePaths) || hasDotGitMarker(full)) continue;
        visit(full);
      } else if (entry.isFile() || (includeSymlinks && entry.isSymbolicLink())) {
        if (!matchesExt(entry.name, options.exts)) continue;
        const rel = path.relative(realRoot, full).split(path.sep).join('/');
        if (options.filter && !options.filter(rel, full)) continue;
        out.push(options.relative ? rel : full);
      }
    }
  };

  visit(startDir);
  return out.sort();
}

module.exports = {
  DEFAULT_SKIP_DIRS,
  EPHEMERAL_FIXTURE_DIR_RE,
  getRegisteredWorktreePaths,
  hasDotGitMarker,
  isEphemeralFixtureDir,
  isInsideWorktree,
  walkRepoFiles,
};
