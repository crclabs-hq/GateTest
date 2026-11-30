'use strict';
/**
 * Judges where a lockfile entry's `resolved` URL points, against the registry set the repo
 * itself declares (.npmrc, .yarnrc.yml), plus the transport of git pins. One home for both
 * decisions; pkg-supply-chain-prover.js imports it. Zero network: the standing is decided
 * from the lockfile's own evidence.
 *
 * Standing of an off-registry https host that is not in config:
 *  - BLOCKED when the package name has the public-registry shape (unscoped, or a scope with no
 *    private registry mapped) AND the lockfile otherwise resolves from the public registries,
 *    so one foreign host is an anomaly inside a public-registry lockfile (dependency
 *    confusion / lockfile injection, which keeps a valid integrity for the attacker tarball).
 *  - ADVISORY otherwise (a lockfile wholly on one mirror whose config lives outside the repo).
 * Local `file:` paths and workspace links are a separate category and never host-judged.
 * A registry host is host plus port: registry.npmjs.org:4873 is another service, so off-registry.
 * Only package-lock.json is parsed today; a yarn.lock or pnpm-lock.yaml beside the scan reports
 * NOT CHECKED (resolved host) via withHostNotChecked, never a pass.
 */
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC_HOSTS = Object.freeze(['registry.npmjs.org', 'registry.yarnpkg.com']);
const CODE_HOSTS = new Set(['codeload.github.com', 'github.com', 'gitlab.com', 'bitbucket.org']);
const HEX40_RE = /^[0-9a-f]{40}$/i;
const CONFIG_FILES = ['.npmrc', '.yarnrc.yml'];
const MAX_CONFIG_BYTES = 256 * 1024;

const hostOf = (value) => {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.host.toLowerCase() : null;
  } catch { return null; }
};
const unquote = (s) => s.trim().replace(/^["']|["']$/g, '');

function parseNpmrc(text) {
  const hosts = []; const scopes = new Set();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim(); const value = unquote(line.slice(eq + 1));
    if (key !== 'registry' && !/^@[^:]+:registry$/.test(key)) continue;
    const host = value.includes('${') ? null : hostOf(value);
    if (!host) return { error: `unresolvable ${key} value` };
    hosts.push(host);
    if (key !== 'registry') scopes.add(key.split(':')[0]);
  }
  return { hosts, scopes };
}

function parseYarnrc(text) {
  const hosts = []; const scopes = new Set(); let scope = null;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const m = /^( *)([^:]+):\s*(.*)$/.exec(raw);
    if (!m) continue;
    const key = unquote(m[2]); const value = unquote(m[3]);
    if (m[1].length === 0) scope = null;
    else if (m[1].length === 2 && value === '' && key !== 'npmScopes') { scope = key; continue; }
    if (key !== 'npmRegistryServer') continue;
    const host = value.includes('${') ? null : hostOf(value);
    if (!host) return { error: 'unresolvable npmRegistryServer value' };
    hosts.push(host);
    if (scope) scopes.add(`@${scope.replace(/^@/, '')}`);
  }
  return { hosts, scopes };
}

function readConfigFile(file, name) {
  let text;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return { error: `${name} unreadable (not a regular file or too large)` };
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    return { error: `${name} unreadable (${(err && err.code) || 'error'})` };
  }
  const parsed = name === '.npmrc' ? parseNpmrc(text) : parseYarnrc(text);
  return parsed.error ? { error: `${name}: ${parsed.error}` } : parsed;
}

/** Reads registry config from `dir` up to `rootDir`. Absent files mean defaults only; an unreadable or unresolvable one is not_checked. */
function readRegistryConfig(dir, rootDir) {
  const hosts = new Set(PUBLIC_HOSTS); const scopes = new Set();
  const root = path.resolve(rootDir || dir);
  let cur = path.resolve(dir);
  for (;;) {
    for (const name of CONFIG_FILES) {
      const parsed = readConfigFile(path.join(cur, name), name);
      if (parsed && parsed.error) return { status: 'not_checked', reason: parsed.error };
      if (parsed) { parsed.hosts.forEach((h) => hosts.add(h)); parsed.scopes.forEach((s) => scopes.add(s)); }
    }
    if (cur === root || path.dirname(cur) === cur) break;
    cur = path.dirname(cur);
  }
  return { status: 'ok', hosts, scopes };
}

function gitTransport(ref) {
  if (typeof ref !== 'string' || !/^git(?:\+[a-z]+)?:\/\//i.test(ref)) return null;
  try { return new URL(ref.replace(/^git\+/i, '')).protocol.replace(':', '').toLowerCase(); } catch { return 'invalid'; }
}
/** A git pin is safe only over https or ssh with a 40-hex commit; cleartext http:// and git:// never are. */
function isSafeGitPin(ref) {
  const transport = gitTransport(ref);
  if (transport !== 'https' && transport !== 'ssh') return false;
  try { return HEX40_RE.test(new URL(ref.replace(/^git\+/i, '')).hash.slice(1)); } catch { return false; }
}
const isGitRef = (ref) => gitTransport(ref) !== null;
const isCleartextGit = (ref) => { const t = gitTransport(ref); return t === 'http' || t === 'git'; };

function collectResolved(parsed) {
  const out = [];
  const take = (entry) => { if (entry && typeof entry === 'object' && typeof entry.resolved === 'string') out.push(entry.resolved.trim()); };
  if (parsed && parsed.packages && typeof parsed.packages === 'object') {
    Object.values(parsed.packages).forEach(take);
  } else if (parsed && parsed.dependencies && typeof parsed.dependencies === 'object') {
    const walk = (deps) => Object.values(deps).forEach((e) => { take(e); if (e && e.dependencies) walk(e.dependencies); });
    walk(parsed.dependencies);
  }
  return out;
}

/** Per-lockfile judge. `config` is readRegistryConfig's result, or null when none was read. */
function createHostJudge(parsed, config) {
  const counts = new Map();
  for (const resolved of collectResolved(parsed)) { const h = hostOf(resolved); if (h) counts.set(h, (counts.get(h) || 0) + 1); }
  const publicCount = PUBLIC_HOSTS.reduce((n, h) => n + (counts.get(h) || 0), 0);
  const unjudged = []; const unresolved = []; const bare = [];
  return {
    unjudged,
    unresolved,
    bare,
    judge(name, resolved) {
      const host = /^https:\/\//i.test(resolved) ? hostOf(resolved) : null;
      if (!host || CODE_HOSTS.has(host) || PUBLIC_HOSTS.includes(host)) return null;
      if (!config || config.status !== 'ok') { unjudged.push(name); return null; }
      if (config.hosts.has(host)) return null;
      const scope = name.startsWith('@') ? name.split('/')[0] : null;
      const publicShape = !scope || !config.scopes.has(scope);
      const standing = publicShape && publicCount > 0 && (counts.get(host) || 0) < publicCount ? 'BLOCKED' : 'ADVISORY';
      return { host, standing, publicShape };
    },
  };
}

const UNJUDGED_LOCKFILES = new Set(['yarn.lock', 'pnpm-lock.yaml']);
const isUnjudgedLockfile = (lowerName) => UNJUDGED_LOCKFILES.has(lowerName);
/** A yarn/pnpm lockfile beside the scan cannot be host-judged here: say so, and never let a clean report wear the green tick. */
function withHostNotChecked(report, notChecked) {
  if (notChecked.length === 0) return report;
  const out = { ...report, hostNotChecked: notChecked };
  if (report.verdict !== 'PASSED') return out;
  const reason = `Resolved host not judged for ${notChecked.map((n) => n.file).join(', ')}`;
  return { ...out, verdict: 'NOT CHECKED', status: 'NOT CHECKED', ok: false, reason };
}

module.exports = { isGitRef, isUnjudgedLockfile, withHostNotChecked, PUBLIC_HOSTS, readRegistryConfig, createHostJudge, isSafeGitPin, isCleartextGit, hostOf };
