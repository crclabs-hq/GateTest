'use strict';
/**
 * Does a package exist, and does it look slopsquatted? The ONLY file in the
 * plugin that talks to a public package registry.
 *
 * OFF BY DEFAULT. Querying npm, PyPI and crates.io is a third-party service
 * the owner has not yet approved (plan ledger D-AO). guard-install.js calls
 * this only when GATETEST_INSTALL_CHECK=1 (or the plugin's `install_check`
 * option) is set.
 *
 * Three-state answer, never a guess:
 *   exists   the registry has it (flags say whether it looks new / unused)
 *   missing  the registry answered 404 - nothing by that name exists
 *   unknown  the registry could not be reached or answered something else:
 *            "not checked". Never turned into a deny.
 *
 * `fetchJson` is injectable (tests pass a fake; no network in tests):
 *   fetchJson(url, { headers, timeoutMs }) -> Promise<{ status, json }>
 * and throws on a network error or timeout.
 */

const NEW_DAYS = 30;
const LOW_DOWNLOADS = { npm: 50, pypi: 50, crates: 200 }; // npm/pypi per week, crates per 90 days
const WELL_KNOWN_DOWNLOADS = 1000; // above this, age is not worth a second request
const DEFAULT_TIMEOUT_MS = 8000;
const USER_AGENT = 'GateTest-Claude-Code-Plugin';

/** Registry base URLs. Overridable for mirrors and for tests that run a local server. */
function endpoints(env = process.env) {
  return {
    npm: env.GATETEST_NPM_REGISTRY || 'https://registry.npmjs.org',
    npmDownloads: env.GATETEST_NPM_DOWNLOADS || 'https://api.npmjs.org',
    pypi: env.GATETEST_PYPI || 'https://pypi.org',
    pypiStats: env.GATETEST_PYPISTATS || 'https://pypistats.org',
    crates: env.GATETEST_CRATES || 'https://crates.io',
  };
}

/** Production fetcher: global fetch with a hard timeout. */
async function defaultFetchJson(url, { headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const res = await fetch(url, { headers: { 'user-agent': USER_AGENT, ...headers }, signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
  let json = null;
  if (res.status === 200) {
    try { json = await res.json(); } catch { json = null; } // error-ok — a body that is not JSON is "unknown", handled by the caller
  }
  return { status: res.status, json };
}

const ageDays = (iso, now) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / 86400000)) : null;
};

/** A request that may fail: its json on 200, 'missing' on 404, null for anything else. */
async function get(fetchJson, url, headers, timeoutMs) {
  try {
    const r = await fetchJson(url, { headers, timeoutMs });
    if (r.status === 404) return 'missing';
    return r.status === 200 && r.json && typeof r.json === 'object' ? r.json : null;
  } catch { return null; } // error-ok — unreachable registry = "not checked", decided by the caller
}

function flagsFor(ecosystem, { age, downloads }) {
  const flags = [];
  if (age !== null && age !== undefined && age < NEW_DAYS) flags.push(`first published ${age} day${age === 1 ? '' : 's'} ago`);
  if (downloads !== null && downloads !== undefined && downloads < LOW_DOWNLOADS[ecosystem]) {
    flags.push(`only ${downloads} downloads ${ecosystem === 'crates' ? 'in the last 90 days' : 'last week'}`);
  }
  return flags;
}

async function checkNpm(name, { fetchJson, now, ep, timeoutMs }) {
  const path = name.startsWith('@') ? name.replace('/', '%2F') : name;
  const doc = await get(fetchJson, `${ep.npm}/${path}`, { accept: 'application/vnd.npm.install-v1+json' }, timeoutMs);
  if (doc === 'missing') return { status: 'missing' };
  if (!doc) return { status: 'unknown', detail: 'the npm registry did not answer' };
  const latest = doc['dist-tags'] && doc['dist-tags'].latest;
  const flags = [];
  if (typeof latest === 'string' && /-security$/.test(latest)) flags.push('npm replaced this package with a security placeholder (it was malicious)');
  const stats = await get(fetchJson, `${ep.npmDownloads}/downloads/point/last-week/${path}`, {}, timeoutMs);
  const downloads = stats && stats !== 'missing' && Number.isFinite(stats.downloads) ? stats.downloads : null;
  let age = null;
  if (downloads === null || downloads < WELL_KNOWN_DOWNLOADS) {
    const full = await get(fetchJson, `${ep.npm}/${path}`, {}, timeoutMs);
    if (full && full !== 'missing' && full.time) age = ageDays(full.time.created, now);
  }
  return { status: 'exists', ageDays: age, downloads, flags: [...flags, ...flagsFor('npm', { age, downloads })] };
}

async function checkPypi(name, { fetchJson, now, ep, timeoutMs }) {
  const doc = await get(fetchJson, `${ep.pypi}/pypi/${name}/json`, {}, timeoutMs);
  if (doc === 'missing') return { status: 'missing' };
  if (!doc) return { status: 'unknown', detail: 'PyPI did not answer' };
  let first = Infinity;
  for (const files of Object.values(doc.releases || {})) {
    for (const f of files || []) {
      const t = Date.parse(f.upload_time_iso_8601 || f.upload_time);
      if (Number.isFinite(t) && t < first) first = t;
    }
  }
  const age = first === Infinity ? null : ageDays(new Date(first).toISOString(), now);
  const stats = await get(fetchJson, `${ep.pypiStats}/api/packages/${name}/recent`, {}, timeoutMs);
  const week = stats && stats !== 'missing' && stats.data ? stats.data.last_week : null;
  const downloads = Number.isFinite(week) ? week : null;
  return { status: 'exists', ageDays: age, downloads, flags: flagsFor('pypi', { age, downloads }) };
}

async function checkCrates(name, { fetchJson, now, ep, timeoutMs }) {
  const doc = await get(fetchJson, `${ep.crates}/api/v1/crates/${name}`, {}, timeoutMs);
  if (doc === 'missing') return { status: 'missing' };
  if (!doc || !doc.crate) return { status: 'unknown', detail: 'crates.io did not answer' };
  const age = ageDays(doc.crate.created_at, now);
  const recent = doc.crate.recent_downloads;
  const downloads = Number.isFinite(recent) ? recent : null;
  return { status: 'exists', ageDays: age, downloads, flags: flagsFor('crates', { age, downloads }) };
}

const CHECKS = { npm: checkNpm, pypi: checkPypi, crates: checkCrates };

/**
 * @param {'npm'|'pypi'|'crates'} ecosystem
 * @param {string} name   already validated by install-command.js
 * @param {{ fetchJson?: Function, now?: number, env?: object, timeoutMs?: number }} [opts]
 * @returns {Promise<{ ecosystem: string, name: string, status: 'exists'|'missing'|'unknown', ageDays?: number|null, downloads?: number|null, flags?: string[], detail?: string }>}
 */
async function checkPackage(ecosystem, name, opts = {}) {
  const check = CHECKS[ecosystem];
  if (!check) return { ecosystem, name, status: 'unknown', detail: `no registry check for ${ecosystem}` };
  const ctx = {
    fetchJson: opts.fetchJson || defaultFetchJson,
    now: opts.now ?? Date.now(),
    ep: endpoints(opts.env || process.env),
    timeoutMs: opts.timeoutMs || DEFAULT_TIMEOUT_MS,
  };
  try {
    return { ecosystem, name, ...(await check(name, ctx)) };
  } catch (err) {
    return { ecosystem, name, status: 'unknown', detail: String(err && err.message || err).slice(0, 120) };
  }
}

module.exports = { checkPackage, endpoints, NEW_DAYS, LOW_DOWNLOADS };
