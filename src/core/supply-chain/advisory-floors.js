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

function readLock(root) {
  const lockPath = path.join(root, 'package-lock.json');
  if (!fs.existsSync(lockPath)) return { reason: 'no package-lock.json (yarn.lock and pnpm-lock.yaml are not parsed for advisory floors)' };
  let lock;
  try { lock = JSON.parse(fs.readFileSync(lockPath, 'utf-8')); } catch { return { reason: 'package-lock.json is not valid JSON' }; }
  if (!lock || typeof lock.packages !== 'object' || lock.packages === null) {
    return { reason: 'package-lock.json has no "packages" map (lockfileVersion 1 is not supported)' };
  }
  return { lock };
}

function mentionsTracked(root) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'));
    const all = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies };
    return ADVISORIES.some((a) => a.package in all);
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

function checkAdvisoryFloors(root, advisories = ADVISORIES) {
  const { lock, reason } = readLock(root);
  if (!lock) return mentionsTracked(root) ? { state: 'not_checked', reason, findings: [] } : { state: 'ok', findings: [], silent: true };
  const entries = [];
  for (const [p, info] of Object.entries(lock.packages)) {
    const name = p ? nameOf(p) : null;
    if (name && info && typeof info.version === 'string') entries.push({ name, version: info.version, path: p });
  }
  const unparsed = [];
  const findings = advisories.flatMap((a) => findingsFor(a, entries, unparsed));
  return { state: 'ok', findings, unparsed };
}

module.exports = { ADVISORIES, checkAdvisoryFloors };
