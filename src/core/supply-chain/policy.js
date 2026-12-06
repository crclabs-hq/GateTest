/**
 * Dependency policy — a repository's own denylist, checked against manifests
 * AND lockfiles so a transitive package counts (GT recall #17804: Playwright
 * arrived in Tallrig through a dependency and no manifest line named it).
 *
 * Config (`.gatetest.json`):
 *   dependencyPolicy.deny:   [{ name, reason }]            name: exact, or "prefix*"
 *   dependencyPolicy.exempt: [{ name, owner, expires, reason }]
 *
 * An exemption silences one denied name until its expiry date (inclusive,
 * UTC). It needs an owner and a valid YYYY-MM-DD expiry; without both it is
 * INVALID and exempts nothing. Once expired it stops exempting and says so on
 * the denial. Pure functions over text: the module reads the files.
 *
 * Lockfiles read: package-lock.json, yarn.lock, pnpm-lock.yaml, bun.lock (text; binary bun.lockb is not read), poetry.lock,
 * uv.lock, Cargo.lock, go.sum, Gemfile.lock, composer.lock. Manifest kinds
 * with no extractor here are returned in `notChecked`, never skipped silently.
 */
'use strict';

const { parseBunLock } = require('../lockfiles/bun-lock');
const { parseJsonText } = require('../json-text');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function normName(ecosystem, name) {
  const n = String(name).trim().toLowerCase();
  return ecosystem === 'pypi' ? n.replace(/[-_.]+/g, '-') : n;
}

/** Validate config. Problems are returned, never dropped. */
function parsePolicy(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const problems = [];
  const deny = [];
  for (const d of Array.isArray(cfg.deny) ? cfg.deny : []) {
    const name = d && typeof d === 'object' ? d.name : typeof d === 'string' ? d : undefined;
    if (typeof name !== 'string' || !name.trim() || /\s/.test(name.trim())) {
      problems.push(`deny entry ${JSON.stringify(d)} has no usable "name"`);
      continue;
    }
    deny.push({ name: name.trim(), reason: d && typeof d.reason === 'string' && d.reason ? d.reason : 'denied by dependencyPolicy' });
  }
  const exempt = [];
  for (const e of Array.isArray(cfg.exempt) ? cfg.exempt : []) {
    const ok = e && typeof e === 'object' && typeof e.name === 'string' && e.name.trim()
      && typeof e.owner === 'string' && e.owner.trim()
      && typeof e.expires === 'string' && DATE_RE.test(e.expires) && !Number.isNaN(Date.parse(`${e.expires}T00:00:00Z`));
    if (!ok) {
      problems.push(`exempt entry ${JSON.stringify(e)} needs name, owner and expires (YYYY-MM-DD): it exempts nothing`);
      continue;
    }
    exempt.push({ name: e.name.trim(), owner: e.owner.trim(), expires: e.expires, reason: typeof e.reason === 'string' ? e.reason : '' });
  }
  return { deny, exempt, problems };
}

function matches(pattern, ecosystem, name) {
  const p = normName(ecosystem, pattern);
  const n = normName(ecosystem, name);
  return p.endsWith('*') ? n.startsWith(p.slice(0, -1)) : n === p;
}

/** The deny rule a package falls under, with its exemption state at `now`. */
function judge(policy, ecosystem, name, now = new Date()) {
  const rule = policy.deny.find((d) => matches(d.name, ecosystem, name));
  if (!rule) return null;
  const ex = policy.exempt.find((e) => matches(e.name, ecosystem, name));
  if (!ex) return { rule, state: 'denied' };
  const endOfDay = Date.parse(`${ex.expires}T23:59:59.999Z`);
  return endOfDay >= now.getTime() ? { rule, state: 'exempt', exemption: ex } : { rule, state: 'expired', exemption: ex };
}

/* ---------------------------------------------------------------- lockfile name extraction */

const out = (ecosystem, name, version) => ({ ecosystem, name, version: version || '' });

function npmLock(text) {
  const lock = JSON.parse(text);
  const found = [];
  if (lock.packages) {
    for (const [p, info] of Object.entries(lock.packages)) {
      const i = p.lastIndexOf('node_modules/');
      if (i === -1) continue;
      found.push(out('npm', info.name || p.slice(i + 13), info.version));
    }
  } else if (lock.dependencies) {
    const walk = (deps) => {
      for (const [n, info] of Object.entries(deps || {})) { found.push(out('npm', n, info.version)); walk(info.dependencies); }
    };
    walk(lock.dependencies);
  }
  return found;
}

function yarnLock(text) {
  const found = [];
  let header = null;
  for (const line of text.split(/\r?\n/)) {
    if (line && line[0] !== ' ' && line[0] !== '#' && line.endsWith(':')) {
      header = line.slice(0, -1).split(',')[0].trim().replace(/^"|"$/g, '');
      const at = header.lastIndexOf('@');
      header = at > 0 ? header.slice(0, at) : header;
    } else if (header) {
      const v = /^\s+version:?\s+"?([^"\s]+)"?/.exec(line);
      if (v) { found.push(out('npm', header, v[1])); header = null; }
    }
  }
  return found;
}

/** bun.lock (text, JSONC): read by the one reader; unreadable text is not checked, never empty. */
function bunLock(text) {
  const lock = parseBunLock(text);
  if (!lock.ok) throw new Error(lock.reason);
  return lock.packages.map((p) => out('npm', p.name, p.version));
}

function pnpmLock(text) {
  const found = [];
  let section = '';
  for (const line of text.split(/\r?\n/)) {
    const top = /^([a-z]+):\s*$/.exec(line);
    if (top) { section = top[1]; continue; }
    if (section !== 'packages' && section !== 'snapshots') continue;
    const m = /^ {2}'?\/?((?:@[^/@\s']+\/)?[^/@\s':]+)[@/]([^:'\s(]+)/.exec(line);
    if (m) { found.push(out('npm', m[1], m[2])); continue; }
    // `resolution: {integrity: sha512-...}` belongs to the package key above it: carried into SBOM hashes.
    const r = /^ {4}resolution:\s*\{[^}]*\bintegrity:\s*['"]?([^,}'"\s]+)/.exec(line);
    if (r && found.length > 0 && !found[found.length - 1].integrity) found[found.length - 1].integrity = r[1];
  }
  return found;
}

/** poetry.lock / uv.lock: `[[package]]` then `name = "x"` / `version = "y"`. */
function tomlPackages(text, ecosystem) {
  const found = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^\[\[package\]\]/.test(line)) { cur = {}; continue; }
    if (!cur) continue;
    const kv = /^(name|version)\s*=\s*"([^"]+)"/.exec(line);
    if (kv) cur[kv[1]] = kv[2];
    if (cur.name && cur.version) { found.push(out(ecosystem, cur.name, cur.version)); cur = null; }
  }
  return found;
}

function goSum(text) {
  const seen = new Set();
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\S+)\s+v?([^\s/]+)/.exec(line);
    if (m) seen.add(m[1]);
  }
  return [...seen].map((n) => out('go', n));
}

function gemfileLock(text) {
  const found = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^ {4}([A-Za-z0-9_.-]+) \(([^)]+)\)\s*$/.exec(line);
    if (m) found.push(out('rubygems', m[1], m[2]));
  }
  return found;
}

function composerLock(text) {
  const lock = JSON.parse(text);
  return [...(lock.packages || []), ...(lock['packages-dev'] || [])].map((p) => out('packagist', p.name, p.version));
}

const LOCKFILES = {
  'package-lock.json': npmLock,
  'yarn.lock': yarnLock,
  'pnpm-lock.yaml': pnpmLock,
  'bun.lock': bunLock,
  'poetry.lock': (t) => tomlPackages(t, 'pypi'),
  'uv.lock': (t) => tomlPackages(t, 'pypi'),
  'Cargo.lock': (t) => tomlPackages(t, 'cargo'),
  'go.sum': goSum,
  'Gemfile.lock': gemfileLock,
  'composer.lock': composerLock,
};

/** Package names in one lockfile; { notChecked } when the text cannot be read. */
function lockfilePackages(file, text) {
  const fn = LOCKFILES[file];
  if (!fn) return { notChecked: `no extractor for ${file}` };
  try { return fn(text); } catch (err) { return { notChecked: `${file} could not be parsed (${err.message})` }; }
}

/* ---------------------------------------------------------------- manifest name extraction */

function npmManifest(content) {
  const pkg = parseJsonText(content);
  const found = [];
  for (const b of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const [n, spec] of Object.entries(pkg[b] || {})) found.push({ ...out('npm', n, String(spec)), block: b });
  }
  return found;
}

function composerManifest(content) {
  const pkg = parseJsonText(content);
  const found = [];
  for (const b of ['require', 'require-dev']) {
    for (const [n, spec] of Object.entries(pkg[b] || {})) if (n.includes('/')) found.push({ ...out('packagist', n, String(spec)), block: b });
  }
  return found;
}

function pipManifest(content) {
  const found = [];
  for (const line of content.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(?:[=<>!~;@\s]|$)/.exec(line);
    if (m && !line.trim().startsWith('#') && !line.trim().startsWith('-')) found.push({ ...out('pypi', m[1], ''), block: 'requirements' });
  }
  return found;
}

function goManifest(content) {
  const found = [];
  for (const line of content.split(/\r?\n/)) {
    const m = /^\s*(?:require\s+)?([a-z0-9.-]+\.[a-z]{2,}\/\S+)\s+v\S+/i.exec(line);
    if (m) found.push({ ...out('go', m[1], ''), block: 'require' });
  }
  return found;
}

function cargoManifest(content) {
  const found = [];
  let inDeps = false;
  for (const line of content.split(/\r?\n/)) {
    const sec = /^\s*\[([^\]]+)\]/.exec(line);
    if (sec) { inDeps = /(^|\.)(dev-|build-)?dependencies$/.test(sec[1].trim()); continue; }
    const m = inDeps && /^\s*([A-Za-z0-9_-]+)\s*=/.exec(line);
    if (m) found.push({ ...out('cargo', m[1], ''), block: 'dependencies' });
  }
  return found;
}

function gemfileManifest(content) {
  const found = [];
  for (const line of content.split(/\r?\n/)) {
    const m = /^\s*gem\s+['"]([^'"]+)['"]/.exec(line);
    if (m) found.push({ ...out('rubygems', m[1], ''), block: 'Gemfile' });
  }
  return found;
}

const MANIFESTS = { npm: npmManifest, composer: composerManifest, pip: pipManifest, go: goManifest, cargo: cargoManifest, bundler: gemfileManifest };

/** Declared names in one manifest; { notChecked } for a kind with no extractor. */
function manifestPackages(kind, content) {
  const fn = MANIFESTS[kind];
  if (!fn) return { notChecked: `manifest kind "${kind}" has no policy extractor` };
  try { return fn(content); } catch (err) { return { notChecked: `${kind} manifest could not be parsed (${err.message})` }; }
}

module.exports = { parsePolicy, judge, lockfilePackages, manifestPackages, LOCKFILES, MANIFESTS, matches };
