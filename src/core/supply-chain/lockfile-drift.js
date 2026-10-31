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

const BLOCKS = ['dependencies', 'devDependencies', 'optionalDependencies'];
const REGISTRY_SPEC = /^(?:[\^~<>=v*xX0-9]|latest$|$)/;

function declaredDeps(pkg) {
  const out = new Map();
  for (const b of BLOCKS) {
    for (const [name, spec] of Object.entries(pkg[b] || {})) {
      if (typeof spec === 'string' && REGISTRY_SPEC.test(spec.trim()) && !out.has(name)) out.set(name, spec.trim());
    }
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
  let lock;
  try { lock = JSON.parse(lockText); } catch { return { notChecked: 'package-lock.json is not valid JSON' }; }
  const declared = declaredDeps(pkg);
  const findings = [];
  const packages = lock.packages;
  const v1 = !packages && lock.dependencies;
  if (!packages && !v1) return { notChecked: 'package-lock.json has no packages table' };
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
  const keys = new Set();
  for (const line of lockText.split(/\r?\n/)) {
    if (!line || line[0] === ' ' || line[0] === '#' || !line.endsWith(':')) continue;
    for (const part of line.slice(0, -1).split(',')) keys.add(part.trim().replace(/^"|"$/g, '').replace('@npm:', '@'));
  }
  if (keys.size === 0) return { notChecked: 'yarn.lock has no recognisable entries' };
  const findings = [];
  for (const [name, spec] of declaredDeps(pkg)) {
    if (!keys.has(`${name}@${spec}`)) findings.push({ kind: 'missing', name, spec });
  }
  return findings;
}

/** pnpm-lock.yaml (v6+ importer layout): the recorded specifier must equal package.json's. */
function pnpmLockDrift(pkg, lockText) {
  const specs = new Map();
  const lines = lockText.split(/\r?\n/);
  const hasImporters = lines.some((l) => /^importers:/.test(l));
  let inRoot = !hasImporters;
  let cur = null;
  for (const l of lines) {
    if (/^importers:/.test(l)) inRoot = false;
    if (/^ {2}\.:\s*$/.test(l)) { inRoot = true; continue; }
    if (/^ {2}\S/.test(l) && !/^ {2}\.:/.test(l) && hasImporters) inRoot = false;
    if (!inRoot) continue;
    const name = /^\s+['"]?([^\s'":]+(?:\/[^\s'":]+)?)['"]?:\s*$/.exec(l);
    const spec = /^\s+specifier:\s*['"]?([^'"\s]+)['"]?\s*$/.exec(l);
    if (name && !/^(dependencies|devDependencies|optionalDependencies|importers|specifier|version)$/.test(name[1])) cur = name[1];
    if (spec && cur) specs.set(cur, spec[1]);
  }
  if (specs.size === 0) return { notChecked: 'pnpm-lock.yaml layout not recognised (needs v6 or later)' };
  const findings = [];
  for (const [name, spec] of declaredDeps(pkg)) {
    if (!specs.has(name)) findings.push({ kind: 'missing', name, spec });
    else if (specs.get(name) !== spec) findings.push({ kind: 'mismatch', name, spec, detail: `package.json says "${spec}" but pnpm-lock.yaml recorded "${specs.get(name)}"` });
  }
  return findings;
}

module.exports = { npmLockDrift, yarnLockDrift, pnpmLockDrift, declaredDeps };
