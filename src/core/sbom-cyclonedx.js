'use strict';
/**
 * CycloneDX 1.6 SBOM from the project's root lockfiles, offline, zero dependencies.
 *
 * Reuses `lockfilePackages` from `src/core/supply-chain/policy.js` as the single
 * source of truth for multi-ecosystem lockfile parsing (`yarn.lock`,
 * `pnpm-lock.yaml`, `bun.lock`, `poetry.lock`, `uv.lock`, `Cargo.lock`,
 * `go.sum`, `Gemfile.lock`, `composer.lock`), plus full integrity/license/graph
 * extraction for `package-lock.json` (v1/v2/v3) and pinned `requirements.txt`.
 *
 * Every lockfile format without a parser is NAMED honestly under `notChecked`,
 * never folded into an empty "clean" SBOM (Doctrine 1/6).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { lockfilePackages } = require('./supply-chain/policy');

const UNSUPPORTED = Object.freeze({
  'npm-shrinkwrap.json': 'npm',
  'Pipfile.lock': 'Python (pipenv)',
  'pom.xml': 'Java (maven)',
  'build.gradle': 'Java (gradle)',
  'packages.lock.json': '.NET (nuget)',
});

const SUPPORTED_POLICY_LOCKFILES = Object.freeze([
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'poetry.lock',
  'uv.lock',
  'Cargo.lock',
  'go.sum',
  'Gemfile.lock',
  'composer.lock',
]);

const HASH_ALGS = Object.freeze({ sha1: 'SHA-1', sha256: 'SHA-256', sha384: 'SHA-384', sha512: 'SHA-512' });

const ECOSYSTEM_PURL_TYPE = Object.freeze({
  npm: 'npm',
  pypi: 'pypi',
  go: 'golang',
  golang: 'golang',
  cargo: 'cargo',
  rubygems: 'gem',
  packagist: 'composer',
});

function purlFor(name, version, ecosystem = 'npm') {
  const type = ECOSYSTEM_PURL_TYPE[String(ecosystem || 'npm').toLowerCase()] || 'generic';
  let enc = String(name || '');
  if (type === 'npm' && enc.startsWith('@')) enc = `%40${enc.slice(1)}`;
  const ver = version ? `@${version}` : '';
  return `pkg:${type}/${enc}${ver}`;
}

/** "sha512-<base64>" -> CycloneDX hash, or null when not a known algorithm. */
function hashFromIntegrity(integrity) {
  const first = String(integrity || '').trim().split(/\s+/)[0] || '';
  const m = /^(sha1|sha256|sha384|sha512)-([A-Za-z0-9+/=]+)$/.exec(first);
  if (!m) return null;
  return { alg: HASH_ALGS[m[1]], content: Buffer.from(m[2], 'base64').toString('hex') };
}

/** Flatten a package-lock (v1 nested `dependencies`, v2/v3 `packages`) to entries + graph edges. */
function parsePackageLock(lock) {
  const entries = [];
  const edges = new Map(); // bom-ref -> Set<bom-ref>
  const nameToRef = new Map(); // package name -> bom-ref (first seen)
  const addEdge = (from, to) => {
    if (!edges.has(from)) edges.set(from, new Set());
    if (to && to !== from) edges.get(from).add(to);
  };

  if (lock.packages && typeof lock.packages === 'object') {
    for (const [key, p] of Object.entries(lock.packages)) {
      if (!key || !p || p.link || typeof p.version !== 'string') continue;
      const idx = key.lastIndexOf('node_modules/');
      if (idx < 0) continue;
      const name = p.name || key.slice(idx + 'node_modules/'.length);
      const ref = purlFor(name, p.version, 'npm');
      if (!nameToRef.has(name)) nameToRef.set(name, ref);
      entries.push({ ecosystem: 'npm', name, version: p.version, integrity: p.integrity, dev: Boolean(p.dev), license: p.license });
    }
    // Wire dependency graph edges from root ('') and each package's declared dependencies
    const rootPkg = lock.packages[''];
    if (rootPkg && typeof rootPkg === 'object') {
      const rootDeps = { ...(rootPkg.dependencies || {}), ...(rootPkg.devDependencies || {}), ...(rootPkg.optionalDependencies || {}) };
      for (const depName of Object.keys(rootDeps)) {
        const ref = nameToRef.get(depName);
        if (ref) addEdge('root', ref);
      }
    }
    for (const [key, p] of Object.entries(lock.packages)) {
      if (!key || !p || p.link || typeof p.version !== 'string') continue;
      const idx = key.lastIndexOf('node_modules/');
      if (idx < 0) continue;
      const fromName = p.name || key.slice(idx + 'node_modules/'.length);
      const fromRef = purlFor(fromName, p.version, 'npm');
      for (const depName of Object.keys(p.dependencies || {})) {
        const nested = lock.packages[`${key}/node_modules/${depName}`];
        const toRef = (nested && typeof nested.version === 'string')
          ? purlFor(nested.name || depName, nested.version, 'npm')
          : nameToRef.get(depName);
        if (toRef) addEdge(fromRef, toRef);
      }
    }
    return { entries, edges };
  }

  const walk = (deps, parentRef) => {
    for (const [name, d] of Object.entries(deps || {})) {
      if (d && typeof d.version === 'string' && !/^(file|link|git|https?):/.test(d.version)) {
        const ref = purlFor(name, d.version, 'npm');
        if (!nameToRef.has(name)) nameToRef.set(name, ref);
        entries.push({ ecosystem: 'npm', name, version: d.version, integrity: d.integrity, dev: Boolean(d.dev) });
        addEdge(parentRef, ref);
        if (d.dependencies) walk(d.dependencies, ref);
      }
    }
  };
  walk(lock.dependencies, 'root');
  return { entries, edges };
}

/** Parse pinned `pkg==1.2.3` entries from `requirements.txt`. */
function parseRequirementsTxt(text) {
  const out = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.split('#')[0].trim();
    if (!line || line.startsWith('-')) continue;
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*==\s*([^\s;]+)/.exec(line);
    if (m) out.push({ ecosystem: 'pypi', name: m[1], version: m[2] });
  }
  return out;
}

/** Extract `(module, version)` pairs from `go.sum` (`module v1.2.3[/go.mod] h1:...`). */
function parseGoSumWithVersions(text) {
  const seen = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^(\S+)\s+(v?[^\s/]+)(?:\/go\.mod)?\s+/.exec(line.trim());
    if (!m) continue;
    const key = `${m[1]}@${m[2]}`;
    if (!seen.has(key)) seen.set(key, { ecosystem: 'go', name: m[1], version: m[2] });
  }
  return [...seen.values()];
}

function componentOf(e) {
  const purl = purlFor(e.name, e.version, e.ecosystem || 'npm');
  const c = { type: 'library', 'bom-ref': purl, name: e.name, version: e.version || 'unknown', purl };
  const h = hashFromIntegrity(e.integrity);
  if (h) c.hashes = [h];
  if (typeof e.license === 'string' && e.license) c.licenses = [{ license: { name: e.license } }];
  if (e.dev) { c.scope = 'optional'; c.properties = [{ name: 'gatetest:dev-dependency', value: 'true' }]; }
  return c;
}

function uuidFrom(text) {
  const h = crypto.createHash('sha256').update(text).digest('hex');
  return `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/**
 * @returns {{status:'generated'|'not-checked', bom:object|null, parsed:string[], notChecked:{file:string,ecosystem:string,reason:string}[], reason?:string}}
 */
function buildCycloneDx(projectRoot, { timestamp, version } = {}) {
  const notChecked = [];
  for (const [file, ecosystem] of Object.entries(UNSUPPORTED)) {
    if (fs.existsSync(path.join(projectRoot, file))) {
      notChecked.push({ file, ecosystem, reason: 'no parser for this lockfile; components not listed' });
    }
  }

  const byRef = new Map();
  const edges = new Map(); // ref -> Set<ref>
  const parsed = [];
  const parseErrors = [];
  let appName = path.basename(path.resolve(projectRoot));

  const addComponent = (entry, linkRoot = false) => {
    const c = componentOf(entry);
    if (!byRef.has(c['bom-ref'])) byRef.set(c['bom-ref'], c);
    if (linkRoot) {
      if (!edges.has('root')) edges.set('root', new Set());
      edges.get('root').add(c['bom-ref']);
    }
  };

  // 1. package-lock.json (rich integrity, license, dev scope, and full transitive graph)
  const pkgLockPath = path.join(projectRoot, 'package-lock.json');
  if (fs.existsSync(pkgLockPath)) {
    try {
      const lock = JSON.parse(fs.readFileSync(pkgLockPath, 'utf8'));
      if (lock && lock.name) appName = String(lock.name);
      const { entries, edges: lockEdges } = parsePackageLock(lock || {});
      for (const e of entries) addComponent(e, false);
      for (const [from, tos] of lockEdges) {
        if (!edges.has(from)) edges.set(from, new Set());
        for (const to of tos) edges.get(from).add(to);
      }
      if (entries.length > 0) parsed.push('package-lock.json');
      else parseErrors.push('package-lock.json lists no installable packages (or an unknown lockfileVersion)');
    } catch (err) {
      parseErrors.push(`package-lock.json unreadable: ${err.message}`);
    }
  }

  // 2. Multi-ecosystem lockfiles via single-source-of-truth policy reader
  for (const file of SUPPORTED_POLICY_LOCKFILES) {
    const full = path.join(projectRoot, file);
    if (!fs.existsSync(full)) continue;
    let text;
    try { text = fs.readFileSync(full, 'utf8'); } catch (err) {
      parseErrors.push(`${file} unreadable: ${err.message}`);
      continue;
    }
    if (file === 'go.sum') {
      const entries = parseGoSumWithVersions(text);
      for (const e of entries) addComponent(e, true);
      if (entries.length > 0) parsed.push(file);
      continue;
    }
    const items = lockfilePackages(file, text);
    if (items && items.notChecked) {
      parseErrors.push(items.notChecked);
      continue;
    }
    if (Array.isArray(items) && items.length > 0) {
      for (const item of items) addComponent(item, true);
      parsed.push(file);
    }
  }

  // 3. Pinned requirements.txt
  const reqPath = path.join(projectRoot, 'requirements.txt');
  if (fs.existsSync(reqPath)) {
    try {
      const entries = parseRequirementsTxt(fs.readFileSync(reqPath, 'utf8'));
      for (const e of entries) addComponent(e, true);
      if (entries.length > 0) parsed.push('requirements.txt');
    } catch (err) {
      parseErrors.push(`requirements.txt unreadable: ${err.message}`);
    }
  }

  const components = [...byRef.values()].sort((a, b) => (a['bom-ref'] < b['bom-ref'] ? -1 : 1));
  if (components.length === 0) {
    const reason = parseErrors.length > 0 ? parseErrors.join('; ') : 'no supported lockfile found at the project root';
    return { status: 'not-checked', bom: null, parsed: [], notChecked, reason };
  }

  // Ensure every component appears in the CycloneDX 1.6 `dependencies` graph
  if (!edges.has('root')) edges.set('root', new Set(components.map((c) => c['bom-ref'])));
  const dependencies = [];
  const allRefs = ['root', ...components.map((c) => c['bom-ref'])];
  for (const ref of allRefs) {
    const deps = edges.has(ref) ? [...edges.get(ref)].sort() : [];
    dependencies.push({ ref, dependsOn: deps });
  }

  const bom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    serialNumber: uuidFrom(components.map((c) => c['bom-ref']).join('\n')),
    version: 1,
    metadata: {
      timestamp: timestamp || new Date().toISOString(),
      tools: { components: [{ type: 'application', name: 'GateTest', ...(version ? { version } : {}) }] },
      component: { type: 'application', name: appName, 'bom-ref': 'root' },
    },
    components,
    dependencies,
  };
  return { status: 'generated', bom, parsed, notChecked };
}

module.exports = { buildCycloneDx, hashFromIntegrity, purlFor, UNSUPPORTED, SUPPORTED_POLICY_LOCKFILES };
