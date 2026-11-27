/**
 * The repo root, resolved separately from the scan path (issue #19547).
 *
 * A scan may be pointed at a subdirectory (`src/lib/engine`). The scan path
 * decides which FILES a module reads; the repo root decides where
 * repo-level facts live (.gitignore, .env.example, LICENSE) and where the
 * `.gatetest/` artifact tree goes. One definition, imported (Doctrine 4).
 *
 * Root = the nearest ancestor (starting at the path itself) holding a `.git`
 * entry, file or directory (worktrees and submodules use a file). No `.git`
 * anywhere above means the scan path is the root, as before.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * The walk never reaches the user's home directory or anything above it: a
 * dotfiles repo at `~/.git` must not become the root of every scan beneath it.
 * A scan path outside home is bounded by the filesystem root only.
 *
 * @param {string} scanPath
 * @param {{ home?: string }} [opts] `home` is injectable for tests
 * @returns {string} absolute repo root, or the resolved scan path when none
 */
function findRepoRoot(scanPath, opts = {}) {
  const start = path.resolve(scanPath || process.cwd());
  const homeRaw = opts.home !== undefined ? opts.home : os.homedir();
  const home = homeRaw ? path.resolve(homeRaw) : null;
  let dir = start;
  for (;;) {
    // Reaching home (or the root) without a .git below it: the scan path is the root.
    if (home && dir === home) return start;
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

const _ownRepoCache = new Map();

/**
 * True only when `scanPath` sits inside GateTest's own repository (package
 * `@gatetest/cli` with `src/modules/fake-fix-detector.js`). Scopes self-scan
 * pattern-file exclusions so customer repositories with `src/modules/` or
 * `src/core/` (e.g. NestJS, Angular) are never silently skipped.
 */
function isOwnGateTestRepo(scanPath) {
  const root = findRepoRoot(scanPath);
  if (_ownRepoCache.has(root)) return _ownRepoCache.get(root);
  let own = false;
  try {
    const pkgPath = path.join(root, 'package.json');
    if (fs.existsSync(pkgPath) && fs.existsSync(path.join(root, 'src', 'modules', 'fake-fix-detector.js'))) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      own = Boolean(pkg && pkg.name === '@gatetest/cli');
    }
  } catch { // error-ok — unreadable package.json is not GateTest's own repo
    own = false;
  }
  _ownRepoCache.set(root, own);
  return own;
}

module.exports = { findRepoRoot, isOwnGateTestRepo };
