'use strict';

/**
 * Canonical lockfile basename registry and size allowance shared by the CLI
 * engine (`src/core/`) and the hosted snapshot/tar reader (`website/app/lib/`).
 *
 * Pure JS with zero Node built-in imports so client-side bundles (via
 * `website/app/lib/snapshot-limits.js` -> `gate-verdict.js`) can import it safely.
 */

const LOCKFILE_NAMES = Object.freeze([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'poetry.lock',
  'uv.lock',
  'Pipfile.lock',
  'composer.lock',
  'Cargo.lock',
  'go.sum',
  'Gemfile.lock',
  'gradle.lockfile',
  'packages.lock.json',
  'flake.lock',
]);

const LOCKFILE_NAME_SET = new Set(LOCKFILE_NAMES);

/**
 * Default per-file byte cap for lockfiles in the hosted snapshot/tar reader
 * (16 MiB, matching `src/core/license-graph.js`). Ordinary non-lockfile files
 * remain capped at `DEFAULT_MAX_FILE_BYTES` (1 MiB).
 */
const DEFAULT_MAX_LOCKFILE_BYTES = 16 * 1024 * 1024;

/**
 * Return true iff `relPath`'s exact basename (after `/` or `\`) is a known lockfile.
 * Case-exact for standard lockfile names; returns false for non-strings, empty
 * strings, directory paths ending with a separator, or prefixed/suffixed names.
 */
function isLockfilePath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) return false;
  const lastSlash = Math.max(relPath.lastIndexOf('/'), relPath.lastIndexOf('\\'));
  const base = lastSlash === -1 ? relPath : relPath.slice(lastSlash + 1);
  return LOCKFILE_NAME_SET.has(base);
}

module.exports = {
  LOCKFILE_NAMES,
  isLockfilePath,
  DEFAULT_MAX_LOCKFILE_BYTES,
};
