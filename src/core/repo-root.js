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

module.exports = { findRepoRoot };
