/**
 * What the OSV lookup (src/modules/cve-feed.js) can and cannot read, stated.
 *
 * One definition of three things, so the module never answers "No lockfile found" about a repo
 * that has one (measured 2026-11-22 on 20 public repos: 11 had a lockfile and read as skipped):
 *   - READ_LOCKFILES: file names whose packages are looked up (the extractors are
 *     `lockfilePackages` in ./policy.js, the one lockfile reader; this file only names them);
 *   - UNREAD_LOCKFILES: lockfile formats that exist but are not read yet, each reported
 *     NOT CHECKED with "lockfile format <name> is not read yet";
 *   - manifests: a dependency manifest with no readable lockfile is NOT CHECKED, and only a
 *     tree with no dependency manifest at all is "not applicable".
 * Pure functions over a file list and a reader; no walk of its own.
 */
'use strict';

const path = require('path');

const READ_LOCKFILES = [
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'poetry.lock', 'uv.lock',
  'composer.lock', 'go.sum', 'go.mod', 'Cargo.lock', 'Gemfile.lock', 'requirements.txt', 'pom.xml',
];

/** Manifests that are also read directly when pinned; zero dependencies in them is not a broken lockfile. */
const MANIFEST_LOCKFILES = new Set(['requirements.txt', 'go.mod', 'pom.xml']);

/**
 * The bound on reading ONE lockfile, separate from the general per-file limit (source files: 1 MB).
 * Real lockfiles reach 5-20 MB; 32 MB covers them with headroom. Measured 2026-11-23 on a generated
 * 20 MB package-lock.json: see tests/cve-feed-large-lockfile.test.js and the commit message.
 */
const LOCKFILE_MAX_BYTES = 32 * 1024 * 1024;

/** Strip XML comments (`<!-- ... -->`) in linear time so commented-out tags are never read. */
function stripXmlComments(text) {
  let out = '';
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf('<!--', pos);
    if (start === -1) { out += text.slice(pos); break; }
    out += text.slice(pos, start);
    const end = text.indexOf('-->', start + 4);
    if (end === -1) break;
    pos = end + 3;
  }
  return out;
}

/** Ecosystem (OSV name) a lockfile's packages belong to; null for a name that is not a read lockfile. */
function lockfileEcosystem(base) {
  if (['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock'].includes(base)) return 'npm';
  if (['poetry.lock', 'uv.lock'].includes(base) || /^requirements.*\.txt$/i.test(base)) return 'PyPI';
  return {
    'composer.lock': 'Packagist',
    'go.sum': 'Go',
    'go.mod': 'Go',
    'Cargo.lock': 'crates.io',
    'Gemfile.lock': 'RubyGems',
    'pom.xml': 'Maven',
  }[base] || null;
}

/** Lockfile formats seen in repositories that this module has no reader for. */
const UNREAD_LOCKFILES = [
  'bun.lockb', 'npm-shrinkwrap.json', 'Pipfile.lock', 'pdm.lock', 'gradle.lockfile', 'pubspec.lock',
  'mix.lock', 'Podfile.lock', 'packages.lock.json', 'Package.resolved', 'conan.lock',
];

/** File extensions the one project walk is asked for (lockfiles and manifests). */
const WALK_EXTENSIONS = ['.json', '.lock', '.lockb', '.lockfile', '.yaml', '.sum', '.txt', '.toml', '.xml', '.gradle', '.kts', '.mod', '.resolved', ''];

/** Ecosystem (as the OSV query names it) -> how a manifest of that family declares dependencies. */
const FAMILIES = [
  { ecosystem: 'npm', label: 'npm', match: (b) => b === 'package.json', declares: (t) => npmDeclares(t) },
  { ecosystem: 'PyPI', label: 'PyPI', match: (b, rp) => /^requirements[^/]*\.txt$/i.test(b) || /(?:^|\/)requirements\/[^/]+\.txt$/i.test(rp || '') || b === 'pyproject.toml' || b === 'Pipfile',
    declares: (t, b) => (b === 'pyproject.toml' ? pyprojectDeclares(t) : b === 'Pipfile' ? /^\[packages\]/m.test(t) : /^\s*[A-Za-z0-9]/m.test(t)) },
  { ecosystem: 'Go', label: 'Go', match: (b) => b === 'go.mod', declares: (t) => /^\s*require\b/m.test(t) },
  { ecosystem: 'crates.io', label: 'Rust', match: (b) => b === 'Cargo.toml', declares: (t) => /^\[(?:target\.[^\]]*\.)?(?:workspace\.|dev-|build-)?dependencies/m.test(t) },
  { ecosystem: 'RubyGems', label: 'Ruby', match: (b) => b === 'Gemfile', declares: (t) => /^\s*gem\s+['"]/m.test(t) },
  { ecosystem: 'Packagist', label: 'PHP', match: (b) => b === 'composer.json', declares: (t) => /"require(?:-dev)?"\s*:\s*\{\s*"/.test(t) },
  { ecosystem: 'Maven', label: 'Java', match: (b) => b === 'pom.xml' || /^build\.gradle(\.kts)?$/.test(b),
    declares: (t, b) => (b === 'pom.xml' ? /<dependency\b/i.test(stripXmlComments(t)) : true),
    unreadable: (b) => /^build\.gradle(\.kts)?$/.test(b) },
];

function npmDeclares(text) {
  try {
    const pkg = JSON.parse(text);
    return ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
      .some((k) => pkg[k] && typeof pkg[k] === 'object' && Object.keys(pkg[k]).length > 0);
  } catch { return true; } // an unparseable manifest is not proof it declares nothing
}

const PY_DEP_TABLE_RE = /^\s*\[\s*(?:tool\.poetry\.(?:[\w.-]+\.)?dependencies(?:\s*\.\s*["']?([\w.-]+)["']?)?|dependency-groups)\s*\]/;

/** A pyproject declares a dependency when some entry names a package: poetry's `python` constraint is not one. */
function pyprojectDeclares(text) {
  if (/\bdependencies\s*=/.test(text)) return true;
  let inTable = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      const table = PY_DEP_TABLE_RE.exec(line);
      if (table && table[1] && table[1] !== 'python') return true;
      inTable = Boolean(table && !table[1]);
    } else if (inTable) {
      const entry = /^\s*["']?([\w-]+)["']?\s*[.=](.*)$/.exec(line);
      if (entry && entry[1] !== 'python' && !/^\s*\[\s*\]/.test(entry[2])) return true;
    }
  }
  return false;
}

const rel = (root, file) => path.relative(root, file).split(path.sep).join('/');

/**
 * @param {string} root      scanned project root
 * @param {string[]} files   absolute paths from the one project walk
 * @param {object[]} deps    pinned dependencies already read ({ ecosystem, ... })
 * @param {(file: string) => string|null} read  reads a file's text, null when unreadable
 * @returns {{ unreadFormats: {path:string,name:string}[], noLockfile: {label:string,manifests:string[]}[], hasManifest: boolean, hasLockfile: boolean }}
 */
function lockfileCoverage(root, files, deps, read) {
  const unreadFormats = [];
  const byEcosystem = new Set(deps.map((d) => d.ecosystem));
  const manifests = new Map(); // ecosystem -> relative manifest paths that declare dependencies
  let hasLockfile = false;
  for (const f of files) {
    const base = path.basename(f);
    const rp = rel(root, f);
    if (UNREAD_LOCKFILES.includes(base)) { unreadFormats.push({ path: rp, name: base }); hasLockfile = true; continue; }
    if (READ_LOCKFILES.includes(base) && !MANIFEST_LOCKFILES.has(base)) hasLockfile = true;
    for (const fam of FAMILIES) {
      if (!fam.match(base, rp)) continue;
      const isUnreadable = typeof fam.unreadable === 'function' ? fam.unreadable(base) : Boolean(fam.unreadable);
      const text = isUnreadable ? '' : read(f);
      if (text === null || !fam.declares(text, base)) continue;
      if (!manifests.has(fam.ecosystem)) manifests.set(fam.ecosystem, []);
      manifests.get(fam.ecosystem).push(rp);
    }
  }
  const noLockfile = [];
  for (const fam of FAMILIES) {
    const found = manifests.get(fam.ecosystem);
    if (found && !byEcosystem.has(fam.ecosystem)) noLockfile.push({ ecosystem: fam.ecosystem, label: fam.label, manifests: found.sort() });
  }
  return { unreadFormats, noLockfile, hasManifest: manifests.size > 0, hasLockfile };
}

module.exports = { READ_LOCKFILES, UNREAD_LOCKFILES, WALK_EXTENSIONS, LOCKFILE_MAX_BYTES, lockfileEcosystem, lockfileCoverage, stripXmlComments };
