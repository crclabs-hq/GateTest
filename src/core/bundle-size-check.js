'use strict';

/**
 * Bundle size analysis for non-Next.js build output directories (`dist`,
 * `build`, `out`, `.next`, `public`), with fail-closed detection of Node.js
 * CLI packages whose build output is not a browser bundle.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const DIST_DIRS = ['dist', 'build', 'out', '.next', 'public'];

/**
 * True only when `distDir` is a Node.js CLI build output rather than a
 * browser bundle: `distDir` is canonically contained within `projectRoot`,
 * contains zero symlinks and zero `.html`/`.htm`/`.css` files, AND
 * `package.json` at `projectRoot` declares at least one `bin` path whose
 * canonical realpath resolves to a file inside `distDir`. Fails closed
 * (`false`) on invalid arguments, missing or malformed `package.json`,
 * path-traversal or symlink-escaping entries, unreadable directories, or any
 * symlink/HTML/CSS asset anywhere in `distDir`.
 */
function isNodeCliOutputDir(projectRoot, dirName, distDir, _jsFiles, cssFiles) {
  if (
    typeof projectRoot !== 'string' || !projectRoot
    || typeof dirName !== 'string' || !dirName
    || typeof distDir !== 'string' || !distDir
    || (Array.isArray(cssFiles) && cssFiles.length > 0)
  ) {
    return false;
  }

  const pkgPath = path.join(projectRoot, 'package.json');
  let realProjectRoot;
  let realDistDir;
  let pkg;
  try {
    realProjectRoot = fs.realpathSync(projectRoot);
    realDistDir = fs.realpathSync(distDir);
    if (!realDistDir.startsWith(realProjectRoot + path.sep)) return false;

    const realPkgPath = fs.realpathSync(pkgPath);
    if (!realPkgPath.startsWith(realProjectRoot + path.sep)) return false;

    pkg = JSON.parse(fs.readFileSync(realPkgPath, 'utf-8'));
  } catch {
    return false;
  }
  if (!pkg || typeof pkg !== 'object' || pkg.bin == null) return false;

  const rawBins = typeof pkg.bin === 'string'
    ? [pkg.bin]
    : (typeof pkg.bin === 'object' && !Array.isArray(pkg.bin) ? Object.values(pkg.bin) : []);

  const prefix = `${dirName}/`;
  let hasBinInDistDir = false;

  for (const entry of rawBins) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim().replace(/\\/g, '/');
    if (!trimmed || trimmed.startsWith('/') || path.isAbsolute(trimmed)) continue;
    const normalized = path.posix.normalize(trimmed);
    if (!normalized.startsWith(prefix) || normalized.length <= prefix.length) continue;

    const resolvedTarget = path.resolve(realProjectRoot, normalized);
    if (!resolvedTarget.startsWith(realDistDir + path.sep)) continue;

    try {
      const realTarget = fs.realpathSync(resolvedTarget);
      if (!realTarget.startsWith(realDistDir + path.sep)) continue;
      const stat = fs.statSync(realTarget, { throwIfNoEntry: false });
      if (stat && stat.isFile()) {
        hasBinInDistDir = true;
        break;
      }
    } catch {
      continue;
    }
  }

  if (!hasBinInDistDir) return false;

  // Walk canonical distDir directly so incremental diff filters or file-size
  // limits cannot hide an existing HTML/CSS browser asset. Fail closed on any
  // symlink or unreadable directory.
  const stack = [realDistDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) return false;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        stack.push(path.join(current, entry.name));
      } else {
        const ext = path.extname(entry.name).toLowerCase();
        if (ext === '.html' || ext === '.htm' || ext === '.css') return false;
      }
    }
  }

  return true;
}

function checkBundleSize({ projectRoot, thresholds, perfConfig, result, collectFiles }) {
  let distDir = null;
  let distDirName = null;

  for (const dir of DIST_DIRS) {
    const fullPath = path.join(projectRoot, dir);
    if (fs.existsSync(fullPath)) {
      distDir = fullPath;
      distDirName = dir;
      break;
    }
  }

  if (!distDir) {
    result.addCheck('perf:bundle-size', true, { message: 'No build output directory found — skipping bundle check' });
    return;
  }

  const jsFiles = collectFiles(distDir, ['.js']);
  const cssFiles = collectFiles(distDir, ['.css']);

  if (isNodeCliOutputDir(projectRoot, distDirName, distDir, jsFiles, cssFiles)) {
    result.addCheck('perf:bundle-size', true, {
      message: `Build output in ${distDirName}/ is a Node.js CLI package (package.json bin target) — browser JS bundle budget does not apply`,
    });
    return;
  }

  let totalJsSize = 0;
  let totalCssSize = 0;

  for (const file of jsFiles) {
    const content = fs.readFileSync(file);
    const gzipped = zlib.gzipSync(content);
    totalJsSize += gzipped.length;
  }

  for (const file of cssFiles) {
    const content = fs.readFileSync(file);
    const gzipped = zlib.gzipSync(content);
    totalCssSize += gzipped.length;
  }

  const budget = perfConfig.budget || {};
  const jsBudget = budget.js || thresholds.maxBundleSizeJs;
  const cssBudget = budget.css || thresholds.maxBundleSizeCss;

  if (totalJsSize > jsBudget) {
    result.addCheck('perf:bundle-js', false, {
      expected: `<= ${(jsBudget / 1024).toFixed(0)}KB gzipped`,
      actual: `${(totalJsSize / 1024).toFixed(1)}KB gzipped`,
      message: 'JavaScript bundle exceeds budget',
      suggestion: 'Analyze bundle with "npx webpack-bundle-analyzer" and remove unused code',
    });
  } else {
    result.addCheck('perf:bundle-js', true, {
      message: `JS bundle: ${(totalJsSize / 1024).toFixed(1)}KB / ${(jsBudget / 1024).toFixed(0)}KB gzipped`,
    });
  }

  if (totalCssSize > cssBudget) {
    result.addCheck('perf:bundle-css', false, {
      expected: `<= ${(cssBudget / 1024).toFixed(0)}KB gzipped`,
      actual: `${(totalCssSize / 1024).toFixed(1)}KB gzipped`,
      message: 'CSS bundle exceeds budget',
      suggestion: 'Remove unused CSS with PurgeCSS or tree-shaking',
    });
  } else {
    result.addCheck('perf:bundle-css', true, {
      message: `CSS bundle: ${(totalCssSize / 1024).toFixed(1)}KB / ${(cssBudget / 1024).toFixed(0)}KB gzipped`,
    });
  }
}

module.exports = { isNodeCliOutputDir, checkBundleSize };
