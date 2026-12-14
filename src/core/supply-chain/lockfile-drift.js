/**
 * Lockfile drift - package.json against its lockfile. Pure functions over text,
 * so the module only reads files. Three states per lockfile: findings (drift),
 * [] (in sync) and { notChecked } (a format or spec we cannot judge).
 *
 *   mismatch  - the locked version does not satisfy the declared range, or the
 *               lockfile's recorded range differs from package.json (npm ci fails)
 *   missing   - declared in package.json, absent from the lockfile
 *   orphan    - in the lockfile, not reachable from package.json (npm v2/v3)
 */
'use strict';

const { satisfies } = require('./semver-lite');
const { parseLockfileTuples, extractNpmManifestTuples } = require('./tuples');

const BLOCKS = ['dependencies', 'devDependencies', 'optionalDependencies'];
const BLOCK_SET = new Set(BLOCKS);
const REGISTRY_SPEC = /^(?:[\^~<>=v*xX0-9]|latest$|$)/;

function declaredDeps(pkg) {
  const out = new Map();
  for (const t of extractNpmManifestTuples(pkg)) {
    if (!BLOCK_SET.has(t.block)) continue;
    const spec = String(t.version || '').trim();
    if (REGISTRY_SPEC.test(spec) && !out.has(t.name)) out.set(t.name, spec);
  }
  return out;
}

/** Resolve `name` as node does: nearest node_modules at or above `from` (a lock path). */
function resolveLockPath(packages, from, name) {
  let base = from;
  for (;;) {
    const cand = base ? `${base}/node_modules/${name}` : `node_modules/${name}`;
    if (packages[cand]) return cand;
    const i = base.lastIndexOf('/node_modules/');
    if (i === -1) {
      if (base === '') return null;
      base = '';
    } else {
      base = base.slice(0, i);
    }
  }
}

function npmOrphans(packages) {
  const seen = new Set();
  const queue = Object.keys(packages).filter((p) => !p.includes('node_modules/')); // root + workspaces
  while (queue.length) {
    const cur = queue.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    const info = packages[cur] || {};
    if (info.link && info.resolved && packages[info.resolved]) queue.push(info.resolved);
    for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const dep of Object.keys(info[k] || {})) {
        const r = resolveLockPath(packages, cur, dep);
        if (r) queue.push(r);
      }
    }
  }
  return Object.keys(packages).filter((p) => p.includes('node_modules/') && !seen.has(p) && !packages[p].link);
}

function npmLockDrift(pkg, lockText) {
  const parsed = parseLockfileTuples('package-lock.json', lockText);
  if (!parsed.ok) return { notChecked: parsed.notChecked };
  const lock = parsed.meta.lock;
  const declared = declaredDeps(pkg);
  const findings = [];
  const packages = lock.packages;
  const v1 = !packages && lock.dependencies;
  const root = (packages && packages['']) || null;
  for (const [name, spec] of declared) {
    const entry = packages ? packages[`node_modules/${name}`] : v1[name];
    if (!entry) { findings.push({ kind: 'missing', name, spec }); continue; }
    const locked = root && [...BLOCKS].map((b) => (root[b] || {})[name]).find((x) => x !== undefined);
    if (locked !== undefined && locked !== false && locked !== spec) {
      findings.push({ kind: 'mismatch', name, spec, detail: `package.json says "${spec}" but package-lock.json recorded "${locked}"` });
    } else if (entry.version && satisfies(entry.version, spec) === false) {
      findings.push({ kind: 'mismatch', name, spec, detail: `locked ${entry.version} does not satisfy "${spec}"` });
    }
  }
  if (packages) {
    for (const p of npmOrphans(packages)) findings.push({ kind: 'orphan', name: p.slice(p.lastIndexOf('node_modules/') + 13), spec: p });
  }
  return findings;
}

/** yarn.lock (classic and berry): every declared name@range must have a key. */
function yarnLockDrift(pkg, lockText) {
  const parsed = parseLockfileTuples('yarn.lock', lockText);
  if (!parsed.ok || parsed.meta.specifierKeys.size === 0) return { notChecked: parsed.ok ? 'yarn.lock has no recognisable entries' : parsed.notChecked };
  const keys = parsed.meta.specifierKeys;
  const findings = [];
  for (const [name, spec] of declaredDeps(pkg)) {
    if (!keys.has(`${name}@${spec}`)) findings.push({ kind: 'missing', name, spec });
  }
  return findings;
}

/** pnpm-lock.yaml (v6+ importer layout): the recorded specifier must equal package.json's. */
function pnpmLockDrift(pkg, lockText) {
  const parsed = parseLockfileTuples('pnpm-lock.yaml', lockText);
  if (!parsed.ok || parsed.meta.rootSpecifiers.size === 0) {
    return { notChecked: parsed.ok ? 'pnpm-lock.yaml layout not recognised (needs v6 or later)' : parsed.notChecked };
  }
  const specs = parsed.meta.rootSpecifiers;
  const findings = [];
  for (const [name, spec] of declaredDeps(pkg)) {
    if (!specs.has(name)) findings.push({ kind: 'missing', name, spec });
    else if (specs.get(name) !== spec) findings.push({ kind: 'mismatch', name, spec, detail: `package.json says "${spec}" but pnpm-lock.yaml recorded "${specs.get(name)}"` });
  }
  return findings;
}

module.exports = { npmLockDrift, yarnLockDrift, pnpmLockDrift, declaredDeps };
