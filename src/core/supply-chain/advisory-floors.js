/**
 * Advisory companion floors: an advisory can be fixed in package A only when
 * package B (which A permits at an older version) is also at a minimum. A scan
 * keyed on A alone reports the repo clean while B is still the vulnerable part.
 *
 * Data-driven: add an entry to ADVISORIES, nothing else. checkAdvisoryFloors()
 * reads the root package-lock.json (npm lockfileVersion 2/3) and answers one of
 * three states: 'ok' (with findings, possibly none) or 'not_checked' (with the
 * reason). It never throws and never reports clean for a lockfile it cannot read.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { satisfies } = require('./semver-lite');

const ADVISORIES = [
  {
    id: 'GHSA-2464-fhr4-w9xw',
    summary: 'unauthenticated RCE in the Next.js Image Optimization API through sharp (glibc Linux, SVG input)',
    package: 'next',
    affected: '>=10.0.0 <=15.5.27 || >=16.0.0 <=16.4.0',
    fixedIn: '15.5.28 or 16.4.1',
    companions: [
      // next 15.5.28 still allows sharp ^0.34.3, so bumping next alone leaves the hole open.
      { package: 'sharp', min: '0.35.5' },
    ],
  },
];

/** Last node_modules/ segment of a lockfile path is the package name. */
function nameOf(pkgPath) {
  const i = pkgPath.lastIndexOf('node_modules/');
  return i === -1 ? null : pkgPath.slice(i + 'node_modules/'.length);
}

/** Parse one lockfile. { packages } or { reason }. */
function readLock(lockPath) {
  let lock;
  try { lock = JSON.parse(fs.readFileSync(lockPath, 'utf-8')); } catch { return { reason: 'not valid JSON' }; }
  if (!lock || typeof lock.packages !== 'object' || lock.packages === null) {
    return { reason: 'no "packages" map (lockfileVersion 1 is not supported)' };
  }
  return { packages: lock.packages };
}

function manifestTracks(manifestPath, advisories) {
  try {
    const pkg = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    const all = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies };
    return advisories.some((a) => a.package in all || a.companions.some((c) => c.package in all));
  } catch { return false; }
}

function findingsFor(adv, entries, unparsed) {
  const out = [];
  for (const nx of entries.filter((e) => e.name === adv.package)) {
    const hit = satisfies(nx.version, adv.affected);
    if (hit === null) { unparsed.push(`${adv.package}@${nx.version} at ${nx.path}`); continue; }
    if (hit) {
      out.push({ advisory: adv.id, kind: 'affected', pkg: adv.package, version: nx.version, path: nx.path, adv });
      continue;
    }
    for (const c of adv.companions) {
      for (const e of entries.filter((x) => x.name === c.package)) {
        const ok = satisfies(e.version, `>=${c.min}`);
        if (ok === null) unparsed.push(`${c.package}@${e.version} at ${e.path}`);
        else if (!ok) out.push({ advisory: adv.id, kind: 'companion', pkg: c.package, version: e.version, path: e.path, min: c.min, via: nx, adv });
      }
    }
  }
  return out;
}

function entriesOf(packages, rel) {
  const entries = [];
  for (const [p, info] of Object.entries(packages)) {
    const name = p ? nameOf(p) : null;
    if (!name || !info) continue;
    const version = typeof info.version === 'string' && !info.link ? info.version : null;
    entries.push({ name, version, path: rel ? `${rel}/${p}` : p });
  }
  return entries;
}

const posix = (p) => p.split(path.sep).join('/');
const relDir = (root, file) => posix(path.relative(root, path.dirname(file)));
const label = (root, file) => posix(path.relative(root, file));

/** Does a lockfile sit in dir or an ancestor of it (workspace root)? */
function covered(dir, lockDirs) {
  for (let d = dir; ; d = path.posix.dirname(d)) {
    if (lockDirs.has(d === '.' ? '' : d)) return true;
    if (d === '.' || d === '' || d === '/') return false;
  }
}

/**
 * files: absolute paths from the project's one file walk (BaseModule._collectFiles);
 * every package.json and package-lock.json in it is judged, each lockfile on its own.
 * Returns { findings, unparsed, notChecked: [{path, reason}] }; nothing is ever silently skipped.
 */
function checkAdvisoryFloors(root, files, advisories = ADVISORIES) {
  const findings = [];
  const unparsed = [];
  const notChecked = [];
  const locks = files.filter((f) => path.basename(f) === 'package-lock.json');
  const manifests = files.filter((f) => path.basename(f) === 'package.json');
  const lockDirs = new Set(locks.map((f) => relDir(root, f)));
  for (const lock of locks) {
    const { packages, reason } = readLock(lock);
    const rel = relDir(root, lock);
    if (!packages) {
      if (manifestTracks(path.join(path.dirname(lock), 'package.json'), advisories)) notChecked.push({ path: label(root, lock), reason });
      continue;
    }
    const entries = entriesOf(packages, rel);
    const tracked = new Set(advisories.flatMap((a) => [a.package, ...a.companions.map((c) => c.package)]));
    for (const e of entries) if (e.version === null && tracked.has(e.name)) unparsed.push(`${e.name} (no resolved version) at ${e.path}`);
    findings.push(...advisories.flatMap((a) => findingsFor(a, entries.filter((e) => e.version !== null), unparsed)));
  }
  for (const m of manifests) {
    const dir = relDir(root, m);
    if (manifestTracks(m, advisories) && !covered(dir, lockDirs)) {
      notChecked.push({ path: label(root, m), reason: 'names a tracked package but no package-lock.json covers it (yarn.lock and pnpm-lock.yaml are not parsed for advisory floors)' });
    }
  }
  return { findings, unparsed, notChecked };
}

module.exports = { ADVISORIES, checkAdvisoryFloors };
