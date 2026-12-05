'use strict';

/**
 * Offline licence resolution for lockfile entries that carry no licence
 * (npm v1 lockfiles and Go modules never do). Zero network egress: it reads
 * only what is already on disk, in this order, and the first hit wins:
 *   1. node_modules/<pkg>/package.json `license` / `licenses` (version must match the lock)
 *   2. vendor/<pkg>/composer.json `license`
 *   3. Go: vendor/<module>/LICENSE*, then $GOMODCACHE/<module>@<version>/LICENSE*
 *      (only when that directory already exists)
 *   4. a LICENSE/COPYING file in the package directory, matched against a small
 *      fingerprint list of licence texts
 * Nothing resolved returns null, and the caller reports NOT CHECKED, never a
 * guess. A text that matches two different licences resolves to nothing.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_FILE_BYTES = 256 * 1024;
const LICENSE_FILE_RE = /^(?:licen[cs]e|copying|unlicense)(?:[-_.].*)?$/i;

function readRegularFileNoFollow(filePath, maxBytes) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (st.size > maxBytes) return { ok: false, reason: `exceeds ${maxBytes} byte cap (${st.size} bytes)` };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) { return { ok: false, reason: (err && err.code) || 'read-error' }; }
  finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* error-ok: fd close cleanup */ } } }
}

/**
 * Licence texts to SPDX ids. Each entry: every `all` phrase present. `head`
 * entries match the first 400 characters only: the GPL family texts name each
 * other in their bodies, so only the title block tells them apart.
 */
const FINGERPRINTS = Object.freeze([
  { id: 'AGPL-3.0-only', head: true, all: ['gnu affero general public license', 'version 3, 19 november 2007'] },
  { id: 'LGPL-3.0-only', head: true, all: ['gnu lesser general public license', 'version 3, 29 june 2007'] },
  { id: 'LGPL-2.1-only', head: true, all: ['gnu lesser general public license', 'version 2.1, february 1999'] },
  { id: 'GPL-3.0-only', head: true, all: ['gnu general public license', 'version 3, 29 june 2007'] },
  { id: 'GPL-2.0-only', head: true, all: ['gnu general public license', 'version 2, june 1991'] },
  { id: 'MPL-2.0', head: true, all: ['mozilla public license', 'version 2.0'] },
  { id: 'Apache-2.0', head: true, all: ['apache license', 'version 2.0, january 2004'] },
  { id: 'ISC', all: ['permission to use, copy, modify, and/or distribute this software for any purpose with or without fee'] },
  { id: 'MIT', all: ['permission is hereby granted, free of charge, to any person obtaining a copy', 'the above copyright notice and this permission notice shall be included'] },
  { id: 'BSD-3-Clause', none: ['all advertising materials'], all: ['redistribution and use in source and binary forms', 'neither the name of'] },
  { id: 'BSD-2-Clause', none: ['neither the name of', 'all advertising materials'], all: ['redistribution and use in source and binary forms', 'redistributions in binary form must reproduce'] },
]);

/** The SPDX id a licence text declares, or null when no text matches or two different ones do. */
function matchLicenseText(text) {
  const norm = String(text || '').toLowerCase().replace(/\s+/g, ' ');
  const head = norm.slice(0, 400);
  const hits = FINGERPRINTS.filter((f) => f.all.every((p) => (f.head ? head : norm).includes(p)) && !(f.none || []).some((p) => norm.includes(p)));
  const ids = [...new Set(hits.map((h) => h.id))];
  return ids.length === 1 ? ids[0] : null;
}

/** Normalise a package.json / composer.json licence field to one SPDX expression string. */
function licenseFieldToString(manifest) {
  if (!manifest || typeof manifest !== 'object') return null;
  const one = (v) => (typeof v === 'string' ? v.trim() : (v && typeof v.type === 'string' ? v.type.trim() : ''));
  const parts = [manifest.license, ...(Array.isArray(manifest.licenses) ? manifest.licenses : [])]
    .flatMap((v) => (Array.isArray(v) ? v : [v])).map(one).filter(Boolean);
  return parts.length > 0 ? [...new Set(parts)].join(' OR ') : null;
}

function readJson(file) {
  const r = readRegularFileNoFollow(file, MAX_FILE_BYTES);
  if (!r.ok) return null;
  try { return JSON.parse(r.content); } catch { return null; }
}

/** Fingerprint the LICENSE file(s) in one package directory. Two files that disagree resolve to nothing. */
function licenseFromDirectory(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return null; }
  const ids = new Set();
  for (const name of names.filter((n) => LICENSE_FILE_RE.test(n)).sort()) {
    const r = readRegularFileNoFollow(path.join(dir, name), MAX_FILE_BYTES);
    const id = r.ok ? matchLicenseText(r.content) : null;
    if (id) ids.add(id);
  }
  return ids.size === 1 ? [...ids][0] : null;
}

/** Go's module-cache escaping: an upper-case letter becomes `!` plus its lower-case letter. */
const goEscape = (s) => String(s).replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`);

function goModCache() {
  const dir = process.env.GOMODCACHE
    || path.join((process.env.GOPATH || '').split(path.delimiter)[0] || path.join(os.homedir(), 'go'), 'pkg', 'mod');
  try { return fs.statSync(dir).isDirectory() ? dir : null; } catch { return null; }
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveNpm(lockDir, node) {
  const rel = node.installRel || `node_modules/${node.name}`;
  const dir = path.join(lockDir, rel);
  if (!inside(lockDir, dir)) return null;
  const manifest = readJson(path.join(dir, 'package.json'));
  if (manifest && typeof manifest.version === 'string' && manifest.version !== node.version) return null;
  const field = licenseFieldToString(manifest);
  if (field) return { license: field, source: `${rel}/package.json` };
  const id = manifest ? licenseFromDirectory(dir) : null;
  return id ? { license: id, source: `${rel}/LICENSE (text fingerprint)` } : null;
}

function resolveComposer(lockDir, node) {
  const dir = path.join(lockDir, 'vendor', node.name);
  if (!inside(lockDir, dir)) return null;
  const field = licenseFieldToString(readJson(path.join(dir, 'composer.json')));
  if (field) return { license: field, source: `vendor/${node.name}/composer.json` };
  const id = licenseFromDirectory(dir);
  return id ? { license: id, source: `vendor/${node.name}/LICENSE (text fingerprint)` } : null;
}

function resolveGo(lockDir, node, cache) {
  const candidates = [path.join(lockDir, 'vendor', node.name)];
  if (cache) candidates.push(path.join(cache, `${goEscape(node.name)}@${node.version}`));
  for (const dir of candidates) {
    if (!inside(lockDir, dir) && !(cache && dir.startsWith(cache))) continue;
    const id = licenseFromDirectory(dir);
    if (id) return { license: id, source: `${dir === candidates[0] ? 'vendor' : 'GOMODCACHE'}/${node.name}/LICENSE (text fingerprint)` };
  }
  return null;
}

/**
 * Build a resolver bound to one project root. `node` is a lockfile graph node
 * ({ name, version, ecosystem, lockfile, installRel? }); the result is
 * { license, source } or null (NOT CHECKED: not resolvable offline).
 */
function createOfflineLicenseResolver(rootDir) {
  let root;
  try { root = fs.realpathSync(rootDir); } catch { return () => null; }
  const cache = goModCache();
  return (node) => {
    const lockDir = path.join(root, path.dirname(node.lockfile || '.'));
    if (!inside(root, lockDir) && lockDir !== root) return null;
    if (node.ecosystem === 'npm') return resolveNpm(lockDir, node);
    if (node.ecosystem === 'composer') return resolveComposer(lockDir, node);
    if (node.ecosystem === 'go') return resolveGo(lockDir, node, cache);
    return null;
  };
}

/** The project's own licence: manifest field, WordPress plugin header, readme.txt, then LICENSE text. */
function detectRootLicense(rootDir) {
  for (const f of ['package.json', 'composer.json']) {
    const v = licenseFieldToString(readJson(path.join(rootDir, f)));
    if (v) return v;
  }
  let names = [];
  try { names = fs.readdirSync(rootDir); } catch { return null; }
  for (const n of names.filter((x) => /\.php$/i.test(x) || /^readme\.(?:txt|md)$/i.test(x)).sort()) {
    const r = readRegularFileNoFollow(path.join(rootDir, n), MAX_FILE_BYTES);
    const m = r.ok ? /^[ \t*#]*License(?: URI)?\s*:\s*(.+)$/im.exec(r.content.slice(0, 8192)) : null;
    if (m && !/^https?:/i.test(m[1].trim())) return m[1].trim();
  }
  return licenseFromDirectory(rootDir);
}

module.exports = { createOfflineLicenseResolver, detectRootLicense, matchLicenseText, licenseFieldToString, readRegularFileNoFollow, FINGERPRINTS };
