'use strict';

/**
 * ADR-026 Stage 3: GitHub open-PR discovery twin for engine-fix rescans (GT-F.224).
 * HTTPS-only, no embedded credentials, SSRF-guarded via `src/core/guarded-fetch.js`,
 * refuses 3xx (`follow: false`), fails closed to `{ status: 'NOT_CHECKED', ok: false, reason, pullRequests: [] }`.
 */

const { resolveAndValidateUrl } = require('../../../src/core/ssrf-guard');

const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FETCH_TIMEOUT_MS = 8000;
const DEFAULT_API_BASE = 'https://api.github.com';

const notChecked = (reason) => ({ status: 'NOT_CHECKED', ok: false, reason, pullRequests: [] });
const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const normSha = (v) => (typeof v === 'string' && FULL_SHA_RE.test(v.trim().toLowerCase()) ? v.trim().toLowerCase() : null);
const toFullRef = (ref) => (typeof ref === 'string' && ref.trim() ? (ref.trim().startsWith('refs/') ? ref.trim() : `refs/heads/${ref.trim()}`) : null);

function classifyHttpStatus(httpStatus) {
  if (httpStatus >= 300 && httpStatus < 400) return 'discovery_redirect_refused';
  if (httpStatus === 429) return 'rate_limited';
  if (httpStatus === 401 || httpStatus === 403) return 'auth_rejected';
  return httpStatus === 200 ? null : `http_${httpStatus}`;
}

function parseNextPage(linkHeader, itemCount, page, perPage) {
  if (typeof linkHeader === 'string' && linkHeader.trim()) {
    for (const part of linkHeader.split(',')) {
      if (!/;\s*rel="next"/i.test(part)) continue;
      const lt = part.indexOf('<');
      const gt = lt >= 0 ? part.indexOf('>', lt + 1) : -1;
      if (gt <= lt) continue;
      try {
        const parsed = Number.parseInt(new URL(part.slice(lt + 1, gt)).searchParams.get('page') || '', 10);
        return Number.isInteger(parsed) && parsed > page ? { nextPage: parsed, hasMore: true } : { nextPage: null, hasMore: false };
      } catch { return { nextPage: null, hasMore: false }; }
    }
    return { nextPage: null, hasMore: false };
  }
  return itemCount >= perPage ? { nextPage: page + 1, hasMore: true } : { nextPage: null, hasMore: false };
}

function mapGithubPr(pr, repository) {
  if (!isPlainObj(pr) || (pr.state && String(pr.state).toLowerCase() !== 'open')) return null;
  const number = Number.isInteger(pr.number) && pr.number > 0 ? pr.number : null;
  const headSha = normSha(pr.head && pr.head.sha);
  if (number === null || !headSha) return null;
  const rawHeadRef = pr.head && typeof pr.head.ref === 'string' ? pr.head.ref.trim() : null;
  const rawBaseRef = pr.base && typeof pr.base.ref === 'string' ? pr.base.ref.trim() : null;
  const baseRepo = pr.base && pr.base.repo && typeof pr.base.repo.full_name === 'string'
    && REPO_SLUG_RE.test(pr.base.repo.full_name) ? pr.base.repo.full_name : repository;
  return {
    number, repository: baseRepo, sha: headSha, headSha, head_sha: headSha,
    ref: rawHeadRef, head_ref: toFullRef(rawHeadRef), base_ref: toFullRef(rawBaseRef),
    base_sha: normSha(pr.base && pr.base.sha), head_pushed_at: pr.updated_at || pr.created_at || null,
    draft: Boolean(pr.draft), auto_merge_armed: Boolean(pr.auto_merge), gatetest: null, gatetest_request: null,
  };
}

function parseGithubOpenPrsResponse(payload, { httpStatus, repository = '', linkHeader = '', page = 1, perPage = 50 } = {}) {
  const statusErr = httpStatus != null ? classifyHttpStatus(httpStatus) : null;
  if (statusErr) return notChecked(statusErr);
  if (!Array.isArray(payload)) return notChecked('invalid_response');
  const safePage = Number.isInteger(page) && page > 0 ? page : 1;
  const safePerPage = Math.max(1, Math.min(100, Number.isInteger(perPage) && perPage > 0 ? perPage : 50));
  const pullRequests = payload.map((pr) => mapGithubPr(pr, repository)).filter(Boolean);
  const { nextPage, hasMore } = parseNextPage(linkHeader, payload.length, safePage, safePerPage);
  return { status: 'OK', ok: true, repository, complete: !hasMore, hasMore, nextPage, pullRequests };
}

function buildGithubPullsUrl(apiBaseUrl, repository, perPage, page) {
  if (typeof apiBaseUrl !== 'string' || !apiBaseUrl.trim()) return { error: 'invalid_host_url' };
  const [owner, repo] = repository.split('/');
  try {
    const base = new URL(apiBaseUrl.trim());
    if (base.protocol !== 'https:') return { error: 'insecure_host_protocol' };
    if (base.username || base.password) return { error: 'credentials_in_url' };
    const prefix = base.pathname.replace(/\/+$/, '');
    const urlPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`;
    const u = new URL(`${prefix}${urlPath}`, base.origin);
    u.search = new URLSearchParams({ state: 'open', sort: 'updated', direction: 'desc', per_page: String(perPage), page: String(page) }).toString();
    return { url: u.toString() };
  } catch { return { error: 'invalid_host_url' }; }
}

async function dispatchGuarded(url, init, { fetchImpl, dnsAdapter } = {}) {
  let gf = null;
  try { gf = require('../../../src/core/guarded-fetch'); } catch (err) {
    // Allow ssrf-guard + injected fetchImpl when optional local undici is absent in tests.
    if (!err || err.code !== 'MODULE_NOT_FOUND' || typeof fetchImpl !== 'function') throw err;
  }
  if (gf) return gf.guardedFetch(url, init, { follow: false, ...(typeof fetchImpl === 'function' ? { fetchImpl } : {}), ...(dnsAdapter ? { dnsAdapter } : {}) });
  const verdict = await resolveAndValidateUrl(url, dnsAdapter ? { _dnsAdapter: dnsAdapter } : {});
  if (!verdict || verdict.ok !== true) {
    const err = new Error(`refused to fetch (${(verdict && verdict.reason) || 'blocked'})`);
    err.name = 'GuardedFetchError';
    err.reason = (verdict && verdict.reason) || 'blocked';
    throw err;
  }
  return { response: await fetchImpl(url, { ...init, redirect: 'manual' }), url, hops: 0 };
}

async function fetchGithubOpenPrHeads({ token, repository, apiBaseUrl = DEFAULT_API_BASE, perPage = 50, page = 1, fetchImpl, dnsAdapter, lookupLatestByRepoSha } = {}) {
  if (typeof token !== 'string' || !token.trim()) return notChecked('missing_discovery_config');
  if (typeof repository !== 'string' || !REPO_SLUG_RE.test(repository)) return notChecked('invalid_repository');
  const boundedPerPage = Math.max(1, Math.min(100, Number.isInteger(perPage) && perPage > 0 ? perPage : 50));
  const boundedPage = Number.isInteger(page) && page > 0 ? page : 1;
  const built = buildGithubPullsUrl(apiBaseUrl, repository, boundedPerPage, boundedPage);
  if (built.error) return notChecked(built.error);

  let parsed;
  try {
    const { response: res } = await dispatchGuarded(built.url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token.trim()}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'gatetest-engine-fix-rescan' },
      signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(FETCH_TIMEOUT_MS) : undefined,
    }, { fetchImpl, dnsAdapter });
    const httpStatus = res && typeof res.status === 'number' ? res.status : 0;
    const statusErr = classifyHttpStatus(httpStatus);
    if (statusErr) return notChecked(statusErr);
    let body = null;
    try { body = res && typeof res.json === 'function' ? await res.json() : null; } catch { return notChecked('invalid_response'); }
    const hdrs = res && res.headers;
    const linkHeader = hdrs ? (typeof hdrs.get === 'function' ? (hdrs.get('link') || '') : (hdrs.link || hdrs.Link || '')) : '';
    parsed = parseGithubOpenPrsResponse(body, { httpStatus, repository, linkHeader, page: boundedPage, perPage: boundedPerPage });
  } catch (err) {
    return notChecked(err && err.name === 'GuardedFetchError' ? `ssrf_blocked:${err.reason || 'blocked'}` : 'discovery_fetch_error');
  }

  if (parsed.ok && typeof lookupLatestByRepoSha === 'function') {
    try {
      for (const entry of parsed.pullRequests) {
        const h = await lookupLatestByRepoSha(entry.repository, entry.headSha, entry);
        if (!isPlainObj(h)) continue;
        if ('gatetest' in h || 'gatetest_request' in h) {
          entry.gatetest = isPlainObj(h.gatetest) ? h.gatetest : null;
          entry.gatetest_request = isPlainObj(h.gatetest_request) ? h.gatetest_request : null;
        } else entry.gatetest = h;
      }
    } catch { return notChecked('lookup_error'); }
  }
  return parsed;
}

module.exports = { fetchGithubOpenPrHeads, parseGithubOpenPrsResponse, dispatchGuarded };
