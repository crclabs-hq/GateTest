'use strict';

/**
 * One shared definition (Doctrine #4) of how a hosted web-URL scan builds
 * its live-scan config — issue #681 item 1.
 *
 * Before this file existed, `/api/web/scan` (JSON) and
 * `/api/web/scan/stream` (SSE) each carried their OWN copy of the "fetch
 * the page once, then wire targetUrl/webUrl/config.livePage onto the
 * engine" logic. Two independent copies can silently drift — a fix landed
 * in one route's copy is not automatically present in the other's — with
 * no test able to catch that the JSON route and the SSE route quietly
 * disagree about the same URL. A live scan of tallrig.com on 2026-09-22
 * showed exactly that: the non-streaming route reported 6 of 20 web-suite
 * modules "not checked" (webHeaders, tlsSecurity, cookieSecurity,
 * accessibility, seo, links) where the streaming route's equivalent
 * config-wiring left only the two modules that are honestly not-checked
 * even WITH a live page (tlsSecurity needs a raw socket; links needs its
 * own crawl — issue #681 item 4 gives links a crawl-backed live mode too).
 *
 * Both routes now call `fetchLivePage` + `applyLiveScanConfig` from here —
 * one definition, imported — so they cannot independently regress.
 *
 * Lives in src/core (not website/) since #802 so the CLI's `--crawl` runs
 * its crawl-capable modules against the SAME livePage wiring the hosted /web
 * scan uses (website/ is not in the npm package). The website file is a
 * re-export shim, the same pattern as website/app/lib/auto-distill.js.
 */

const { guardedFetch } = require('./guarded-fetch');
const { resolvePageContent } = require('./page-content-coverage');
const { readBounded } = require('./bounded-body');

const DEFAULT_FETCH_TIMEOUT_MS = 15000;
/** A page larger than this is not a page we can grade: it is reported not checked, never read to the end. */
const MAX_LIVE_PAGE_BYTES = 5 * 1024 * 1024;

/**
 * Issue #768 item 3: is the fetched root document a JSON API response, not
 * an HTML page? `seo`/`accessibility`/`links`/`liveCrawler`/
 * `interactiveElements` all assume a DOM — a JSON body has no `<h1>`, no
 * `<title>`, no `<a href>` — and running them against one produces pure
 * false positives (api.alecrae.com graded F largely on missing SEO/H1/meta
 * that make no sense for a JSON host). Content-Type is authoritative when
 * present; the body-shape fallback (no `<html`, starts with `{`/`[`, parses
 * as JSON) covers a host that mislabels its own Content-Type. One
 * definition, computed once here and read by every HTML-only module via
 * `BaseModule#_isJsonApiHost` so they can't disagree about the same page.
 *
 * @param {Headers | Record<string, string> | undefined | null} headers
 * @param {string} html — the fetched body text
 * @returns {boolean}
 */
function isJsonApiResponse(headers, html) {
  const contentType = typeof headers?.get === 'function'
    ? headers.get('content-type')
    : (headers && (headers['content-type'] || headers['Content-Type']));
  if (typeof contentType === 'string' && /application\/(?:[\w.+-]+\+)?json/i.test(contentType)) {
    return true;
  }
  const trimmed = typeof html === 'string' ? html.trim() : '';
  if (!trimmed) return false;
  if (/<html[\s>]/i.test(trimmed)) return false;
  if (trimmed[0] !== '{' && trimmed[0] !== '[') return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false; // error-ok — looked JSON-shaped but wasn't; treat as HTML/unknown
  }
}

/**
 * Fetch the target page ONCE. webHeaders, seo, accessibility and
 * cookieSecurity all read the result via `config.livePage` instead of each
 * re-fetching the page (issue #643). Never throws: a failed fetch resolves
 * to `null` and the affected modules report themselves `not-checked` with
 * their own reason rather than fabricating a pass.
 *
 * @param {string} targetUrl
 * @param {{ signal?: AbortSignal, maxBytes?: number, timeoutMs?: number, fetchImpl?: typeof fetch, headers?: Record<string, string>, allowPrivateNetwork?: boolean }} [opts]
 *   `timeoutMs` is ONE wall-clock budget for the headers AND the whole body; `signal` (the route's
 *   deadline) aborts the same read; `maxBytes` caps it. A body that hit the cap or the deadline
 *   resolves to null (not checked), never to a truncated page that would be graded as if whole.
 *   `headers`: extra request headers (the CLI's same-origin --crawl-header/--crawl-cookie session)
 *   `allowPrivateNetwork`: the CLI's explicit opt-out (an operator crawling their own localhost); every
 *   hosted caller leaves it unset, so the target AND every redirect hop is SSRF-validated (guarded-fetch.js)
 * @returns {Promise<{ url: string, status: number, headers: Headers, html: string, isJson: boolean, timing: { ttfbMs: number, totalMs: number } } | null>}
 *   `timing` (GT-D.9): wall-clock ms from sending the request to the response
 *   headers (redirects included) and to the end of the body. One sample, taken
 *   by this scanner; the website grade's performance category reads it.
 */
async function fetchLivePage(targetUrl, opts = {}) {
  const timeoutMs = opts.timeoutMs || DEFAULT_FETCH_TIMEOUT_MS;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onOuterAbort = () => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const startedAt = Date.now();
    let res;
    let finalUrl = targetUrl;
    let ttfbMs;
    let body;
    try {
      // Every hop goes through the SSRF validator (src/core/guarded-fetch.js): a public
      // URL that 302s to 169.254.169.254 or 127.0.0.1 is refused, not fetched. A refused
      // hop leaves livePage null: the modules that read it say not-checked.
      const got = await guardedFetch(targetUrl, {
        signal: controller.signal,
        headers: { 'User-Agent': 'GateTest/1.0 Web Scanner (gatetest.io)', ...(opts.headers || {}) },
      }, { fetchImpl: opts.fetchImpl, allowPrivateNetwork: opts.allowPrivateNetwork === true, dnsAdapter: opts.dnsAdapter, validate: opts.validate });
      res = got.response;
      finalUrl = res.url || got.url;
      ttfbMs = Date.now() - startedAt;
      // The timer stays armed through the body: a target that sends headers and then
      // trickles or streams forever is cut at the deadline or the byte cap (bounded-body.js).
      body = await readBounded(res, { maxBytes: opts.maxBytes || MAX_LIVE_PAGE_BYTES, signal: controller.signal });
    } finally {
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onOuterAbort);
    }
    if (body.reason !== 'complete') return null; // truncated or unfinished: not checked, never graded
    const html = body.text;
    return {
      url: finalUrl,
      status: res.status,
      headers: res.headers,
      html,
      isJson: isJsonApiResponse(res.headers, html),
      timing: { ttfbMs, totalMs: Date.now() - startedAt },
    };
  } catch {
    // error-ok — livePage stays null; affected modules report not-checked with a reason
    return null;
  }
}

/**
 * Wire targetUrl/webUrl, the optional authed-crawl headers/cookie, and the
 * shared livePage fetch onto a freshly `init()`'d GateTest instance — the
 * EXACT config every hosted web-scan route must build so they check the
 * same modules for the same URL (issue #681 item 1).
 *
 * @param {{ config: ({ set?: (k: string, v: unknown) => void, data?: Record<string, unknown> } & Record<string, unknown>) | undefined | null }} gt
 * @param {{
 *   targetUrl: string,
 *   livePage?: { url: string, status: number, headers: unknown, html: string } | null,
 *   sanitizedAuth?: { headers?: Record<string, string>, cookie?: string } | null,
 * }} args
 */
function applyLiveScanConfig(gt, { targetUrl, livePage, sanitizedAuth } = {}) {
  const cfg = gt && gt.config;
  if (!cfg) return;

  if (typeof cfg.set === 'function') {
    cfg.set('targetUrl', targetUrl);
    cfg.set('webUrl', targetUrl);
    if (sanitizedAuth) {
      // Same-origin gating happens engine-side (live-crawler-auth.js):
      // these values only ever reach the scan target's own origin.
      if (sanitizedAuth.headers) cfg.set('modules.liveCrawler.headers', sanitizedAuth.headers);
      if (sanitizedAuth.cookie) cfg.set('modules.liveCrawler.cookie', sanitizedAuth.cookie);
    }
  } else if (cfg.data) {
    cfg.data.targetUrl = targetUrl;
    cfg.data.webUrl = targetUrl;
  }

  // Direct property, not `.set()` — `.set()` nests under
  // `config.config.livePage`, but every module reads `config.livePage`
  // directly (see src/modules/base-module.js `_isUrlOnlyScan`).
  if (livePage) cfg.livePage = livePage;
}

/**
 * Largest page body the page-level modules audit per crawled page (#815).
 * A body over this is not truncated — a cut-off `<head>` would fabricate
 * "missing title" findings — it is left out and counted as not checked.
 */
const CRAWLED_PAGE_BODY_CAP = 2 * 1024 * 1024;

/**
 * One crawled page in the SAME shape `fetchLivePage` returns, so seo,
 * accessibility, webHeaders and cookieSecurity audit a crawled page with the
 * exact code path they use for the hosted scan's single fetch (#815). The
 * URL is the one the crawl visited (what a customer links to), not the
 * post-redirect one. `headers` is null when the engine kept none (the
 * browser engine) — header-reading modules skip such a page rather than
 * report every header missing.
 *
 * @param {{ url: string, status?: number, headers?: Record<string, string | string[]> | null, body?: string }} page
 * @returns {{ url: string, status: number, headers: Record<string, string | string[]> | null, html: string, isJson: boolean }}
 */
function crawledPageToLivePage(page) {
  const html = typeof page.body === 'string' ? page.body : '';
  const headers = page.headers || null;
  return { url: page.url, status: page.status || 0, headers, html, isJson: isJsonApiResponse(headers, html) };
}

/**
 * Which of the crawl's fetched pages the page-level modules audit, and why
 * the rest were not (#815). Only HTML pages that answered below 400 on this
 * origin qualify; the first `cap` of those (crawl order, entry page first)
 * are retained, every body over CRAWLED_PAGE_BODY_CAP is skipped. The
 * counts are what the crawl's `crawl:page-checks` line and the CLI's
 * "N pages not checked" line print — one computation, never re-derived.
 *
 * @param {Array<object>} pages — the crawl engine's `pages` collector
 * @param {number} cap — `--crawl-check-pages`
 * @returns {{ pages: Array<ReturnType<typeof crawledPageToLivePage>>, crawled: number, checked: number, capped: number, oversize: number }}
 */
function retainPagesForChecks(pages, cap) {
  const limit = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : 0;
  const html = (pages || []).filter((p) => p && p.url && typeof p.body === 'string' && p.body
    && !p.offSiteRedirect && (p.status || 0) < 400
    && (!p.contentType || /text\/html/i.test(p.contentType)));
  const retained = [];
  let oversize = 0;
  let capped = 0;
  for (const p of html) {
    if (retained.length >= limit) { capped++; continue; }
    if (p.body.length > CRAWLED_PAGE_BODY_CAP) { oversize++; continue; }
    retained.push(crawledPageToLivePage(p));
  }
  return { pages: retained, crawled: html.length, checked: retained.length, capped, oversize };
}

module.exports = {
  resolvePageContent,
  fetchLivePage, applyLiveScanConfig, isJsonApiResponse, DEFAULT_FETCH_TIMEOUT_MS,
  crawledPageToLivePage, retainPagesForChecks, CRAWLED_PAGE_BODY_CAP,
};
