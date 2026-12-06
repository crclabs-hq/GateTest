'use strict';

const { parsePnpmLock } = require('./pnpm-lock');
const { parseYarnLock } = require('./yarn-lock');
const { isTestPath } = require('../test-paths');

/**
 * Feed pnpm-lock.yaml and yarn.lock into the same dependency graph package-lock.json fills
 * (src/core/license-graph.js `makeGraphBuilder`): one node per `name@version` (npm purl), one edge per declared
 * dependency, `root` edges from the workspace manifests. A package is `dev` when no production root reaches it.
 */

const safeJson = (text) => { try { const j = JSON.parse(text); return j && typeof j === 'object' ? j : null; } catch { return null; } }; // error-ok: an unreadable manifest names no roots

/** Keys reachable from `starts` along `adj` (Map key -> iterable of keys). */
function reach(starts, adj) {
  const seen = new Set(starts.filter((k) => adj.has(k)));
  const stack = [...seen];
  while (stack.length > 0) {
    for (const n of adj.get(stack.pop()) || []) if (adj.has(n) && !seen.has(n)) { seen.add(n); stack.push(n); }
  }
  return seen;
}

/**
 * `nodes`: [{ key, name, version, deps: [key], installRel }]; `prod` / `dev`: root dependency keys.
 * Adds every node, marks dev-only ones, and links root to the roots the run includes.
 */
function emit(graph, nodes, roots, lockRel, includeDev) {
  const adj = new Map(nodes.map((n) => [n.key, n.deps]));
  const shipped = roots.prod.length + roots.dev.length + roots.tooling.length > 0 ? reach(roots.prod, adj) : new Set(adj.keys());
  const ref = new Map();
  const toolOnly = roots.tooling.length > 0 ? reach(roots.tooling, adj) : new Set();
  const used = reach(roots.dev, adj);
  for (const n of nodes) {
    ref.set(n.key, graph.addPkg('npm', n.name, n.version, lockRel, '', !shipped.has(n.key), n.installRel, n.integrity));
    if (toolOnly.has(n.key) && !shipped.has(n.key) && !used.has(n.key)) graph.nodes.get(ref.get(n.key)).tooling = true;
  }
  for (const n of nodes) for (const d of n.deps) graph.addEdge(ref.get(n.key), ref.get(d));
  for (const k of [...roots.prod, ...(includeDev ? [...roots.dev, ...roots.tooling] : [])]) graph.addEdge('root', ref.get(k));
  return nodes.length;
}

function parsePnpm(text, lockRel, graph, opts) {
  const lock = parsePnpmLock(text);
  if (!lock.ok) throw new Error(lock.reason);
  const nodes = lock.packages.map((p) => ({
    key: p.key, name: p.name, version: p.version, deps: p.deps, integrity: p.integrity,
    installRel: `node_modules/.pnpm/${p.name.replace('/', '+')}@${p.version}/node_modules/${p.name}`,
  }));
  const roots = { prod: lock.importers.flatMap((i) => i.prod), dev: lock.importers.flatMap((i) => i.dev), tooling: lock.importers.flatMap((i) => i.tooling) };
  return { appName: null, count: emit(graph, nodes, roots, lockRel, opts.includeDev !== false) };
}

/** Manifests at or under the lockfile's directory (workspace members included): `{ dependencies, devDependencies, ... }`. */
function manifestsUnder(byDir, lockDir) {
  const prefix = lockDir === '.' ? '' : `${lockDir}/`;
  return [...byDir].filter(([d, f]) => f['package.json'] && (lockDir === '.' || d === lockDir || d.startsWith(prefix)))
    .map(([, f]) => safeJson(f['package.json'].content)).filter(Boolean);
}

function parseYarn(text, lockRel, graph, opts, manifests) {
  const lock = parseYarnLock(text);
  if (!lock.ok) throw new Error(lock.reason);
  const byDescriptor = new Map();
  for (const e of lock.entries) for (const d of e.descriptors) byDescriptor.set(d, `${e.name}@${e.version}`);
  const resolve = ({ name, range }) => byDescriptor.get(`${name}@${range}`) || byDescriptor.get(`${name}@npm:${range}`) || null;
  const byKey = new Map();
  for (const e of lock.entries) {
    const key = `${e.name}@${e.version}`;
    const deps = e.deps.map(resolve).filter(Boolean);
    const prior = byKey.get(key);
    if (prior) prior.deps = [...new Set([...prior.deps, ...deps])];
    else byKey.set(key, { key, name: e.name, version: e.version, deps });
  }
  const nodes = [...byKey.values()];
  const pairs = (obj) => Object.entries(obj && typeof obj === 'object' ? obj : {}).map(([name, range]) => ({ name, range: String(range) }));
  const prodPairs = [...manifests.flatMap((m) => [...pairs(m.dependencies), ...pairs(m.optionalDependencies)]), ...lock.workspaces.flatMap((w) => w.deps)];
  const devPairs = manifests.flatMap((m) => pairs(m.devDependencies));
  const roots = { prod: prodPairs.map(resolve).filter(Boolean), dev: devPairs.map(resolve).filter(Boolean), tooling: [] };
  if (roots.prod.length + roots.dev.length === 0) { // no manifest to say what is a root: every unreferenced package is one
    const incoming = new Set(nodes.flatMap((n) => n.deps));
    roots.prod = nodes.filter((n) => !incoming.has(n.key)).map((n) => n.key);
  }
  return { appName: manifests[0] && typeof manifests[0].name === 'string' ? manifests[0].name : null, count: emit(graph, nodes, roots, lockRel, opts.includeDev !== false) };
}

function resolveNpmKey(pkgs, parentKey, depName, firstByName) {
  for (let prefix = parentKey; ;) {
    const cand = prefix ? `${prefix}/node_modules/${depName}` : `node_modules/${depName}`;
    if (pkgs[cand] && typeof pkgs[cand].version === 'string') return cand;
    if (!prefix) break;
    const idx = prefix.lastIndexOf('/node_modules/');
    prefix = idx >= 0 ? prefix.slice(0, idx) : '';
  }
  return firstByName.get(depName) || null;
}

/**
 * Workspace scope for npm lockfile v2/v3: collects shipped dependencies of non-test workspaces
 * (so they link to `root` with accurate hop paths) and identifies packages reachable only from
 * test/storybook workspaces or devDependencies (which npm leaves without `dev: true`).
 */
function npmWorkspaceScope(pkgs, pkgJson, firstByName) {
  const ws = Object.entries(pkgs).filter(([k, p]) => k && !k.includes('node_modules/') && p && !p.link);
  if (ws.length === 0) return { wsShippedKeys: [], testOnlyKeys: new Set() };
  const prodOf = (o) => Object.keys({ ...(o?.dependencies || {}), ...(o?.optionalDependencies || {}), ...(o?.peerDependencies || {}) });
  const devOf = (o) => Object.keys(o?.devDependencies || {});
  const shippedWs = ws.filter(([k]) => !isTestPath(k));
  const testWs = ws.filter(([k]) => isTestPath(k));
  const resolveAll = (parentKey, names) => names.map((d) => resolveNpmKey(pkgs, parentKey, d, firstByName)).filter(Boolean);
  const wsShippedKeys = shippedWs.flatMap(([k, p]) => resolveAll(k, prodOf(p)));
  if (testWs.length === 0) return { wsShippedKeys, testOnlyKeys: new Set() };
  const adj = new Map();
  for (const [k, p] of Object.entries(pkgs)) {
    if (k.includes('node_modules/') && p && !p.link && typeof p.version === 'string') {
      adj.set(k, resolveAll(k, prodOf(p)));
    }
  }
  const shippedSeeds = [...resolveAll('', prodOf(pkgs[''])), ...(pkgJson ? resolveAll('', prodOf(pkgJson)) : []), ...wsShippedKeys];
  const shipped = reach(shippedSeeds, adj);
  const testSeeds = [
    ...testWs.flatMap(([k, p]) => resolveAll(k, [...prodOf(p), ...devOf(p)])),
    ...shippedWs.flatMap(([k, p]) => resolveAll(k, devOf(p))),
    ...resolveAll('', devOf(pkgs[''])),
  ];
  const testOnlyKeys = new Set([...reach(testSeeds, adj)].filter((k) => !shipped.has(k)));
  return { wsShippedKeys, testOnlyKeys };
}

module.exports = { parsePnpm, parseYarn, manifestsUnder, resolveNpmKey, npmWorkspaceScope };
