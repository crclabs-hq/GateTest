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
const path = require('path');

/**
 * @param {string} scanPath
 * @returns {string} absolute repo root, or the resolved scan path when none
 */
function findRepoRoot(scanPath) {
  const start = path.resolve(scanPath || process.cwd());
  let dir = start;
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

module.exports = { findRepoRoot };
