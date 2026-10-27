#!/usr/bin/env node
'use strict';
// =============================================================================
// docs-audit-deps — the parser the docs audit needs, installed to the repo's
// own lockfile hashes.
//
// The "Blocking on Craig" job installs nothing, but doc-truth's cadence checker
// parses workflow YAML (js-yaml). A full `npm ci` for one parser costs minutes,
// and a bare `npm install js-yaml@x` checks the tarball against the registry's
// own packument, not against package-lock.json, and leaves its dependencies
// floating (review of PR 7176). So this writes a package.json and a
// package-lock.json holding only the closure of the named packages, copied
// entry for entry (version, resolved, integrity) from the repo lockfile, into a
// temp prefix; `npm ci --ignore-scripts` there then refuses any tarball whose
// hash differs.
//
// Usage: node scripts/ops/docs-audit-deps.js <outDir> [package ...]   (default: js-yaml)
// Exit 0 = files written; 2 = not checked (no lockfile, or a package or one of
// its dependencies missing from it), with the reason on stderr.
// =============================================================================

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const KEEP = ['version', 'resolved', 'integrity', 'license', 'dependencies', 'engines', 'bin'];

/** The lockfile entries for `roots` and everything they depend on, or {missing} when one is absent. */
function lockClosure(lock, roots) {
  const all = (lock && lock.packages) || {};
  const out = {};
  const queue = [...roots];
  while (queue.length) {
    const name = queue.shift();
    const key = `node_modules/${name}`;
    if (out[key]) continue;
    const entry = all[key];
    if (!entry || !entry.version || !entry.integrity) return { missing: name };
    out[key] = Object.fromEntries(KEEP.filter((k) => entry[k] !== undefined).map((k) => [k, entry[k]]));
    queue.push(...Object.keys(entry.dependencies || {}));
  }
  return { packages: out };
}

/** The package.json and package-lock.json for a prefix holding exactly `roots`. */
function prefixFiles(lock, roots) {
  const closure = lockClosure(lock, roots);
  if (closure.missing) return closure;
  const dependencies = Object.fromEntries(roots.map((n) => [n, closure.packages[`node_modules/${n}`].version]));
  const pkg = { name: 'docs-audit-deps', version: '0.0.0', private: true, dependencies };
  const lockOut = { name: pkg.name, version: pkg.version, lockfileVersion: 3, requires: true, packages: { '': { name: pkg.name, version: pkg.version, dependencies }, ...closure.packages } };
  return { pkg, lock: lockOut };
}

function main(argv) {
  const [outDir, ...names] = argv;
  if (!outDir) {
    process.stderr.write('usage: docs-audit-deps.js <outDir> [package ...]\n');
    return 2;
  }
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  } catch (err) {
    process.stderr.write(`docs-audit-deps: NOT CHECKED — cannot read package-lock.json (${err.message})\n`);
    return 2;
  }
  const files = prefixFiles(lock, names.length ? names : ['js-yaml']);
  if (files.missing) {
    process.stderr.write(`docs-audit-deps: NOT CHECKED — ${files.missing} has no pinned entry (version + integrity) in package-lock.json\n`);
    return 2;
  }
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'package.json'), `${JSON.stringify(files.pkg, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, 'package-lock.json'), `${JSON.stringify(files.lock, null, 2)}\n`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { lockClosure, prefixFiles, main };
