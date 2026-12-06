'use strict';

/**
 * Offline Transitive Lockfile License Graph & CycloneDX 1.6 SPDX Exporter.
 * Parses npm, Composer, Cargo, Go, and Python lockfiles offline with zero deps;
 * computes BFS shortest hop paths from `root`, classifies compound SPDX
 * expressions, and emits strict CycloneDX 1.6 JSON SBOMs.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isExcludedDir } = require('./walk-excludes');
const { isTestPath, harnessRootDirs } = require('./test-paths');
const { purlFor, hashFromIntegrity } = require('./sbom-cyclonedx');
const { spdxCanonical, spdxException, normalizeLooseLicense, RESTRICTED_RE, STRONG_RE, WEAK_RE, isCompatibleWithRoot } = require('./license-spdx');
const { collectVendorManifests, composerSubstitutionNotes, relabelGraph } = require('./vendor-manifests');
const { createOfflineLicenseResolver, detectRootLicense, licenseFieldToString, readRegularFileNoFollow } = require('./license-offline-resolve');
const { parsePnpm, parseYarn, manifestsUnder, resolveNpmKey, npmWorkspaceScope } = require('./lockfiles/js-lock-graph');
const { DEFAULT_MAX_LOCKFILE_BYTES } = require('./lockfile-names');
const PKG_VERSION = require('../../package.json').version;
const MAX_LOCKFILE_BYTES = DEFAULT_MAX_LOCKFILE_BYTES;
const LOCKFILE_NAMES = new Set('package-lock.json pnpm-lock.yaml yarn.lock package.json composer.lock composer.json Cargo.lock Cargo.toml go.mod go.sum poetry.lock requirements.txt'.split(' '));
const STRONG_COPYLEFT = new Set('AGPL-1.0-only AGPL-1.0-or-later AGPL-3.0-only AGPL-3.0-or-later GPL-1.0-only GPL-1.0-or-later GPL-2.0-only GPL-2.0-or-later GPL-3.0-only GPL-3.0-or-later SSPL-1.0 EUPL-1.1 EUPL-1.2 CPAL-1.0 OSL-1.0 OSL-2.0 OSL-2.1 OSL-3.0'.split(' '));
const WEAK_COPYLEFT = new Set('LGPL-2.0-only LGPL-2.0-or-later LGPL-2.1-only LGPL-2.1-or-later LGPL-3.0-only LGPL-3.0-or-later MPL-1.1 MPL-2.0 EPL-1.0 EPL-2.0 CDDL-1.0 CDDL-1.1 CPL-1.0 SPL-1.0'.split(' '));
const PERMISSIVE = new Set('MIT MIT-0 ISC BSD-1-Clause BSD-2-Clause BSD-3-Clause BSD-4-Clause Apache-2.0 0BSD Unlicense CC0-1.0 Zlib BlueOak-1.0.0 Python-2.0 WTFPL Artistic-2.0 BSL-1.0 CC-BY-3.0 CC-BY-4.0 PSF-2.0 PostgreSQL NCSA JSON UPL-1.0'.split(' '));
const LEGACY_ALIASES = Object.freeze({
  'agpl-1.0': 'AGPL-1.0-only', 'agpl-1.0+': 'AGPL-1.0-or-later', 'agpl-3': 'AGPL-3.0-only', 'agpl-3+': 'AGPL-3.0-or-later', 'agpl-3.0': 'AGPL-3.0-only', 'agpl-3.0+': 'AGPL-3.0-or-later', agplv3: 'AGPL-3.0-only',
  'gpl-1.0': 'GPL-1.0-only', 'gpl-1.0+': 'GPL-1.0-or-later', 'gpl-2': 'GPL-2.0-only', 'gpl-2+': 'GPL-2.0-or-later', 'gpl-2.0': 'GPL-2.0-only', 'gpl-2.0+': 'GPL-2.0-or-later', gplv2: 'GPL-2.0-only',
  'gpl-3': 'GPL-3.0-only', 'gpl-3+': 'GPL-3.0-or-later', 'gpl-3.0': 'GPL-3.0-only', 'gpl-3.0+': 'GPL-3.0-or-later', gplv3: 'GPL-3.0-only',
  'lgpl-2.0': 'LGPL-2.0-only', 'lgpl-2.0+': 'LGPL-2.0-or-later', 'lgpl-2.1': 'LGPL-2.1-only', 'lgpl-2.1+': 'LGPL-2.1-or-later',
  'lgpl-3.0': 'LGPL-3.0-only', 'lgpl-3.0+': 'LGPL-3.0-or-later', 'apache 2.0': 'Apache-2.0', apache2: 'Apache-2.0', bsd: 'BSD-3-Clause',
});
const CANONICAL_BY_LOWER = new Map([...STRONG_COPYLEFT, ...WEAK_COPYLEFT, ...PERMISSIVE].map((id) => [id.toLowerCase(), id]));
const RISK_RANK = Object.freeze({ permissive: 0, 'missing-or-unknown': 1, 'weak-copyleft': 2, 'strong-copyleft': 3 });
const CATEGORY_STATUS = Object.freeze({ permissive: 'PASSED', 'weak-copyleft': 'ADVISORY', 'strong-copyleft': 'BLOCKED', 'missing-or-unknown': 'ADVISORY' });
const ECOSYSTEM_PURL = Object.freeze({ npm: 'npm', composer: 'packagist', cargo: 'cargo', go: 'golang', pypi: 'pypi' });

function classifySingleLicense(token) {
  const raw = String(token || '').trim();
  const low = raw.toLowerCase();
  const canonical = CANONICAL_BY_LOWER.get(low) || (Object.prototype.hasOwnProperty.call(LEGACY_ALIASES, low) ? LEGACY_ALIASES[low] : null);
  const listed = spdxCanonical(raw);
  const id = canonical || listed || raw;
  const make = (category, isSpdxId) => ({ category, normalized: id || 'UNKNOWN', isSpdxId, identifiers: id ? [id] : [] });
  if (canonical) return make(STRONG_COPYLEFT.has(canonical) ? 'strong-copyleft' : (WEAK_COPYLEFT.has(canonical) ? 'weak-copyleft' : 'permissive'), true);
  if (STRONG_RE.test(id)) return make('strong-copyleft', Boolean(listed));
  if (WEAK_RE.test(id)) return make('weak-copyleft', Boolean(listed));
  // A valid SPDX id outside the copyleft families (FSL-1.1-MIT, W3C, ...) is neither missing nor unverified.
  if (listed) return make(RESTRICTED_RE.test(listed) ? 'missing-or-unknown' : 'permissive', true);
  return make('missing-or-unknown', false);
}

function parseSpdxExpression(expr) {
  const tokens = []; const re = /\(|\)|\bAND\b|\bOR\b|\bWITH\b|[A-Za-z0-9.+-]+/g;
  let m; let lastEnd = 0;
  while ((m = re.exec(expr)) !== null) {
    if (expr.slice(lastEnd, m.index).trim() !== '') return null;
    tokens.push(m[0]); lastEnd = re.lastIndex;
  }
  if (expr.slice(lastEnd).trim() !== '' || tokens.length === 0) return null;
  let pos = 0; const peek = () => tokens[pos]; const take = () => tokens[pos++];
  const combine = (op, a, b) => ({
    category: (op === 'OR' ? RISK_RANK[a.category] <= RISK_RANK[b.category] : RISK_RANK[a.category] >= RISK_RANK[b.category]) ? a.category : b.category,
    normalized: `${a.normalized} ${op} ${b.normalized}`, isCompound: true, allSpdx: a.allSpdx && b.allSpdx, identifiers: [...a.identifiers, ...b.identifiers],
  });
  const parseBin = (op, next) => {
    let left = next();
    while (left && peek() === op) { take(); const right = next(); left = right ? combine(op, left, right) : null; }
    return left;
  };
  const parseOr = () => parseBin('OR', parseAnd);
  const parseAnd = () => parseBin('AND', parsePrimary);
  const parsePrimary = () => {
    const tok = peek();
    if (!tok || /^(\)|AND|OR|WITH)$/.test(tok)) return null;
    if (tok === '(') {
      take(); const inner = parseOr();
      if (!inner || peek() !== ')') return null;
      take(); return { ...inner, normalized: inner.isCompound ? `(${inner.normalized})` : inner.normalized };
    }
    const base = classifySingleLicense(take());
    if (peek() === 'WITH') {
      take(); const exc = peek();
      if (!exc || /^(\(|\)|AND|OR|WITH)$/.test(exc)) return null;
      take(); return { category: base.category, normalized: `${base.normalized} WITH ${exc}`, isCompound: true, allSpdx: base.isSpdxId && Boolean(spdxException(exc)), identifiers: base.identifiers };
    }
    return { category: base.category, normalized: base.normalized, isCompound: false, allSpdx: base.isSpdxId, identifiers: base.identifiers };
  };
  const res = parseOr();
  return res && pos === tokens.length ? res : null;
}

/** Normalize and classify an SPDX license ID, compound expression, or raw license string. */
function classifySpdxLicense(rawLicense) {
  const raw = Array.isArray(rawLicense)
    ? rawLicense.map((x) => String(x || '').trim()).filter(Boolean).join(' OR ')
    : (rawLicense && typeof rawLicense === 'object' && typeof rawLicense.type === 'string' ? rawLicense.type.trim()
      : (typeof rawLicense === 'string' ? rawLicense.trim() : ''));
  const make = (normalized, category, status, isCompound, isSpdxId, isSpdxExpression, identifiers) => (
    { raw, normalized, category, status, isCompound, isSpdxId, isSpdxExpression, identifiers }
  );
  if (!raw || /^unknown$/i.test(raw)) return make('UNKNOWN', 'missing-or-unknown', 'NOT CHECKED', false, false, false, []);
  if (/^(?:UNLICENSED|PROPRIETARY|NONE|SEE LICENSE IN .+|CUSTOM)$/i.test(raw)) return make(raw, 'missing-or-unknown', 'ADVISORY', false, false, false, []);
  const parsed = parseSpdxExpression(raw);
  if (parsed) {
    const norm = parsed.normalized.startsWith('(') && parsed.normalized.endsWith(')') ? parsed.normalized.slice(1, -1) : parsed.normalized;
    return make(norm, parsed.category, CATEGORY_STATUS[parsed.category], parsed.isCompound, !parsed.isCompound && parsed.allSpdx, parsed.isCompound && parsed.allSpdx, [...new Set(parsed.identifiers)]);
  }
  const s = classifySingleLicense(raw);
  return make(s.normalized, s.category, CATEGORY_STATUS[s.category], false, s.isSpdxId, false, s.identifiers);
}

const isSafeRelPath = (rel) => typeof rel === 'string' && rel.length > 0 && !rel.includes('\0')
  && !/^(?:[/\\]|[a-zA-Z]:)/.test(rel) && !rel.split(/[\\/]/).some((s) => s === '..' || s === '');
const isContainedInRoot = (root, target) => {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

function collectLockfilesFromDir(targetDir, opts = {}) {
  const maxBytes = typeof opts.maxBytes === 'number' ? opts.maxBytes : MAX_LOCKFILE_BYTES;
  const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : 4;
  const maxFiles = typeof opts.maxFiles === 'number' ? opts.maxFiles : 500;
  const filesMap = {}; const notChecked = [];
  if (typeof targetDir !== 'string' || targetDir.trim() === '') return { filesMap, notChecked: [{ file: '.', reason: 'invalid target directory' }] };
  let realRoot; let rootEntries;
  try { realRoot = fs.realpathSync(targetDir); rootEntries = fs.readdirSync(realRoot, { withFileTypes: true }); }
  catch (err) { return { filesMap, notChecked: [{ file: '.', reason: (err && err.code) || 'unreadable-directory' }] }; }
  const harness = harnessRootDirs(realRoot);
  const queue = [{ dir: realRoot, relPrefix: '', depth: 0, entries: rootEntries }];
  for (let scanned = 0; queue.length > 0 && scanned < maxFiles;) {
    const { dir, relPrefix, depth, entries: pre } = queue.shift();
    let entries = pre;
    if (!entries) { try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) { notChecked.push({ file: relPrefix || '.', reason: (err && err.code) || 'readdir-error' }); continue; } }
    for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (scanned >= maxFiles) break;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const full = path.join(dir, ent.name);
      if (!isSafeRelPath(rel) || !isContainedInRoot(realRoot, full)) continue;
      if (ent.isSymbolicLink()) { if (LOCKFILE_NAMES.has(ent.name)) notChecked.push({ file: rel, reason: 'symlink-rejected' }); continue; }
      if (ent.isDirectory() && !isExcludedDir(ent.name) && !isTestPath(rel, harness) && depth < maxDepth) {
        try { const sub = fs.realpathSync(full); if (isContainedInRoot(realRoot, sub)) queue.push({ dir: sub, relPrefix: rel, depth: depth + 1, entries: null }); }
        catch (err) { notChecked.push({ file: rel, reason: (err && err.code) || 'realpath-error' }); }
      } else if (ent.isFile() && LOCKFILE_NAMES.has(ent.name)) {
        scanned += 1;
        const res = readRegularFileNoFollow(full, maxBytes);
        if (res.ok) filesMap[rel] = res.content; else notChecked.push({ file: rel, reason: res.reason });
      }
    }
  }
  return { filesMap, notChecked };
}

const NON_SHIPPED_LOCK_RE = /(?:^|\/)(?:vendor-bin|examples?|docs)(?:\/|$)/i;

function makeGraphBuilder() {
  const nodes = new Map(); const edges = new Map();
  const addPkg = (ecosystem, name, version, lockfile, licenseRaw = '', dev = false, installRel = null, integrity = null) => {
    const isDev = Boolean(dev) || NON_SHIPPED_LOCK_RE.test(String(lockfile || ''));
    const purl = purlFor(name, version, ECOSYSTEM_PURL[ecosystem] || ecosystem);
    const existing = nodes.get(purl);
    if (existing && existing.dev && !isDev) { existing.dev = false; existing.lockfile = lockfile; } // shipped if any instance of this package ships
    if (!existing || (existing.licenseRaw === '' && licenseRaw !== '')) {
      nodes.set(purl, { name, version, ecosystem, bomRef: purl, purl, lockfile, dev: isDev && (!existing || existing.dev), licenseRaw, ...(installRel ? { installRel } : {}), ...(integrity ? { integrity } : {}) });
    }
    return purl;
  };
  const addEdge = (from, to, incoming) => {
    if (!from || !to || from === to) return;
    if (!edges.has(from)) edges.set(from, new Set());
    edges.get(from).add(to);
    if (incoming) incoming.add(to);
  };
  const linkRootsIfNone = (refs, incoming) => { for (const ref of refs) { if (!incoming.has(ref)) addEdge('root', ref); } };
  return { nodes, edges, addPkg, addEdge, linkRootsIfNone };
}

function parseNpmLock(lockText, pkgText, lockRel, graph, opts) {
  const lock = JSON.parse(lockText); const pkgJson = pkgText ? JSON.parse(pkgText) : null;
  const appName = lock?.name || pkgJson?.name || null; const includeDev = opts.includeDev !== false;
  const pkgs = lock?.packages && typeof lock.packages === 'object' ? lock.packages : null;
  if (pkgs) {
    const keyToRef = new Map(); const firstByName = new Map(); const pkgEntries = [];
    for (const [key, p] of Object.entries(pkgs)) {
      const idx = key.lastIndexOf('node_modules/');
      if (!key || !p || p.link || typeof p.version !== 'string' || idx < 0) continue;
      const name = p.name || key.slice(idx + 13);
      if (!firstByName.has(name)) firstByName.set(name, key);
      pkgEntries.push([key, p, name]);
    }
    const { wsShippedKeys, testOnlyKeys } = npmWorkspaceScope(pkgs, pkgJson, firstByName);
    for (const [key, p, name] of pkgEntries) {
      keyToRef.set(key, graph.addPkg('npm', name, p.version, lockRel, p.license || '', Boolean(p.dev || p.devOptional || testOnlyKeys.has(key)), key, p.integrity));
    }
    const depNames = (o, isRoot) => Object.keys({ ...(o.dependencies || {}), ...(o.optionalDependencies || {}), ...(o.peerDependencies || {}), ...(isRoot && includeDev ? (o.devDependencies || {}) : {}) });
    for (const dep of new Set([...depNames(pkgs[''] || {}, true), ...(pkgJson ? depNames(pkgJson, true) : [])])) {
      const t = resolveNpmKey(pkgs, '', dep, firstByName); if (t) graph.addEdge('root', keyToRef.get(t));
    }
    for (const k of wsShippedKeys) graph.addEdge('root', keyToRef.get(k));
    for (const [key, p] of Object.entries(pkgs)) {
      const fromRef = keyToRef.get(key);
      if (fromRef) for (const dep of depNames(p, false)) { const t = resolveNpmKey(pkgs, key, dep, firstByName); if (t) graph.addEdge(fromRef, keyToRef.get(t)); }
    }
    return { appName, count: keyToRef.size };
  }
  let count = 0;
  const walkV1 = (deps, parent) => {
    for (const [name, d] of Object.entries(deps || {})) {
      if (!d || typeof d.version !== 'string') continue;
      count += 1;
      const ref = graph.addPkg('npm', name, d.version, lockRel, d.license || '', d.dev, null, d.integrity);
      graph.addEdge(parent, ref); if (d.dependencies) walkV1(d.dependencies, ref);
    }
  };
  walkV1(lock?.dependencies, 'root');
  return { appName, count };
}

function parseComposerLock(lockText, manifestText, lockRel, graph, opts) {
  const lock = JSON.parse(lockText); const manifest = manifestText ? JSON.parse(manifestText) : null;
  const includeDev = opts.includeDev !== false;
  const allPkgs = [
    ...(Array.isArray(lock.packages) ? lock.packages.map((p) => ({ ...p, _dev: false })) : []),
    ...(includeDev && Array.isArray(lock['packages-dev']) ? lock['packages-dev'].map((p) => ({ ...p, _dev: true })) : []),
  ];
  const nameToRef = new Map(); const incoming = new Set();
  for (const p of allPkgs) if (p && typeof p.name === 'string') nameToRef.set(p.name.toLowerCase(), graph.addPkg('composer', p.name, String(p.version || 'unknown'), lockRel, p.license || '', p._dev));
  for (const p of allPkgs) {
    const fromRef = p && typeof p.name === 'string' ? nameToRef.get(p.name.toLowerCase()) : null;
    if (fromRef) for (const dep of Object.keys(p.require || {})) graph.addEdge(fromRef, nameToRef.get(dep.toLowerCase()), incoming);
  }
  if (manifest && typeof manifest === 'object') for (const dep of Object.keys({ ...(manifest.require || {}), ...(includeDev ? (manifest['require-dev'] || {}) : {}) })) graph.addEdge('root', nameToRef.get(dep.toLowerCase()));
  else graph.linkRootsIfNone([...nameToRef.values()], incoming);
  return { appName: manifest?.name || null, count: nameToRef.size };
}

function parseTomlPkgBlocks(text) {
  const out = [];
  for (const blk of String(text || '').split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const nameM = /^name\s*=\s*"([^"]+)"/m.exec(blk); const verM = /^version\s*=\s*"([^"]+)"/m.exec(blk);
    if (nameM && verM) { const licM = /^license\s*=\s*"([^"]+)"/m.exec(blk); out.push({ blk, name: nameM[1], version: verM[1], license: licM ? licM[1] : '' }); }
  }
  return out;
}

function parseCargoLock(lockText, tomlText, lockRel, graph) {
  const parsed = parseTomlPkgBlocks(lockText).map((p) => {
    const depsM = /^dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(p.blk);
    const deps = depsM ? [...depsM[1].matchAll(/"([^"]+)"/g)].map((m) => { const s = m[1].trim().split(/\s+/); return { name: s[0], version: s[1] && !s[1].startsWith('(') ? s[1] : null }; }) : [];
    return { ...p, deps };
  });
  let rootName = null; const tomlDeps = new Set(); let section = '';
  for (const raw of String(tomlText || '').split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim(); const secM = /^\[([^\]]+)\]$/.exec(line);
    if (secM) { section = secM[1].trim(); continue; }
    if (section === 'package') { const nm = /^name\s*=\s*"([^"]+)"/.exec(line); if (nm) rootName = nm[1]; }
    else if (/^(?:dev-|build-)?dependencies$/.test(section)) { const dm = /^([A-Za-z0-9_-]+)\s*=/.exec(line); if (dm) tomlDeps.add(dm[1]); }
  }
  const byNameVer = new Map(); const byName = new Map(); const incoming = new Set();
  for (const p of parsed) {
    if (rootName && p.name === rootName) continue;
    const ref = graph.addPkg('cargo', p.name, p.version, lockRel, p.license);
    byNameVer.set(`${p.name}@${p.version}`, ref); if (!byName.has(p.name)) byName.set(p.name, ref);
  }
  for (const p of parsed) {
    const fromRef = (rootName && p.name === rootName) ? 'root' : byNameVer.get(`${p.name}@${p.version}`);
    if (fromRef) for (const d of p.deps) graph.addEdge(fromRef, (d.version && byNameVer.get(`${d.name}@${d.version}`)) || byName.get(d.name), fromRef === 'root' ? null : incoming);
  }
  for (const d of tomlDeps) graph.addEdge('root', byName.get(d));
  if (!rootName && tomlDeps.size === 0) graph.linkRootsIfNone([...byNameVer.values()], incoming);
  return { appName: rootName, count: byNameVer.size };
}

function parseGoFiles(goModText, goSumText, lockRel, graph) {
  let appName = null; const seen = new Set(); let inReq = false;
  for (const raw of String(goModText || '').split(/\r?\n/)) {
    const trimmed = raw.trim(); const modM = /^module\s+(\S+)/.exec(trimmed);
    if (modM) { appName = modM[1]; continue; }
    if (/^require\s*\(/.test(trimmed)) { inReq = true; continue; }
    if (inReq && trimmed === ')') { inReq = false; continue; }
    const clean = raw.replace(/\/\/.*$/, '').trim();
    const m = /^(\S+)\s+(v[^\s]+)/.exec(inReq ? clean : (clean.startsWith('require ') ? clean.slice(8).trim() : ''));
    if (m) { seen.add(`${m[1]}@${m[2]}`); const ref = graph.addPkg('go', m[1], m[2], lockRel, ''); if (!/\/\/\s*indirect\b/.test(raw)) graph.addEdge('root', ref); }
  }
  for (const raw of String(goSumText || '').split(/\r?\n/)) {
    const m = /^(\S+)\s+(v?[^\s/]+)(?:\/go\.mod)?\s+/.exec(raw.trim());
    if (m && !seen.has(`${m[1]}@${m[2]}`)) { seen.add(`${m[1]}@${m[2]}`); const ref = graph.addPkg('go', m[1], m[2], lockRel, ''); if (!goModText) graph.addEdge('root', ref); }
  }
  return { appName, count: seen.size };
}

function parsePoetryLock(lockText, lockRel, graph) {
  const normPy = (s) => String(s || '').toLowerCase().replace(/[._-]+/g, '-');
  const parsed = parseTomlPkgBlocks(lockText).map((p) => {
    const deps = []; let inDeps = false;
    for (const raw of p.blk.split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, '').trim();
      if (/^\[package\.dependencies\]$/.test(line)) { inDeps = true; continue; }
      if (/^\[/.test(line)) { inDeps = false; continue; }
      if (inDeps) { const dm = /^([A-Za-z0-9._-]+)\s*=/.exec(line); if (dm) deps.push(normPy(dm[1])); }
    }
    return { ...p, norm: normPy(p.name), deps };
  });
  const byNorm = new Map(); const incoming = new Set();
  for (const p of parsed) byNorm.set(p.norm, graph.addPkg('pypi', p.name, p.version, lockRel, p.license));
  for (const p of parsed) for (const d of p.deps) graph.addEdge(byNorm.get(p.norm), byNorm.get(d), incoming);
  graph.linkRootsIfNone([...byNorm.values()], incoming);
  return { appName: null, count: byNorm.size };
}

function parseRequirementsTxt(text, lockRel, graph) {
  let count = 0;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.split('#')[0].trim();
    const m = (!line || line.startsWith('-')) ? null : /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*==\s*([^\s;]+)/.exec(line);
    if (m) { count += 1; graph.addEdge('root', graph.addPkg('pypi', m[1], m[2], lockRel, '')); }
  }
  return { appName: null, count };
}

function computeShortestPaths(nodes, edges) {
  const paths = new Map([['root', ['root']]]);
  const queue = ['root'];
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head];
    const curPath = paths.get(cur);
    for (const nxt of (edges.has(cur) ? [...edges.get(cur)].sort() : [])) {
      if (!paths.has(nxt) && nodes.has(nxt)) { paths.set(nxt, [...curPath, nodes.get(nxt).name]); queue.push(nxt); }
    }
  }
  return paths;
}

/** Each lock directory's own licence from its manifest, else the project-wide `fallback`. */
function rootLicenseByDir(byDir, fallback) {
  const out = new Map();
  for (const [dir, files] of byDir) {
    let raw = null;
    for (const f of ['package.json', 'composer.json']) {
      try { const j = files[f] ? JSON.parse(files[f].content) : null; raw = raw || licenseFieldToString(j); } catch { /* error-ok: an unparseable manifest names no licence */ }
    }
    raw = raw || fallback || null;
    if (raw) out.set(dir, classifySpdxLicense(normalizeLooseLicense(raw)));
  }
  return out;
}

/** Analyze an in-memory map of `{ relativePath: fileContent }` lockfiles offline. */
function analyzeLockfileContents(filesMap, opts = {}) {
  const graph = makeGraphBuilder();
  const parsedFiles = [];
  const notChecked = Array.isArray(opts.initialNotChecked) ? [...opts.initialNotChecked] : [];
  let appName = opts.appName || 'project';
  const byDir = new Map();
  for (const [rawKey, content] of Object.entries(filesMap || {})) {
    if (typeof content !== 'string') continue;
    const rel = rawKey.replace(/\\/g, '/').replace(/^\.\//, '');
    const dir = path.posix.dirname(rel);
    if (!byDir.has(dir)) byDir.set(dir, {});
    byDir.get(dir)[path.posix.basename(rel)] = { rel, content };
  }
  const run = (f, fn) => {
    try { const r = fn(); if (r.appName && appName === 'project') appName = r.appName; if (r.count > 0) parsedFiles.push(f.rel); }
    catch (err) { notChecked.push({ file: f.rel, reason: `parse failed: ${err.message}` }); }
  };
  for (const [dir, b] of [...byDir.entries()].sort((a, z) => a[0].localeCompare(z[0]))) {
    if (b['package-lock.json']) run(b['package-lock.json'], () => parseNpmLock(b['package-lock.json'].content, b['package.json']?.content, b['package-lock.json'].rel, graph, opts));
    if (b['pnpm-lock.yaml']) run(b['pnpm-lock.yaml'], () => parsePnpm(b['pnpm-lock.yaml'].content, b['pnpm-lock.yaml'].rel, graph, opts));
    if (b['yarn.lock']) run(b['yarn.lock'], () => parseYarn(b['yarn.lock'].content, b['yarn.lock'].rel, graph, opts, manifestsUnder(byDir, dir)));
    if (b['composer.lock']) run(b['composer.lock'], () => parseComposerLock(b['composer.lock'].content, b['composer.json']?.content, b['composer.lock'].rel, graph, opts));
    if (b['Cargo.lock']) run(b['Cargo.lock'], () => parseCargoLock(b['Cargo.lock'].content, b['Cargo.toml']?.content, b['Cargo.lock'].rel, graph));
    if (b['go.mod'] || b['go.sum']) { const f = b['go.mod'] || b['go.sum']; run(f, () => parseGoFiles(b['go.mod']?.content, b['go.sum']?.content, f.rel, graph)); }
    if (b['poetry.lock']) run(b['poetry.lock'], () => parsePoetryLock(b['poetry.lock'].content, b['poetry.lock'].rel, graph));
    if (b['requirements.txt']) run(b['requirements.txt'], () => parseRequirementsTxt(b['requirements.txt'].content, b['requirements.txt'].rel, graph));
  }
  const paths = computeShortestPaths(graph.nodes, graph.edges);
  const rootByDir = rootLicenseByDir(byDir, opts.rootLicense);
  const shippedOnly = opts.includeDevLicenses !== true;
  const unresolved = new Map();
  const packages = [...graph.nodes.values()].sort((a, b) => (a.bomRef < b.bomRef ? -1 : 1)).map((n) => {
    const hopPath = paths.get(n.bomRef) || [];
    const hops = hopPath.length > 0 ? hopPath.length - 1 : null;
    const devOnly = shippedOnly && n.dev;
    const res = n.licenseRaw === '' && !devOnly && typeof opts.resolveLicense === 'function' ? opts.resolveLicense(n) : null;
    const licenseRaw = res ? res.license : n.licenseRaw;
    const license = classifySpdxLicense(licenseRaw);
    const rootLic = rootByDir.get(path.posix.dirname(n.lockfile || '.')) || null;
    let exempt = null;
    if (devOnly) exempt = 'dev-only';
    else if ((license.category === 'strong-copyleft' || license.category === 'weak-copyleft') && rootLic && isCompatibleWithRoot(license, rootLic)) exempt = 'root-compatible';
    const notChecked = !devOnly && license.status === 'NOT CHECKED';
    if (notChecked) { if (!unresolved.has(n.lockfile)) unresolved.set(n.lockfile, []); unresolved.get(n.lockfile).push(`${n.name}@${n.version}`); }
    return { ...n, licenseRaw, ...(res ? { licenseSource: res.source } : {}), direct: hops === 1, hops, hopPath, license, exempt, notChecked, ...(exempt === 'root-compatible' ? { rootLicense: rootLic.normalized } : {}) };
  });
  for (const [file, names] of [...unresolved.entries()].sort((a, z) => a[0].localeCompare(z[0]))) {
    notChecked.push({ file, kind: 'licence-unresolved', count: names.length, names, reason: `licence not resolvable offline for ${names.length} package(s) (no licence in the lockfile; no node_modules/vendor manifest or LICENSE text on disk): ${names.slice(0, 5).join(', ')}${names.length > 5 ? ', ...' : ''}` });
  }
  const findings = [];
  const c = { strongCopyleft: 0, weakCopyleft: 0, permissive: 0, missingOrUnknown: 0, blocked: 0, advisory: 0, notCheckedPackages: 0, devOnly: 0, rootCompatible: 0 };
  for (const p of packages) {
    const cat = p.license.category;
    if (p.exempt === 'dev-only') { c.devOnly += 1; continue; }
    if (p.exempt === 'root-compatible') { c.rootCompatible += 1; continue; }
    if (p.notChecked) { c.notCheckedPackages += 1; continue; }
    if (cat === 'strong-copyleft') { c.strongCopyleft += 1; c.blocked += 1; }
    else if (cat === 'weak-copyleft') { c.weakCopyleft += 1; c.advisory += 1; }
    else if (cat === 'permissive') c.permissive += 1;
    else { c.missingOrUnknown += 1; if (p.license.status === 'ADVISORY') c.advisory += 1; }
    if (cat === 'strong-copyleft' || cat === 'weak-copyleft') {
      const strong = cat === 'strong-copyleft';
      const trail = p.hopPath.length > 0 ? p.hopPath.join(' -> ') : `${p.name} (indirect)`;
      findings.push({
        rule: strong ? 'license:strong-copyleft' : 'license:weak-copyleft', severity: strong ? 'error' : 'warning',
        status: p.license.status, category: cat, package: p.name, version: p.version, ecosystem: p.ecosystem,
        license: p.license.normalized, hops: p.hops, hopPath: p.hopPath, lockfile: p.lockfile,
        message: `${strong ? 'Strong' : 'Weak'} copyleft license ${p.license.normalized} on ${p.name}@${p.version} via ${trail}`,
      });
    }
  }
  const reportable = packages.filter((p) => !p.exempt && !p.notChecked && p.license.category !== 'permissive');
  const status = packages.length === 0 ? 'NOT CHECKED' : (c.strongCopyleft > 0 ? 'BLOCKED'
    : (c.weakCopyleft > 0 || c.advisory > 0 ? 'ADVISORY' : (c.permissive === 0 && c.missingOrUnknown === 0 ? 'NOT CHECKED' : (c.missingOrUnknown > 0 ? 'ADVISORY' : 'PASSED'))));
  const edges = ['root', ...packages.map((p) => p.bomRef)].map((ref) => ({ ref, dependsOn: graph.edges.has(ref) ? [...graph.edges.get(ref)].sort() : [] }));
  return {
    status, appName, parsedFiles: parsedFiles.sort(), ecosystems: [...new Set(packages.map((p) => p.ecosystem))].sort(),
    packages, reportable, edges, findings, summary: { totalPackages: packages.length, ...c, notCheckedFiles: notChecked.length }, notChecked,
  };
}

/** Discover and analyze all supported lockfiles under `targetDir` offline. */
function analyzeLicenseGraph(targetDir, opts = {}) {
  const collected = collectLockfilesFromDir(targetDir, opts);
  const fallbackName = typeof targetDir === 'string' && targetDir.trim() ? path.basename(path.resolve(targetDir)) : 'project';
  // Shipped-dependency manifests under vendor/ and node_modules/ (a plugin zip has these, not a lockfile).
  const vendor = collectVendorManifests(targetDir, { deadlineMs: opts.deadlineMs });
  const allLocks = { ...vendor.files, ...collected.filesMap };
  const graph = analyzeLockfileContents(allLocks, {
    ...opts, appName: opts.appName || fallbackName, initialNotChecked: [...collected.notChecked, ...vendor.notChecked, ...composerSubstitutionNotes(allLocks)],
    resolveLicense: opts.resolveLicense || createOfflineLicenseResolver(targetDir),
    rootLicense: opts.rootLicense === undefined ? detectRootLicense(targetDir) : opts.rootLicense,
  });
  return relabelGraph(graph, vendor.sources);
}
function deterministicUrnUuid(seed) {
  const h = crypto.createHash('sha256').update(seed).digest('hex');
  const variant = ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  return `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

/** Export a strict CycloneDX 1.6 JSON SBOM with SPDX licenses and dependency edges. */
function buildLicenseCycloneDxBom(graphResult, opts = {}) {
  const res = graphResult || { status: 'NOT CHECKED', appName: 'project', packages: [], edges: [], summary: {}, notChecked: [] };
  const components = (Array.isArray(res.packages) ? res.packages : []).map((pkg) => {
    const lic = pkg.license || classifySpdxLicense(pkg.licenseRaw);
    const licenses = lic.isSpdxExpression ? [{ expression: lic.normalized }]
      : (lic.isSpdxId ? [{ license: { id: lic.normalized } }] : [{ license: { name: lic.normalized || 'UNKNOWN' } }]);
    return {
      type: 'library', 'bom-ref': pkg.bomRef, name: pkg.name, version: pkg.version || 'unknown', purl: pkg.purl, licenses,
      properties: [
        { name: 'gatetest:license:category', value: lic.category },
        { name: 'gatetest:license:status', value: lic.status },
        { name: 'gatetest:license:ecosystem', value: pkg.ecosystem },
        ...(pkg.tooling ? [{ name: 'gatetest:license:tooling', value: 'package-manager' }] : []),
        ...(typeof pkg.hops === 'number' ? [{ name: 'gatetest:license:hops', value: String(pkg.hops) }] : []),
        ...(Array.isArray(pkg.hopPath) && pkg.hopPath.length > 0 ? [{ name: 'gatetest:license:hop-path', value: pkg.hopPath.join(' -> ') }] : []),
      ],
      ...(pkg.tooling ? { scope: 'excluded' } : (pkg.dev ? { scope: 'optional' } : {})),
      ...(hashFromIntegrity(pkg.integrity) ? { hashes: [hashFromIntegrity(pkg.integrity)] } : {}),
    };
  });
  const validRefs = new Set(['root', ...components.map((c) => c['bom-ref'])]);
  const edgeMap = new Map((Array.isArray(res.edges) ? res.edges : []).map((e) => [e.ref, (e.dependsOn || []).filter((d) => validRefs.has(d))]));
  const dependencies = ['root', ...components.map((c) => c['bom-ref'])].map((ref) => ({ ref, dependsOn: [...new Set(edgeMap.get(ref) || [])].sort() }));
  const s = res.summary || {};
  const appName = opts.appName || res.appName || 'project';
  const prop = (name, value) => ({ name, value: String(value) });
  return {
    bomFormat: 'CycloneDX', specVersion: '1.6', version: 1,
    serialNumber: deterministicUrnUuid(`license-sbom:${appName}:${components.map((c) => c['bom-ref']).join('\n')}`),
    metadata: {
      timestamp: opts.timestamp || new Date().toISOString(),
      tools: { components: [{ type: 'application', name: 'gatetest', version: opts.version || PKG_VERSION }] },
      component: { type: 'application', name: appName, 'bom-ref': 'root' },
      properties: [
        prop('gatetest:bom-kind', 'license-sbom'), prop('gatetest:license:status', res.status || 'NOT CHECKED'),
        prop('gatetest:license:strong-copyleft', s.strongCopyleft || 0), prop('gatetest:license:weak-copyleft', s.weakCopyleft || 0),
        prop('gatetest:license:permissive', s.permissive || 0), prop('gatetest:license:missing-or-unknown', s.missingOrUnknown || 0),
        ...(res.notChecked || []).map((nc) => prop('gatetest:license:not-checked', `${nc.file}: ${nc.reason}`)),
      ],
    },
    components, dependencies,
  };
}

module.exports = { analyzeLicenseGraph, analyzeLockfileContents, classifySpdxLicense, buildLicenseCycloneDxBom };
