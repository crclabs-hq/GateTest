'use strict';

/**
 * Shipped-dependency manifests that the lockfile walk skips because they live under `vendor/` or
 * `node_modules/`: Composer's `vendor/composer/installed.json` (v1 array or v2 `{packages: []}`) and
 * the `package.json` of every bundled JS package. A plugin zip from wordpress.org ships exactly these
 * and no `composer.lock`, so without them an SBOM of the plugin has no components.
 *
 * Each source is rewritten into the lockfile shape the licence graph already parses (a Composer
 * lock, an npm lockfile v3), keyed under a synthetic name; `relabelGraph` maps every label in the
 * result back to the real file so no finding names a path that does not exist.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isTestPath, harnessRootDirs } = require('./test-paths');

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_MANIFESTS = 20000;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

function readNoFollow(full, maxBytes) {
  let fd = null;
  try {
    fd = fs.openSync(full, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (st.size > maxBytes) return { ok: false, reason: `exceeds ${maxBytes} byte cap` };
    return { ok: true, text: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { ok: false, reason: (err && err.code) || 'read-error' };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* error-ok: fd close cleanup */ } }
  }
}

const licenseString = (lic) => (Array.isArray(lic) ? lic.filter((l) => typeof l === 'string').join(' OR ') : (typeof lic === 'string' ? lic : ''));

/** installed.json (v1 array or v2 object) to composer.lock text. Throws on malformed JSON. */
function installedToLockText(text) {
  const doc = JSON.parse(text);
  const list = Array.isArray(doc) ? doc : (doc && Array.isArray(doc.packages) ? doc.packages : []);
  const devNames = new Set(doc && !Array.isArray(doc) && Array.isArray(doc['dev-package-names']) ? doc['dev-package-names'].map((n) => String(n).toLowerCase()) : []);
  const shape = (p) => ({ name: p.name, version: String(p.version || 'unknown'), license: licenseString(p.license), require: p.require || {}, ...(p.replace ? { replace: p.replace } : {}), ...(p.provide ? { provide: p.provide } : {}) });
  const named = list.filter((p) => p && typeof p.name === 'string');
  return JSON.stringify({
    packages: named.filter((p) => !devNames.has(p.name.toLowerCase())).map(shape),
    'packages-dev': named.filter((p) => devNames.has(p.name.toLowerCase())).map(shape),
  });
}

/** The quoted names inside one `'key' => array(...)` of an installed.php package block. */
const PHP_NAME_LISTS = Object.freeze({ replaced: /'replaced'\s*=>\s*array\(([^)]*)\)/, provided: /'provided'\s*=>\s*array\(([^)]*)\)/ });
const phpNames = (block, key) => {
  const m = PHP_NAME_LISTS[key].exec(block);
  return m ? [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]).filter((n) => n !== 'self.version') : [];
};

/**
 * installed.php (Composer 2's PHP array, shipped when a release strips installed.json) to composer.lock text.
 * It records name, version and `dev_requirement` (true goes to packages-dev, so it carries the optional
 * scope), plus `replaced` / `provided`: no licence, no requirements. The root package is not a dependency.
 */
function installedPhpToLockText(text) {
  const root = /'root'\s*=>\s*array\(\s*'name'\s*=>\s*'([^']+)'/.exec(text);
  const packages = []; const dev = [];
  const re = /^\s{8}'([^']+\/[^']+)'\s*=>\s*array\(\s*'pretty_version'\s*=>\s*'([^']*)'([\s\S]*?)\n\s{8}\),/gm;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (root && m[1] === root[1]) continue;
    const toMap = (names) => (names.length ? Object.fromEntries(names.map((n) => [n, '*'])) : undefined);
    const pkg = { name: m[1], version: m[2], license: '', require: {}, replace: toMap(phpNames(m[3], 'replaced')), provide: toMap(phpNames(m[3], 'provided')) };
    (/'dev_requirement'\s*=>\s*true/.test(m[3]) ? dev : packages).push(pkg);
  }
  return JSON.stringify({ packages, 'packages-dev': dev });
}

/**
 * composer replace / provide mean a package stands in for another name (a fork, a polyfill, a virtual
 * interface package). The graph lists the packages as declared, not the substituted ones, so each file
 * that has any gets a NOT CHECKED note naming them: dropping them silently would hide that the SBOM and
 * the licence view of that name is not what the manifest implies.
 * @returns {{ file: string, kind: string, reason: string }[]}
 */
function composerSubstitutionNotes(filesMap) {
  const notes = [];
  for (const [file, text] of Object.entries(filesMap || {})) {
    const base = file.split('/').pop();
    if (base !== 'composer.lock' && base !== 'composer.json') continue;
    let doc; try { doc = JSON.parse(text); } catch { continue; }
    const owners = base === 'composer.json' ? [doc] : [...(doc.packages || []), ...(doc['packages-dev'] || [])];
    const hits = owners.filter((p) => p && ((p.replace && Object.keys(p.replace).length) || (p.provide && Object.keys(p.provide).length)))
      .map((p) => `${p.name || 'root'} (${[...Object.keys(p.replace || {}).map((n) => `replaces ${n}`), ...Object.keys(p.provide || {}).map((n) => `provides ${n}`)].join(', ')})`);
    if (hits.length > 0) {
      notes.push({ file, kind: 'composer-substitution', reason: `composer replace/provide declared by ${hits.length} package(s); the SBOM lists the packages as installed and does not model the names they stand in for: ${hits.slice(0, 5).join('; ')}${hits.length > 5 ? '; ...' : ''}` });
    }
  }
  return notes;
}

/** package.json texts of bundled packages (relPath inside node_modules) to a lockfile v3 text. */
function bundledToLockText(entries) {
  const packages = { '': {} };
  for (const { key, manifest } of entries) {
    const lic = manifest.license && typeof manifest.license === 'object' ? manifest.license.type : manifest.license;
    packages[key] = { version: manifest.version, ...(typeof lic === 'string' ? { license: lic } : {}), ...(manifest.dependencies ? { dependencies: manifest.dependencies } : {}) };
  }
  return JSON.stringify({ lockfileVersion: 3, packages });
}

/**
 * Walk `targetDir` (vendor and node_modules included, `.git` excluded), return synthetic lockfiles.
 * @returns {{ files: Object<string,string>, sources: Object<string,string>, notChecked: {file:string,reason:string}[], manifestsRead: number }}
 */
function collectVendorManifests(targetDir, opts = {}) {
  const maxDepth = Number.isInteger(opts.maxDepth) ? opts.maxDepth : 10;
  const deadline = Number.isFinite(opts.deadlineMs) ? opts.deadlineMs : null;
  const files = {}; const sources = {}; const notChecked = [];
  const bundled = new Map(); // nodeModulesDir (rel) -> [{ key, manifest }]
  let manifestsRead = 0;
  let root;
  try { root = fs.realpathSync(targetDir); } catch (err) { return { files, sources, notChecked: [{ file: '.', reason: (err && err.code) || 'unreadable-directory' }], manifestsRead }; }
  const harness = harnessRootDirs(root);
  const queue = [{ dir: root, rel: '', depth: 0 }];
  while (queue.length > 0) {
    if (deadline !== null && Date.now() > deadline) { notChecked.push({ file: '.', reason: 'vendor manifest walk stopped at the time budget; later vendor manifests not read' }); break; }
    const { dir, rel, depth } = queue.shift();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) { notChecked.push({ file: rel || '.', reason: (err && err.code) || 'readdir-error' }); continue; }
    for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (ent.isSymbolicLink() || ent.name === '.git') continue;
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      // Test and fixture trees are not shipped product: their manifests are not SBOM components (the one test-path definition).
      if (ent.isDirectory() && isTestPath(childRel, harness)) continue;
      if (ent.isDirectory() && /^vendor[_-]prefixed$/.test(ent.name)) notChecked.push({ file: childRel, reason: 'prefixed bundled libraries carry no package manifest; their components are not listed in the SBOM' });
      if (ent.isDirectory()) { if (depth < maxDepth) queue.push({ dir: path.join(dir, ent.name), rel: childRel, depth: depth + 1 }); continue; }
      if (!ent.isFile() || manifestsRead >= MAX_MANIFESTS) continue;
      if (ent.name === 'installed.json' && /(?:^|\/)vendor\/composer$/.test(rel)) {
        const res = readNoFollow(path.join(dir, ent.name), MAX_BYTES);
        manifestsRead += 1;
        if (!res.ok) { notChecked.push({ file: childRel, reason: res.reason }); continue; }
        try {
          const synth = `${rel}/composer.lock`;
          files[synth] = installedToLockText(res.text); sources[synth] = childRel;
        } catch (err) { notChecked.push({ file: childRel, reason: `parse failed: ${err.message}` }); }
      } else if (ent.name === 'installed.php' && /(?:^|\/)vendor\/composer$/.test(rel) && !entries.some((e) => e.name === 'installed.json')) {
        const res = readNoFollow(path.join(dir, ent.name), MAX_BYTES);
        manifestsRead += 1;
        if (!res.ok) { notChecked.push({ file: childRel, reason: res.reason }); continue; }
        const synth = `${rel}/composer.lock`;
        files[synth] = installedPhpToLockText(res.text); sources[synth] = childRel;
      } else if (ent.name === 'package.json') {
        const m = /^(.*?(?:^|\/)node_modules)\/((?:@[^/]+\/)?[^/]+)$/.exec(rel);
        if (!m) continue;
        const res = readNoFollow(path.join(dir, ent.name), 1024 * 1024);
        manifestsRead += 1;
        if (!res.ok) { notChecked.push({ file: childRel, reason: res.reason }); continue; }
        try {
          const manifest = JSON.parse(res.text);
          if (manifest && typeof manifest.version === 'string') {
            if (!bundled.has(m[1])) bundled.set(m[1], []);
            bundled.get(m[1]).push({ key: `node_modules/${m[2]}`, manifest });
          }
        } catch (err) { notChecked.push({ file: childRel, reason: `parse failed: ${err.message}` }); }
      }
    }
  }
  for (const [nm, entries] of bundled) {
    const parent = nm.includes('/') ? nm.slice(0, nm.lastIndexOf('/')) : '';
    const synth = parent ? `${parent}/package-lock.json` : 'package-lock.json';
    files[synth] = bundledToLockText(entries); sources[synth] = `${nm}/*/package.json`;
  }
  return { files, sources, notChecked, manifestsRead };
}

/** Point every lockfile label in an analysed graph back at the real manifest it was read from. */
function relabelGraph(graph, sources) {
  const re = (f) => (typeof f === 'string' && Object.prototype.hasOwnProperty.call(sources, f) ? sources[f] : f);
  for (const p of graph.packages || []) p.lockfile = re(p.lockfile);
  for (const f of graph.findings || []) f.lockfile = re(f.lockfile);
  for (const n of graph.notChecked || []) n.file = re(n.file);
  graph.parsedFiles = (graph.parsedFiles || []).map(re);
  return graph;
}

module.exports = { collectVendorManifests, composerSubstitutionNotes, installedToLockText, installedPhpToLockText, bundledToLockText, relabelGraph };
