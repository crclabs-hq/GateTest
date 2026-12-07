'use strict';

/**
 * GT-F.309 (KI 252): Offline ESLint binary resolver, CLI package-size budget
 * gate, and shell-free ESLint invocation builder. Never spawns `npx` or hits
 * the network; missing offline binaries return `NOT CHECKED`.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_PACKED_BUDGET_BYTES = 15 * 1024 * 1024;
const DEFAULT_UNPACKED_BUDGET_BYTES = 60 * 1024 * 1024;
const CLI_DEFAULT_ROOT = path.resolve(__dirname, '..', '..');

const FLAT_CONFIG_FILES = Object.freeze(['eslint.config.mjs', 'eslint.config.js', 'eslint.config.cjs', 'eslint.config.ts']);
const LEGACY_CONFIG_FILES = Object.freeze(['.eslintrc', '.eslintrc.js', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml', '.eslintrc.cjs']);
const DISALLOWED_RUNTIME_DEPS = Object.freeze([
  'playwright', 'playwright-core', '@playwright/test', 'puppeteer', 'puppeteer-core',
  'typescript', 'ts-node', 'jest', 'vitest', 'mocha', 'webpack', 'cypress', 'storybook', '@storybook/react',
]);

const isRegularFile = (p) => typeof p === 'string' && p.length > 0 && (() => { try { return fs.statSync(p).isFile(); } catch { return false; } })();
const realPathSafe = (p) => (typeof p === 'string' && p.length > 0 ? (() => { try { return fs.realpathSync(p); } catch { return null; } })() : null);
const isInsideRoot = (cand, root) => { const rel = path.relative(root, cand); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };

function validateOverridePath(overridePath, allowedRoots) {
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) return null;
  const candidateReal = realPathSafe(overridePath);
  if (!candidateReal || !isRegularFile(candidateReal)) return null;
  for (const root of allowedRoots) {
    const rootReal = realPathSafe(root);
    if (rootReal && isInsideRoot(candidateReal, rootReal)) return candidateReal;
  }
  return null;
}

function resolveBinFromPackageJson(pkgJsonPath) {
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    const pkgDir = path.dirname(pkgJsonPath);
    const rel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin && pkg.bin.eslint;
    if (typeof rel !== 'string' || rel.length === 0) return null;
    const candidate = path.resolve(pkgDir, rel);
    const pkgDirReal = realPathSafe(pkgDir);
    const binReal = realPathSafe(candidate);
    if (!pkgDirReal || !binReal || !isInsideRoot(binReal, pkgDirReal)) return null;
    return isRegularFile(binReal) ? candidate : null;
  } catch { return null; }
}

function resolveTargetRepoEslint(targetDir, platform) {
  if (typeof targetDir !== 'string' || targetDir.length === 0) return null;
  const root = path.resolve(targetDir);
  const binShim = path.join(root, 'node_modules', '.bin', platform === 'win32' ? 'eslint.cmd' : 'eslint');
  const jsEntry = path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js');
  const candidates = platform === 'win32' ? [jsEntry, binShim] : [binShim, jsEntry];
  for (const candidate of candidates) {
    if (!isRegularFile(candidate)) continue;
    const resolved = realPathSafe(candidate) || candidate;
    return { binaryPath: candidate, isJsEntrypoint: resolved.endsWith('.js') };
  }
  return null;
}

function resolveBundledEslint(options) {
  if (options.allowBundledFallback === false || options.cliRoot === null) return null;
  const hasExplicitRoot = typeof options.cliRoot === 'string' && options.cliRoot.length > 0;
  const cliRoot = path.resolve(hasExplicitRoot ? options.cliRoot : CLI_DEFAULT_ROOT);
  const direct = path.join(cliRoot, 'node_modules', 'eslint', 'bin', 'eslint.js');
  if (isRegularFile(direct)) return { binaryPath: direct, isJsEntrypoint: true };
  try {
    const pkgPath = require.resolve('eslint/package.json', { paths: [cliRoot] });
    if (hasExplicitRoot && options.allowHoistedResolution !== true) {
      const rootReal = realPathSafe(cliRoot);
      const pkgReal = realPathSafe(pkgPath);
      if (!rootReal || !pkgReal || !isInsideRoot(pkgReal, rootReal)) return null;
    }
    const binPath = resolveBinFromPackageJson(pkgPath);
    if (binPath) return { binaryPath: binPath, isJsEntrypoint: binPath.endsWith('.js') };
  } catch { return null; }
  return null;
}

function makeResolved(source, entry) {
  return {
    ok: true, status: 'RESOLVED', source, binaryPath: entry.binaryPath,
    isJsEntrypoint: entry.isJsEntrypoint, networkAttempted: false, reason: null,
  };
}

function resolveOfflineEslintBinary(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const targetDir = opts.targetDir || opts.projectRoot || null;
  const fromTarget = resolveTargetRepoEslint(targetDir, opts.platform || process.platform);
  if (fromTarget) return makeResolved('target_repo', fromTarget);

  const fromBundled = resolveBundledEslint(opts);
  if (fromBundled) return makeResolved('cli_bundled', fromBundled);

  let overrideRejected = false;
  if (typeof opts.overridePath === 'string' && opts.overridePath.length > 0) {
    const roots = Array.isArray(opts.allowedRoots)
      ? opts.allowedRoots
      : [targetDir, typeof opts.cliRoot === 'string' ? opts.cliRoot : null].filter(Boolean);
    const validated = validateOverridePath(opts.overridePath, roots);
    if (validated) return makeResolved('override', { binaryPath: validated, isJsEntrypoint: validated.endsWith('.js') });
    overrideRejected = true;
  }

  return {
    ok: false, status: 'NOT CHECKED', reason: 'eslint_unavailable_offline',
    source: null, binaryPath: null, isJsEntrypoint: false, networkAttempted: false,
    ...(overrideRejected ? { overrideRejected: true } : {}),
  };
}

function detectEslintSection(manifest) {
  const sections = ['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies'];
  const present = sections.filter((s) => manifest[s] && typeof manifest[s] === 'object' && Object.hasOwn(manifest[s], 'eslint'));
  return { primary: present[0] || 'none', present };
}

function checkByteBudgets(packedBytes, budgetBytes, unpackedBytes, unpackedBudgetBytes, violations) {
  const isPos = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0;
  const isNonNeg = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (!isPos(budgetBytes)) violations.push({ code: 'invalid_budget_bytes', message: 'packed budget must be a positive finite number' });
  if (!isNonNeg(packedBytes)) violations.push({ code: 'invalid_tarball_bytes', message: 'tarballBytes must be a non-negative finite number' });
  else if (isPos(budgetBytes) && packedBytes > budgetBytes) {
    violations.push({ code: 'tarball_budget_exceeded', message: `packed tarball ${packedBytes} exceeds budget ${budgetBytes}` });
  }
  if (unpackedBytes === null) return;
  if (!isNonNeg(unpackedBytes)) violations.push({ code: 'invalid_unpacked_bytes', message: 'unpackedBytes must be a non-negative finite number' });
  else if (!isPos(unpackedBudgetBytes)) violations.push({ code: 'invalid_unpacked_budget_bytes', message: 'unpacked budget must be a positive finite number' });
  else if (unpackedBytes > unpackedBudgetBytes) {
    violations.push({ code: 'unpacked_budget_exceeded', message: `unpacked size ${unpackedBytes} exceeds budget ${unpackedBudgetBytes}` });
  }
}

function evaluateCliPackageSizeBudget(pkgManifest, tarballBytes, limits = {}) {
  const opts = limits && typeof limits === 'object' ? limits : {};
  const budgetBytes = opts.maxPackedBytes ?? opts.budgetBytes ?? DEFAULT_PACKED_BUDGET_BYTES;
  const unpackedBudgetBytes = opts.maxUnpackedBytes ?? DEFAULT_UNPACKED_BUDGET_BYTES;
  const packedBytes = tarballBytes && typeof tarballBytes === 'object' ? tarballBytes.packed : tarballBytes;
  const unpackedBytes = tarballBytes && typeof tarballBytes === 'object' ? (tarballBytes.unpacked ?? null) : (opts.unpackedBytes ?? null);
  const violations = [];

  if (!pkgManifest || typeof pkgManifest !== 'object' || Array.isArray(pkgManifest)) {
    violations.push({ code: 'invalid_manifest', message: 'package.json manifest must be an object' });
    return { ok: false, status: 'BLOCKED', eslintSection: 'none', tarballBytes: null, budgetBytes, unpackedBytes, unpackedBudgetBytes, violations };
  }

  const { primary: eslintSection, present } = detectEslintSection(pkgManifest);
  if (present.includes('dependencies') && present.includes('devDependencies')) {
    violations.push({ code: 'duplicate_eslint_declaration', message: 'eslint declared in both dependencies and devDependencies' });
  }
  if (opts.requireEslintInDependencies === true && eslintSection !== 'dependencies') {
    violations.push({ code: 'eslint_not_in_dependencies', message: `eslint must be in dependencies (found in ${eslintSection})` });
  }
  checkByteBudgets(packedBytes, budgetBytes, unpackedBytes, unpackedBudgetBytes, violations);

  const disallowed = new Set([...DISALLOWED_RUNTIME_DEPS, ...(Array.isArray(opts.disallowedDependencies) ? opts.disallowedDependencies : [])]);
  const runtimeDeps = pkgManifest.dependencies && typeof pkgManifest.dependencies === 'object' ? Object.keys(pkgManifest.dependencies) : [];
  for (const dep of runtimeDeps) {
    if (disallowed.has(dep)) violations.push({ code: 'disallowed_runtime_dependency', package: dep, message: `heavy dev-only package "${dep}" must not be in CLI dependencies` });
  }

  return {
    ok: violations.length === 0, status: violations.length === 0 ? 'PASSED' : 'BLOCKED',
    eslintSection, tarballBytes: typeof packedBytes === 'number' && Number.isFinite(packedBytes) ? packedBytes : null,
    budgetBytes, unpackedBytes, unpackedBudgetBytes, violations,
  };
}

function detectRepoEslintConfig(cwd) {
  const findFirst = (names) => names.map((n) => path.join(cwd, n)).find((p) => isRegularFile(p)) || null;
  return { flatPath: findFirst(FLAT_CONFIG_FILES), legacyPath: findFirst(LEGACY_CONFIG_FILES) };
}

function readJsonSafe(filePath) {
  if (!isRegularFile(filePath)) return null;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (err) { return err ? null : null; }
}

function readDeclaredEslintRange(cwd) {
  const pkg = readJsonSafe(path.join(cwd, 'package.json'));
  for (const sec of ['devDependencies', 'dependencies', 'peerDependencies', 'optionalDependencies']) {
    if (pkg && pkg[sec] && typeof pkg[sec].eslint === 'string' && pkg[sec].eslint.trim()) return pkg[sec].eslint.trim();
  }
  return null;
}

function readEslintPackageVersion(binaryPath) {
  let dir = path.dirname(realPathSafe(binaryPath) || binaryPath);
  for (let i = 0; i < 4; i += 1) {
    const pkg = readJsonSafe(path.join(dir, 'package.json'));
    if (pkg && pkg.name === 'eslint' && typeof pkg.version === 'string') return pkg.version.trim();
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function comparatorAllowsMajor(token, major) {
  if (/^[*xX]/.test(token)) return true;
  const m = /^(>=|<=|>|<|\^|~|=)?v?(\d+)(?:\.(\d+|[*xX]))?(?:\.(\d+|[*xX]))?/.exec(token);
  if (!m) return true;
  const [op, n] = [m[1] || '=', Number(m[2])];
  const hasMinor = Boolean(m[3] && !/[*xX]/.test(m[3]));
  const sub = (m[3] && m[3] !== '0' && !/[*xX]/.test(m[3])) || (m[4] && m[4] !== '0' && !/[*xX]/.test(m[4]));
  if (op === '>=') return major >= n;
  if (op === '>') return hasMinor ? major >= n : major > n;
  if (op === '<=') return major <= n;
  if (op === '<') return sub ? major <= n : major < n;
  return major === n;
}

function rangeAllowsMajor(range, major) {
  const trimmed = typeof range === 'string' ? range.trim() : '';
  if (!trimmed || /^[*xX]$|^(?:latest|next|canary|file:|workspace:|git|http|npm:)/i.test(trimmed)) return true;
  return trimmed.split(/\s*\|\|\s*/).some((branch) => {
    const normalized = branch.trim().replace(/(>=|<=|>|<|\^|~|=)\s+/g, '$1');
    const hyp = /^v?(\d+)(?:\.[\d*xX]+)*\s+-\s+v?(\d+)/.exec(normalized);
    return hyp ? (major >= Number(hyp[1]) && major <= Number(hyp[2])) : normalized.split(/\s+/).filter(Boolean).every((tok) => comparatorAllowsMajor(tok, major));
  });
}

function checkBundledEslintVersionCompat(cwd, binaryPath) {
  const pinnedRange = readDeclaredEslintRange(cwd);
  const bundledVersion = pinnedRange ? readEslintPackageVersion(binaryPath) : null;
  const m = bundledVersion && /^(\d+)/.exec(bundledVersion);
  return (!m || rangeAllowsMajor(pinnedRange, Number(m[1]))) ? null : { pinnedRange, bundledVersion, detail: `project pins eslint ${pinnedRange}, bundled fallback is ${bundledVersion}` };
}

function normalizeTargetFiles(files) {
  const list = files === undefined || files === null ? ['.'] : files;
  if (!Array.isArray(list)) return { error: 'invalid_file_argument' };
  if (list.length === 0) return { error: 'no_files_provided' };
  for (const entry of list) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.includes('\0') || entry.startsWith('-')) {
      return { error: 'invalid_file_argument' };
    }
  }
  return { files: list };
}

function buildConfigArgs(cwd, useFlatConfig, detected, opts) {
  if (useFlatConfig) {
    if (opts.noConfigLookup === true) return ['--no-config-lookup'];
    if (opts.configPath) return ['--config', path.resolve(cwd, opts.configPath)];
    return detected.flatPath ? ['--config', detected.flatPath] : ['--no-config-lookup'];
  }
  const args = ['--no-eslintrc'];
  if (opts.configPath) args.push('--config', path.resolve(cwd, opts.configPath));
  else if (detected.legacyPath) args.push('--config', detected.legacyPath);
  return args;
}

function buildOfflineEslintInvocation(targetDir, files, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const fail = (status, reason, cwd = null, extra = {}) => (
    { ok: false, status, reason, networkAttempted: false, command: null, args: null, cwd, env: null, ...extra }
  );
  if (typeof targetDir !== 'string' || targetDir.length === 0) return fail('NOT CHECKED', 'invalid_target_dir');
  const cwd = path.resolve(targetDir);
  const resolved = resolveOfflineEslintBinary({ ...opts, targetDir: cwd });
  if (!resolved.ok) return fail('NOT CHECKED', resolved.reason, null, resolved.overrideRejected ? { overrideRejected: true } : {});
  if (resolved.source === 'cli_bundled') {
    const mismatch = checkBundledEslintVersionCompat(cwd, resolved.binaryPath);
    if (mismatch) return fail('NOT CHECKED', 'eslint_major_version_mismatch', cwd, mismatch);
  }
  const normalized = normalizeTargetFiles(files);
  if (normalized.error) return fail(normalized.error === 'no_files_provided' ? 'NOT CHECKED' : 'BLOCKED', normalized.error, cwd);

  const detected = detectRepoEslintConfig(cwd);
  const useFlatConfig = typeof opts.useFlatConfig === 'boolean'
    ? opts.useFlatConfig
    : (opts.configMode === 'flat' ? true : (opts.configMode === 'legacy' ? false : (detected.flatPath ? true : !detected.legacyPath)));

  const eslintArgs = ['--format', typeof opts.format === 'string' && opts.format ? opts.format : 'json', ...buildConfigArgs(cwd, useFlatConfig, detected, opts)];
  for (const pat of Array.isArray(opts.ignorePatterns) ? opts.ignorePatterns : []) {
    if (typeof pat === 'string' && pat.length > 0 && !pat.includes('\0')) eslintArgs.push('--ignore-pattern', pat);
  }
  if (typeof opts.cacheLocation === 'string' && opts.cacheLocation.length > 0) {
    eslintArgs.push('--cache', '--cache-strategy', 'content', '--cache-location', path.resolve(cwd, opts.cacheLocation));
  }
  eslintArgs.push('--', ...normalized.files);

  const command = resolved.isJsEntrypoint ? (opts.nodePath || process.execPath) : resolved.binaryPath;
  const args = resolved.isJsEntrypoint ? [resolved.binaryPath, ...eslintArgs] : eslintArgs;
  const baseEnv = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const childEnv = { ...baseEnv, ESLINT_USE_FLAT_CONFIG: useFlatConfig ? 'true' : 'false', npm_config_offline: 'true' };

  return {
    ok: true, status: 'READY', source: resolved.source, binaryPath: resolved.binaryPath,
    networkAttempted: false, shell: false, configMode: useFlatConfig ? 'flat' : 'legacy',
    command, args, cwd, env: childEnv,
  };
}

module.exports = {
  DEFAULT_PACKED_BUDGET_BYTES, DEFAULT_UNPACKED_BUDGET_BYTES, DISALLOWED_RUNTIME_DEPS,
  FLAT_CONFIG_FILES, LEGACY_CONFIG_FILES,
  resolveOfflineEslintBinary, evaluateCliPackageSizeBudget, buildOfflineEslintInvocation,
};
