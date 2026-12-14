'use strict';
/**
 * unitTests environment helpers: (1) per-workspace "dependencies not installed"
 * detection, (2) an offline environment for the customer's own test script,
 * (3) classifying runner output that is the scan box, not the code.
 *
 * Why (holdout 2026-11-24, fastapi-template): root `"test": "bun run --filter
 * frontend test"` with nothing installed. The root declared no dependencies,
 * so the old guard let the script run; it fetched Playwright over the network
 * and died on `Cannot find package '@playwright/test'`, reported as a
 * blocking "Unit tests failed". That is the environment, not the code.
 */
const fs = require('fs');
const path = require('path');
const { isPassingTestLine } = require('../core/toolchain-signals');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return null; } // error-ok — an unreadable manifest is the syntax module's finding
}

function declaresDeps(pkg) {
  return !!pkg && (Object.keys(pkg.dependencies || {}).length + Object.keys(pkg.devDependencies || {}).length) > 0;
}

/** Workspace patterns from package.json `workspaces` (array or {packages}) and pnpm-workspace.yaml. */
function workspacePatterns(root, pkg) {
  const ws = pkg && pkg.workspaces;
  const patterns = Array.isArray(ws) ? [...ws] : (ws && Array.isArray(ws.packages) ? [...ws.packages] : []);
  try {
    const yaml = fs.readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf-8');
    for (const m of yaml.matchAll(/^\s*-\s*['"]?([^'"#\n]+?)['"]?\s*(?:#.*)?$/gm)) patterns.push(m[1]);
  } catch { /* error-ok — no pnpm-workspace.yaml is the normal case */ }
  return patterns.filter((p) => typeof p === 'string' && !p.startsWith('!'));
}

/** Expand `dir`, `dir/*` and `dir/**` patterns to existing package directories (one level; no glob engine needed). */
function workspaceDirs(root, patterns) {
  const dirs = new Set();
  for (const raw of patterns) {
    const p = raw.replace(/^\.\//, '').replace(/\/+$/, '');
    const m = /^(.*?)\/\*\*?$/.exec(p);
    const base = m ? m[1] : p;
    if (/[*?{[]/.test(base)) continue; // an exotic glob: not guessed at
    const abs = path.join(root, base);
    if (m) {
      let entries = [];
      try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { /* error-ok — pattern matches nothing */ }
      for (const e of entries) if (e.isDirectory() && e.name !== 'node_modules') dirs.add(path.join(abs, e.name));
    } else if (fs.existsSync(path.join(abs, 'package.json'))) dirs.add(abs);
  }
  return [...dirs].filter((d) => fs.existsSync(path.join(d, 'package.json')));
}

/**
 * True when the test command cannot start because installed dependencies are
 * missing: the root declares deps with no node_modules, OR the repo is a
 * bun/pnpm/yarn/npm workspace whose members declare deps while the root has no
 * node_modules (hoisting puts them there), OR (pnpm, which links per package)
 * a member that declares deps has none of its own.
 * @param {string} projectRoot
 * @returns {{missing: boolean, reason: string}}
 */
function dependenciesMissing(projectRoot) {
  const pkg = readJson(path.join(projectRoot, 'package.json'));
  if (!pkg) return { missing: false, reason: '' };
  const rootInstalled = fs.existsSync(path.join(projectRoot, 'node_modules'));
  if (declaresDeps(pkg) && !rootInstalled) return { missing: true, reason: 'dependencies are not installed' };
  const members = workspaceDirs(projectRoot, workspacePatterns(projectRoot, pkg))
    .map((dir) => ({ dir, pkg: readJson(path.join(dir, 'package.json')) }))
    .filter((m) => declaresDeps(m.pkg));
  if (members.length === 0) return { missing: false, reason: '' };
  if (!rootInstalled) return { missing: true, reason: `workspace dependencies are not installed (${path.relative(projectRoot, members[0].dir) || '.'} and ${members.length - 1} more declare them, no node_modules)` };
  const perPackage = fs.existsSync(path.join(projectRoot, 'pnpm-workspace.yaml')) || fs.existsSync(path.join(projectRoot, 'pnpm-lock.yaml'));
  if (perPackage) {
    const bare = members.find((m) => !fs.existsSync(path.join(m.dir, 'node_modules')));
    if (bare) return { missing: true, reason: `workspace ${path.relative(projectRoot, bare.dir)} has no installed dependencies (pnpm links per package)` };
  }
  return { missing: false, reason: '' };
}

/**
 * The customer env with every package manager / language fetcher told to stay
 * offline. Enforced for npm, npx, pnpm, yarn (registry pointed at a name that
 * never resolves, which also stops `bunx`/`npx pkg@latest` fetching), bun's
 * registry, pip, Go and cargo. NOT enforced: a script that opens its own
 * sockets, shells to curl, or uses a proxy variable the customer's env carries
 * (there is no network namespace here). Deliberately not mutating the base.
 * @param {NodeJS.ProcessEnv} env
 */
function offlineEnv(env) {
  const dead = 'http://registry.invalid/'; // RFC 6761: never resolves, so a fetch fails fast
  return {
    ...env,
    npm_config_offline: 'true', NPM_CONFIG_OFFLINE: 'true',
    npm_config_registry: dead, NPM_CONFIG_REGISTRY: dead,
    npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false',
    BUN_CONFIG_REGISTRY: dead, YARN_NPM_REGISTRY_SERVER: dead, YARN_ENABLE_NETWORK: '0',
    PIP_NO_INDEX: '1', GOPROXY: 'off', CARGO_NET_OFFLINE: 'true',
  };
}

const MISSING_PKG_RE = /Cannot find (?:package|module) ['"]([^'"]+)['"]|ERR_MODULE_NOT_FOUND[^\n]*['"]([^'"]+)['"]/i;
const MISSING_BIN_RE = /command not found/i;
// A network error counts only when it names an install/registry step: a
// customer test that opens its own socket and fails is the customer's result.
const NETWORK_RE = /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|ETIMEDOUT|ECONNRESET|ENOTCACHED)\b|fetch failed|getaddrinfo|FailedToOpenSocket|ConnectionRefused|network is unreachable|offline mode/i;
const INSTALL_STEP_RE = /registry|npm (?:ERR|error)|\bnpx\b|\bbunx\b|bun (?:install|add)|pnpm|yarn|tarball|\.tgz|packument|ENOTCACHED/i;
// Output that shows a test actually ran and failed: never an environment signal.
const TEST_RAN_FAILED_RE = /AssertionError|^\s*not ok \d+|\(fail\)|--- FAIL:|\b\d+ failing\b|Tests:\s+[1-9]\d* failed|[✗✕]\s|FAIL\s+\S+\.(?:test|spec)\./m;

/** Package name of a bare specifier ('@a/b/deep' -> '@a/b'); null for relative, absolute or node: specifiers. */
function bareName(spec) {
  if (!spec || /^(?:\.|\/|node:|file:)/.test(spec)) return null;
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** Every manifest (root + workspaces) as {dir, pkg}. */
function manifests(projectRoot) {
  const root = readJson(path.join(projectRoot, 'package.json'));
  if (!root) return [];
  const members = workspaceDirs(projectRoot, workspacePatterns(projectRoot, root))
    .map((dir) => ({ dir, pkg: readJson(path.join(dir, 'package.json')) })).filter((m) => m.pkg);
  return [{ dir: projectRoot, pkg: root }, ...members];
}

/** True only when `name` is DECLARED in a manifest and NOT installed anywhere it could resolve from. */
function declaredButNotInstalled(projectRoot, name) {
  const all = manifests(projectRoot);
  const declaredIn = all.filter(({ pkg }) => ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
    .some((k) => pkg[k] && Object.prototype.hasOwnProperty.call(pkg[k], name)));
  if (declaredIn.length === 0) return false; // undeclared import: the customer's defect
  const installedAt = (dir) => fs.existsSync(path.join(dir, 'node_modules', ...name.split('/')));
  return !declaredIn.some(({ dir }) => installedAt(dir) || installedAt(projectRoot));
}

/**
 * The first output line that shows the scan box, not the code, stopped the
 * run, WITH evidence: a package the manifest declares but nothing installed, a
 * missing binary, or a network error on an install/registry step. A bare
 * "Cannot find package" is not enough: an import of a package the project never
 * declared is the customer's defect, and output that shows a test ran and
 * failed is never an environment signal. Null otherwise.
 * @param {string} out
 * @param {string} [projectRoot]
 * @returns {string|null}
 */
function environmentFailureLine(out, projectRoot) {
  const text = String(out || '');
  if (TEST_RAN_FAILED_RE.test(text)) return null;
  const lines = text.split(/\r?\n/).filter((l) => !isPassingTestLine(l));
  for (const l of lines) {
    const m = MISSING_PKG_RE.exec(l);
    if (m) {
      const name = bareName(m[1] || m[2]);
      if (name && projectRoot && declaredButNotInstalled(projectRoot, name)) return l.trim().slice(0, 200);
      continue;
    }
    if (MISSING_BIN_RE.test(l)) return l.trim().slice(0, 200);
    if (NETWORK_RE.test(l) && INSTALL_STEP_RE.test(l)) return l.trim().slice(0, 200);
  }
  return null;
}

/**
 * The test-command time limit: `modules.unitTests.timeoutSeconds` when it is a
 * positive finite number, else `fallbackMs` (issue #25431: a 450 s suite was
 * always NOT CHECKED under the fixed 300 s limit).
 */
function unitTestTimeoutMs(config, fallbackMs) {
  const cfg = config && typeof config.getModuleConfig === 'function' ? config.getModuleConfig('unitTests') : null;
  const seconds = cfg ? cfg.timeoutSeconds : undefined;
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000);
  return fallbackMs;
}

module.exports = { dependenciesMissing, offlineEnv, environmentFailureLine, workspaceDirs, workspacePatterns, unitTestTimeoutMs };
