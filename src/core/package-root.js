'use strict';

/**
 * Canonical package root resolver (`package-root.js`).
 *
 * Works identically whether loaded from `src/core/`, `src/`, `bin/`, or the
 * compiled `dist/` bundle by walking upward until `package.json` for
 * `@gatetest/cli` is found.
 */

const fs = require('node:fs');
const path = require('node:path');

function findPackageRoot(startDir) {
  let dir = path.resolve(startDir || __dirname);
  for (let i = 0; i < 6; i += 1) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (pkg && pkg.name === '@gatetest/cli') return dir;
      } catch (err) {
        void err; // error-ok: keep walking upward if an unrelated package.json is unreadable
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(__dirname, '..', '..');
}

const PACKAGE_ROOT = findPackageRoot(__dirname);

function isBundledDist(dir = __dirname) {
  return path.basename(path.resolve(dir)) === 'dist';
}

function resolvePackagePath(...segments) {
  return path.join(PACKAGE_ROOT, ...segments);
}

module.exports = {
  PACKAGE_ROOT,
  findPackageRoot,
  isBundledDist,
  resolvePackagePath,
};
