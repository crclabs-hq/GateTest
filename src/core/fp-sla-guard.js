'use strict';
/**
 * fp-sla-guard.js — false-positive SLA enforcement logic (the Fifty, move 20).
 * No issue labelled `false-positive` may sit open past 7 days without a
 * `retracted` or `not-a-false-positive` label.
 *
 * Pure SLA evaluation (`checkSla`) has no I/O. Live verification reads open
 * issues from Merjax's REST API (`/api/v3/repos/:owner/:repo/issues`) and
 * returns an explicit three-state result (`ok` | `breach` | `not_checked`).
 */

const { gitHostBaseUrl, merjaxEnv } = require('./git-host-config');

const SLA_DAYS = 7;
const CLOSING_LABELS = new Set(['retracted', 'not-a-false-positive']);
const DEFAULT_REPO = 'ccantynz/gatetest';
const FP_LABEL = 'false-positive';
const DEFAULT_PER_PAGE = 100;
const DEFAULT_MAX_PAGES = 10;
const DEFAULT_TIMEOUT_MS = 10000;
const USER_AGENT = 'GateTest-FP-SLA-Guard/1.0';
const MS_PER_DAY = 1000 * 60 * 60 * 24;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const LOCALHOST_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function extractLabelNames(labels) {
  if (!Array.isArray(labels)) return [];
  const names = [];
  for (const item of labels) {
    if (typeof item === 'string' && item) names.push(item);
    else if (item && typeof item.name === 'string' && item.name) names.push(item.name);
  }
  return names;
}

/**
 * Evaluate false-positive SLA against open issues.
 * Invalid/NaN `createdAt` dates on unclosed issues are recorded in `invalidDates`
 * and flip `ok` to `false` (never silently skipped as clean).
 */
function checkSla(issues, now = new Date()) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new TypeError('checkSla: now must be a valid Date');
  }
  if (issues != null && !Array.isArray(issues)) {
    throw new TypeError('checkSla: issues must be an array');
  }
  const breaches = [];
  const invalidDates = [];
  for (const issue of issues || []) {
    if (!issue || typeof issue !== 'object') {
      invalidDates.push({ number: null, createdAt: null, reason: 'malformed issue entry' });
      continue;
    }
    if (extractLabelNames(issue.labels).some((n) => CLOSING_LABELS.has(n))) continue;
    const rawCreatedAt = issue.createdAt !== undefined ? issue.createdAt : issue.created_at;
    const createdMs = typeof rawCreatedAt === 'string' && rawCreatedAt.trim() !== '' ? Date.parse(rawCreatedAt) : Number.NaN;
    if (!Number.isFinite(createdMs)) {
      invalidDates.push({ number: issue.number ?? null, createdAt: rawCreatedAt ?? null, reason: 'invalid or missing createdAt date' });
      continue;
    }
    const ageDays = (now.getTime() - createdMs) / MS_PER_DAY;
    if (ageDays > SLA_DAYS) breaches.push({ number: issue.number, ageDays: Math.round(ageDays * 10) / 10 });
  }
  return { ok: breaches.length === 0 && invalidDates.length === 0, breaches, invalidDates };
}

function validateRepoSlug(repo) {
  if (typeof repo !== 'string' || !REPO_SLUG_RE.test(repo)) return { ok: false, reason: 'invalid repo slug: expected owner/name' };
  const [owner, name] = repo.split('/');
  if (owner === '.' || owner === '..' || name === '.' || name === '..' || owner.includes('..') || name.includes('..')) {
    return { ok: false, reason: 'invalid repo slug: path traversal segment rejected' };
  }
  return { ok: true, owner, name, repo };
}

function resolveBaseUrl({ baseUrl, env = process.env, allowInsecureLocalhost = false } = {}) {
  const raw = baseUrl !== undefined ? baseUrl : gitHostBaseUrl(env);
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, reason: 'invalid Merjax base URL: empty value' };
  let parsed;
  try { parsed = new URL(raw.trim()); } catch { return { ok: false, reason: 'invalid Merjax base URL: failed to parse URL' }; }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, reason: 'invalid Merjax base URL: credentials, query, and hash are disallowed' };
  }
  const isHttps = parsed.protocol === 'https:';
  const isAllowedLocalHttp = allowInsecureLocalhost === true
    && parsed.protocol === 'http:'
    && LOCALHOST_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isAllowedLocalHttp) return { ok: false, reason: `refused non-HTTPS Merjax base URL (${parsed.protocol})` };
  const basePath = parsed.pathname.replace(/\/+$/, '').replace(/\/api(?:\/v[123])?$/i, '');
  const apiRoot = `${parsed.origin}${basePath}/api/v3`;
  return { ok: true, apiRoot };
}

function resolveEnvToken(env) {
  const src = env || {};
  for (const key of ['MERJAX_API_TOKEN', 'MERJAX_TOKEN', 'MERJAX_PAT']) {
    const v = src[key];
    if (typeof v === 'string' && v.trim() !== '') return v;
  }
  return merjaxEnv('API_TOKEN', src) || merjaxEnv('TOKEN', src) || merjaxEnv('PAT', src);
}

function resolveToken({ token, env = process.env } = {}) {
  const raw = token !== undefined ? token : resolveEnvToken(env);
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, reason: 'no Merjax token configured (set MERJAX_API_TOKEN or MERJAX_TOKEN)' };
  const trimmed = raw.trim();
  if (trimmed.includes('${{') || /[\r\n\0]/.test(trimmed)) return { ok: false, reason: 'invalid Merjax token format' };
  return { ok: true, token: trimmed };
}

function parseBoundedInt(value, fallback, min, max) {
  if (value === undefined) return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

async function parseJsonResponse(res) {
  if (typeof res.text === 'function') return JSON.parse(await res.text());
  if (typeof res.json === 'function') return res.json();
  throw new Error('response has no readable body');
}

function makeTimeoutSignal(timeoutMs) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
}

/**
 * Fetch open `false-positive`-labelled issues from Merjax's REST API.
 * Never shells out to `gh`; returns `{ ok, issues, truncated, reason }`.
 */
async function fetchOpenFalsePositiveIssuesMerjax(repo = DEFAULT_REPO, opts = {}) {
  const fail = (reason) => ({ ok: false, issues: [], truncated: false, reason });
  const env = opts.env || process.env;
  const fetchFn = opts.fetchFn || opts.fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') return fail('fetch implementation is unavailable');

  const slug = validateRepoSlug(repo);
  if (!slug.ok) return fail(slug.reason);
  const base = resolveBaseUrl({ baseUrl: opts.baseUrl, env, allowInsecureLocalhost: Boolean(opts.allowInsecureLocalhost) });
  if (!base.ok) return fail(base.reason);
  const auth = resolveToken({ token: opts.token, env });
  if (!auth.ok) return fail(auth.reason);

  const label = typeof opts.label === 'string' && opts.label.trim() ? opts.label.trim() : FP_LABEL;
  const perPage = parseBoundedInt(opts.perPage, DEFAULT_PER_PAGE, 1, 100);
  const maxPages = parseBoundedInt(opts.maxPages, DEFAULT_MAX_PAGES, 1, 20);
  const timeoutMs = parseBoundedInt(opts.timeoutMs, DEFAULT_TIMEOUT_MS, 100, 120000);
  const headers = { Accept: 'application/json', Authorization: `Bearer ${auth.token}`, 'User-Agent': USER_AGENT };

  const issues = [];
  let truncated = false;
  try {
    for (let page = 1; page <= maxPages; page++) {
      const url = new URL(`${base.apiRoot}/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.name)}/issues`);
      url.searchParams.set('state', 'open');
      url.searchParams.set('labels', label);
      url.searchParams.set('per_page', String(perPage));
      url.searchParams.set('page', String(page));

      const res = await fetchFn(url.toString(), { method: 'GET', headers, redirect: 'error', signal: makeTimeoutSignal(timeoutMs) });
      if (!res || typeof res !== 'object' || typeof res.status !== 'number') return fail('Merjax issues API returned malformed response object');
      if (res.status === 401 || res.status === 403) return fail(`Merjax issues API refused authentication (HTTP ${res.status})`);
      const isOk = typeof res.ok === 'boolean' ? res.ok : (res.status >= 200 && res.status < 300);
      if (!isOk) return fail(`Merjax issues API returned HTTP ${res.status}`);

      let data;
      try { data = await parseJsonResponse(res); } catch { return fail('Merjax issues API returned invalid JSON'); }
      const pageItems = Array.isArray(data) ? data : (data && Array.isArray(data.issues) ? data.issues : null);
      if (!pageItems) return fail('Merjax issues API returned unexpected payload shape (expected array)');

      const labelLower = label.toLowerCase();
      for (const item of pageItems) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return fail('Merjax issues API returned malformed issue entry');
        if (item.pull_request) continue;
        if (typeof item.state === 'string' && item.state.trim().toLowerCase() === 'closed') continue;
        const labelNames = extractLabelNames(item.labels);
        if (!labelNames.some((n) => n.toLowerCase() === labelLower)) continue;
        issues.push({
          number: item.number,
          createdAt: item.createdAt !== undefined ? item.createdAt : (item.created_at ?? null),
          labels: labelNames.map((name) => ({ name })),
        });
      }
      if (pageItems.length < perPage) break;
      if (page === maxPages) truncated = true;
    }
  } catch (err) {
    return fail(`Merjax issues API request failed: ${err && err.message ? err.message : String(err)}`);
  }
  return { ok: true, issues, truncated, reason: null };
}

/**
 * Live three-state SLA check against Merjax's issues API.
 * @returns {Promise<{ status: 'ok'|'breach'|'not_checked', checked: boolean, reason: string|null, breaches: {number:number, ageDays:number}[], issuesChecked: number }>}
 */
async function checkLiveFalsePositiveSla(repo = DEFAULT_REPO, opts = {}) {
  const notChecked = (reason, issuesChecked = 0) => ({ status: 'not_checked', checked: false, reason, breaches: [], issuesChecked });
  const now = opts.now !== undefined ? opts.now : new Date();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return notChecked('invalid reference date (now)');

  const fetched = await fetchOpenFalsePositiveIssuesMerjax(repo, opts);
  if (!fetched.ok) return notChecked(fetched.reason);

  const sla = checkSla(fetched.issues, now);
  if (sla.breaches.length > 0) {
    return {
      status: 'breach',
      checked: true,
      reason: `${sla.breaches.length} open false-positive issue(s) exceed ${SLA_DAYS}-day SLA`,
      breaches: sla.breaches,
      issuesChecked: fetched.issues.length,
    };
  }
  if (sla.invalidDates.length > 0) {
    return notChecked(`${sla.invalidDates.length} open false-positive issue(s) had invalid or missing createdAt dates`, fetched.issues.length);
  }
  if (fetched.truncated) {
    return notChecked('Merjax issues pagination cap reached; remaining issues were not checked', fetched.issues.length);
  }
  return { status: 'ok', checked: true, reason: null, breaches: [], issuesChecked: fetched.issues.length };
}

module.exports = {
  checkSla,
  fetchOpenFalsePositiveIssuesMerjax,
  fetchOpenFalsePositiveIssues: fetchOpenFalsePositiveIssuesMerjax,
  checkLiveFalsePositiveSla,
  validateRepoSlug,
  resolveBaseUrl,
  SLA_DAYS,
  CLOSING_LABELS,
  DEFAULT_REPO,
  FP_LABEL,
};
