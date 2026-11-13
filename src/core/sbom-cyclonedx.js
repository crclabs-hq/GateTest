'use strict';
/**
 * CycloneDX 1.5 SBOM from the project's lockfiles, offline, no dependencies.
 * Only package-lock.json (npm, lockfileVersion 1/2/3, root level) is parsed;
 * every other ecosystem lockfile found is NAMED under `notChecked`, never
 * folded into an empty "clean" SBOM (Doctrine 1/6). The EU Cyber Resilience
 * Act pack (src/reporters/cra-reporter.js) wraps the result.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UNSUPPORTED = Object.freeze({
  'yarn.lock': 'npm (yarn)', 'pnpm-lock.yaml': 'npm (pnpm)', 'npm-shrinkwrap.json': 'npm',
  'Cargo.lock': 'Rust (cargo)', 'Gemfile.lock': 'Ruby (bundler)', 'poetry.lock': 'Python (poetry)',
  'Pipfile.lock': 'Python (pipenv)', 'requirements.txt': 'Python (pip)', 'composer.lock': 'PHP (composer)',
  'go.sum': 'Go', 'pom.xml': 'Java (maven)', 'build.gradle': 'Java (gradle)', 'packages.lock.json': '.NET (nuget)',
});
const HASH_ALGS = Object.freeze({ sha1: 'SHA-1', sha256: 'SHA-256', sha384: 'SHA-384', sha512: 'SHA-512' });

function purlFor(name, version) {
  const enc = name.startsWith('@') ? `%40${name.slice(1)}` : name;
  return `pkg:npm/${enc}@${version}`;
}

/** "sha512-<base64>" -> CycloneDX hash, or null when not a known algorithm. */
function hashFromIntegrity(integrity) {
  const first = String(integrity || '').trim().split(/\s+/)[0] || '';
  const m = /^(sha1|sha256|sha384|sha512)-([A-Za-z0-9+/=]+)$/.exec(first);
  if (!m) return null;
  return { alg: HASH_ALGS[m[1]], content: Buffer.from(m[2], 'base64').toString('hex') };
}

/** Flatten a package-lock (v1 nested `dependencies`, v2/v3 `packages`) to entries. */
function lockEntries(lock) {
  const out = [];
  if (lock.packages && typeof lock.packages === 'object') {
    for (const [key, p] of Object.entries(lock.packages)) {
      if (!key || !p || p.link || typeof p.version !== 'string') continue;
      const idx = key.lastIndexOf('node_modules/');
      if (idx < 0) continue;
      out.push({ name: p.name || key.slice(idx + 'node_modules/'.length), version: p.version, integrity: p.integrity, dev: Boolean(p.dev), license: p.license });
    }
    return out;
  }
  const walk = (deps) => {
    for (const [name, d] of Object.entries(deps || {})) {
      if (d && typeof d.version === 'string' && !/^(file|link|git|https?):/.test(d.version)) {
        out.push({ name, version: d.version, integrity: d.integrity, dev: Boolean(d.dev) });
      }
      if (d && d.dependencies) walk(d.dependencies);
    }
  };
  walk(lock.dependencies);
  return out;
}

function componentOf(e) {
  const purl = purlFor(e.name, e.version);
  const c = { type: 'library', 'bom-ref': purl, name: e.name, version: e.version, purl };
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
    if (fs.existsSync(path.join(projectRoot, file))) notChecked.push({ file, ecosystem, reason: 'no parser for this lockfile; components not listed' });
  }
  const none = (reason) => ({ status: 'not-checked', bom: null, parsed: [], notChecked, reason });
  const lockPath = path.join(projectRoot, 'package-lock.json');
  if (!fs.existsSync(lockPath)) return none('no package-lock.json at the project root');
  let lock;
  try { lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch (err) {
    return none(`package-lock.json unreadable: ${err.message}`);
  }
  const byRef = new Map();
  for (const e of lockEntries(lock || {})) {
    const c = componentOf(e);
    if (!byRef.has(c['bom-ref'])) byRef.set(c['bom-ref'], c);
  }
  const components = [...byRef.values()].sort((a, b) => (a['bom-ref'] < b['bom-ref'] ? -1 : 1));
  if (components.length === 0) return none('package-lock.json lists no installable packages (or an unknown lockfileVersion)');
  const bom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: uuidFrom(components.map((c) => c['bom-ref']).join('\n')),
    version: 1,
    metadata: {
      timestamp: timestamp || new Date().toISOString(),
      tools: { components: [{ type: 'application', name: 'GateTest', ...(version ? { version } : {}) }] },
      component: { type: 'application', name: String(lock.name || path.basename(path.resolve(projectRoot))), 'bom-ref': 'root' },
    },
    components,
  };
  return { status: 'generated', bom, parsed: ['package-lock.json'], notChecked };
}

module.exports = { buildCycloneDx, hashFromIntegrity, purlFor, UNSUPPORTED };
