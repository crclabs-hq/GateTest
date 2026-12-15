'use strict';
/**
 * CycloneDX 1.6 SBOM from the project's root lockfiles, offline, zero dependencies.
 *
 * Reuses `parseLockfileTuples` and `parseManifestTuples` from
 * `src/core/supply-chain/tuples.js` as the single source of truth for
 * multi-ecosystem lockfile and manifest parsing (`package-lock.json`,
 * `yarn.lock`, `pnpm-lock.yaml`, `bun.lock`, `poetry.lock`, `uv.lock`,
 * `Cargo.lock`, `go.sum`, `Gemfile.lock`, `composer.lock`, `requirements.txt`).
 *
 * Every lockfile format without a parser is NAMED honestly under `notChecked`,
 * never folded into an empty "clean" SBOM (Doctrine 1/6).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseLockfileTuples, parseManifestTuples } = require('./supply-chain/tuples');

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

/** Build CycloneDX dependency graph edges from an already-parsed package-lock object + canonical tuples. */
function buildPackageLockEdges(lock, entries) {
  const edges = new Map(); // bom-ref -> Set<bom-ref>
  const nameToRef = new Map(); // package name -> bom-ref (first seen)
  const addEdge = (from, to) => {
    if (!edges.has(from)) edges.set(from, new Set());
    if (to && to !== from) edges.get(from).add(to);
  };
  for (const e of entries) {
    if (!nameToRef.has(e.name)) nameToRef.set(e.name, purlFor(e.name, e.version, 'npm'));
  }
  if (lock.packages && typeof lock.packages === 'object') {
    const rootPkg = lock.packages[''];
    if (rootPkg && typeof rootPkg === 'object') {
      const rootDeps = { ...(rootPkg.dependencies || {}), ...(rootPkg.devDependencies || {}), ...(rootPkg.optionalDependencies || {}) };
      for (const depName of Object.keys(rootDeps)) {
        const ref = nameToRef.get(depName);
        if (ref) addEdge('root', ref);
      }
    }
    for (const e of entries) {
      const p = e.path && lock.packages[e.path];
      if (!p || !p.dependencies) continue;
      const fromRef = purlFor(e.name, e.version, 'npm');
      for (const depName of Object.keys(p.dependencies)) {
        const nested = lock.packages[`${e.path}/node_modules/${depName}`];
        const toRef = (nested && typeof nested.version === 'string')
          ? purlFor(nested.name || depName, nested.version, 'npm')
          : nameToRef.get(depName);
        if (toRef) addEdge(fromRef, toRef);
      }
    }
    return edges;
  }
  const walk = (deps, parentRef) => {
    for (const [name, d] of Object.entries(deps || {})) {
      if (d && typeof d.version === 'string' && !/^(file|link|git|https?):/.test(d.version)) {
        const ref = purlFor(name, d.version, 'npm');
        addEdge(parentRef, ref);
        if (d.dependencies) walk(d.dependencies, ref);
      }
    }
  };
  walk(lock.dependencies, 'root');
  return edges;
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

function readPkgMeta(projectRoot) {
  const pkgPath = path.join(projectRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) return { name: null, version: null };
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (!pkg || typeof pkg !== 'object') return { name: null, version: null };
    return {
      name: typeof pkg.name === 'string' && pkg.name.trim() ? pkg.name.trim() : null,
      version: typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null,
    };
  } catch { return { name: null, version: null }; } // error-ok: optional package.json fallback for root metadata
}

/**
 * @returns {{status:'generated'|'not-checked', bom:object|null, parsed:string[], notChecked:{file:string,ecosystem:string,reason:string}[], reason?:string}}
 */
function buildCycloneDx(projectRoot, { timestamp, version, appName: optAppName, appVersion: optAppVersion } = {}) {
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
  let appName = typeof optAppName === 'string' && optAppName.trim() ? optAppName.trim() : null;
  let appVersion = typeof optAppVersion === 'string' && optAppVersion.trim() ? optAppVersion.trim() : null;

  const addComponent = (entry, linkRoot = false) => {
    const c = componentOf(entry);
    if (!byRef.has(c['bom-ref'])) byRef.set(c['bom-ref'], c);
    if (linkRoot) {
      if (!edges.has('root')) edges.set('root', new Set());
      edges.get('root').add(c['bom-ref']);
    }
  };

  const recordParseFailure = (file, ecosystem, reason) => {
    parseErrors.push(reason);
    notChecked.push({ file, ecosystem, reason });
  };
  const lockfileEco = {
    'yarn.lock': 'npm', 'pnpm-lock.yaml': 'npm', 'bun.lock': 'npm',
    'poetry.lock': 'pypi', 'uv.lock': 'pypi', 'Cargo.lock': 'cargo',
    'go.sum': 'go', 'Gemfile.lock': 'rubygems', 'composer.lock': 'packagist',
  };

  // 1. package-lock.json (canonical tuples + full transitive dependency graph)
  const pkgLockPath = path.join(projectRoot, 'package-lock.json');
  if (fs.existsSync(pkgLockPath)) {
    let lockText = null;
    try { lockText = fs.readFileSync(pkgLockPath, 'utf8'); } catch (err) { recordParseFailure('package-lock.json', 'npm', `package-lock.json unreadable: ${err.message}`); }
    if (lockText !== null) {
      const res = parseLockfileTuples('package-lock.json', lockText);
      if (!res.ok) {
        recordParseFailure('package-lock.json', 'npm', res.notChecked);
      } else {
        const lock = res.meta.lock;
        if (!appName && lock && typeof lock.name === 'string' && lock.name.trim()) appName = lock.name.trim();
        const lockVer = (lock && typeof lock.version === 'string' && lock.version.trim())
          || (lock && lock.packages && lock.packages[''] && typeof lock.packages[''].version === 'string' && lock.packages[''].version.trim())
          || null;
        if (!appVersion && lockVer) appVersion = lockVer;
        const entries = res.tuples.filter((t) => !t.link && !t.isLocal && t.version);
        const lockEdges = buildPackageLockEdges(lock, entries);
        for (const e of entries) addComponent(e, false);
        for (const [from, tos] of lockEdges) {
          if (!edges.has(from)) edges.set(from, new Set());
          for (const to of tos) edges.get(from).add(to);
        }
        if (entries.length > 0) parsed.push('package-lock.json');
        else recordParseFailure('package-lock.json', 'npm', 'package-lock.json lists no installable packages (or an unknown lockfileVersion)');
      }
    }
  }

  // 2. Multi-ecosystem lockfiles via canonical tuples parser
  for (const file of SUPPORTED_POLICY_LOCKFILES) {
    const full = path.join(projectRoot, file);
    if (!fs.existsSync(full)) continue;
    let text;
    try { text = fs.readFileSync(full, 'utf8'); } catch (err) {
      recordParseFailure(file, lockfileEco[file] || 'unknown', `${file} unreadable: ${err.message}`);
      continue;
    }
    const res = parseLockfileTuples(file, text);
    if (!res.ok) {
      recordParseFailure(file, (res.ecosystem && res.ecosystem !== 'unknown') ? res.ecosystem : (lockfileEco[file] || 'unknown'), res.notChecked);
      continue;
    }
    if (res.tuples.length > 0) {
      for (const item of res.tuples) addComponent(item, true);
      parsed.push(file);
    }
  }

  // 3. Pinned requirements.txt via canonical tuples parser
  const reqPath = path.join(projectRoot, 'requirements.txt');
  if (fs.existsSync(reqPath)) {
    let reqText = null;
    try { reqText = fs.readFileSync(reqPath, 'utf8'); } catch (err) { recordParseFailure('requirements.txt', 'pypi', `requirements.txt unreadable: ${err.message}`); }
    if (reqText !== null) {
      const res = parseManifestTuples('pip', reqText, 'requirements.txt');
      if (!res.ok) {
        recordParseFailure('requirements.txt', 'pypi', res.notChecked);
      } else {
        const entries = res.tuples.filter((t) => t.pinned && t.version);
        for (const e of entries) addComponent(e, true);
        if (entries.length > 0) parsed.push('requirements.txt');
      }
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

  if (!appName || !appVersion) {
    const pkgMeta = readPkgMeta(projectRoot);
    if (!appName && pkgMeta.name) appName = pkgMeta.name;
    if (!appVersion && pkgMeta.version) appVersion = pkgMeta.version;
  }
  if (!appName) appName = path.basename(path.resolve(projectRoot));

  const bom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    serialNumber: uuidFrom(components.map((c) => c['bom-ref']).join('\n')),
    version: 1,
    metadata: {
      timestamp: timestamp || new Date().toISOString(),
      tools: { components: [{ type: 'application', name: 'GateTest', ...(version ? { version } : {}) }] },
      component: { type: 'application', name: appName, ...(appVersion ? { version: appVersion } : {}), 'bom-ref': 'root' },
    },
    components,
    dependencies,
  };
  return { status: 'generated', bom, parsed, notChecked };
}

module.exports = { buildCycloneDx, hashFromIntegrity, purlFor, UNSUPPORTED, SUPPORTED_POLICY_LOCKFILES };
