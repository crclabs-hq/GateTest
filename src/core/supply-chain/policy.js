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

const { lockfilePackages, manifestPackages, LOCKFILE_PARSERS: LOCKFILES, MANIFEST_PARSERS: MANIFESTS } = require('./tuples');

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

module.exports = { parsePolicy, judge, lockfilePackages, manifestPackages, LOCKFILES, MANIFESTS, matches };
