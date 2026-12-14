'use strict';

const { URL } = require('url');
const {
  fetchPage, checkUrl, extractLinks, extractImages, extractTitle,
  normaliseCrawlUrl, extractCanonicalHref, aliasTarget, errorContentTypes,
  createExternalLinkChecker, recordBrokenLink,
} = require('./live-crawler-http-helpers');
const { authHeadersFor } = require('./live-crawler-auth');
const { classifyIndexability } = require('./live-crawler-indexability');
const { createMeter, addMeter } = require('./live-crawler-timing');
const { createPolicy, postOnlyHrefs } = require('./live-crawler-politeness');
const { extractVisibleText, extractTopHeadings, replaceSpans, tagKind } = require('../core/html-extract');
const { isApiEndpointPath } = require('../core/api-path');
const { diagnosticText } = require('../core/diagnostic');

// Does the HTML carry <tag> with these attribute values and a non-empty
// `need` attribute — in ANY attribute order? `<meta content="…"
// name="description">` and `<link href="…" rel="canonical">` are as valid as
// the usual order, and the previous fixed-order regexes reported them missing.
function hasHeadTag(html, tag, match, need) {
  for (const m of html.matchAll(new RegExp(`<${tag}\\b([^>]*)>`, 'gi'))) {
    const attrs = {};
    for (const a of m[1].matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
      attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? '';
    }
    const ok = Object.entries(match).every(([k, v]) => (attrs[k] || '').toLowerCase().split(/\s+/).includes(v));
    if (ok && (attrs[need] || '').trim()) return true;
  }
  return false;
}



// The URL a fetched page really is: the final URL of a same-origin redirect (a
// protected page that bounced to /login is the login screen), else the one asked for.
// An off-site redirect is never followed (no body, no SEO checks at all: it is reported
// by crawl:off-site-redirect as not graded), so there is nothing to judge against another
// host's robots.txt.
function judgedUrlFor(url, pageResult) {
  if (!pageResult.redirected || pageResult.offSiteRedirect || !pageResult.finalUrl) return url;
  return normaliseCrawlUrl(pageResult.finalUrl);
}

// One page's timing: status, TTFB and total time (network only, redirect hops and
// retries included), body bytes, what the site said about rate limits, and the time
// this crawler spent sleeping before / between attempts. `subrequestMs` is filled in
// once the page's own images, scripts, stylesheets and links have been checked.
function pageTimingRecord(url, pageResult, meter) {
  return {
    url,
    ...(pageResult.finalUrl && pageResult.finalUrl !== url ? { finalUrl: pageResult.finalUrl } : {}),
    status: pageResult.status,
    ttfbMs: Number.isFinite(pageResult.ttfbMs) ? pageResult.ttfbMs : null,
    totalMs: meter.networkMs,
    bytes: Number.isFinite(pageResult.bytes) ? pageResult.bytes : null,
    requests: meter.requests,
    rateLimited: meter.rateLimitResponses > 0
      ? { responses: meter.rateLimitResponses, http429: meter.http429, retryAfter: meter.retryAfter.slice() }
      : null,
    politenessDelayMs: meter.politenessMs,
    retryAfterWaitMs: meter.retryAfterMs,
    subrequestMs: 0,
  };
}

async function crawlWithHttp(ctx) {
  const {
    baseUrl, maxPages, timeout, pageTimeout, checkExternal,
    visited, pages, errors, brokenLinks, brokenImages, redirects, queue,
    // Phase-2 collectors (closure-bug fix: explicit pass-through)
    brokenScripts, brokenStylesheets,
    missingMetaDescription, missingCanonical,
    slowPages, slowThresholdMs, anchorMissingId, titlesByUrl,
    timedOutPages, offSiteRedirects, crawlDeadlineTs,
    // URLs the site rate-limited (429 / 503+Retry-After) after backing off:
    // NOT checked, never "broken" (live-crawler-http-helpers.js).
    rateLimited = [],
    // URLs a hosted scan refused to request (a private / loopback / link-local address):
    // NOT checked, never "broken" (`guard`: ssrf-guard.js NODE_EGRESS_GUARD, null off-host).
    blocked = [],
    guard = null,
    auth,
    // #806: canonical alias URL -> the canonical it was folded into
    aliasOf = new Map(),
    // The parsed robots.txt (null: none fetched), fetched ONCE per crawl by live-crawler.js.
    robots = null,
    // Indexability and timing collectors (live-crawler.js; the report reads them).
    indexabilitySkipped = [], pageTimings = [],
    pageMeter: pageMeterTotal = createMeter(), meter = createMeter(),
    timing = { subrequestWallMs: 0 },
    // What may be requested at all (live-crawler-politeness.js): robots.txt Disallow, sensitive auth URLs.
    policy = createPolicy({ baseUrl, robots }),
    // Asset / link checks never run because the crawl's time budget ran out (reported, not silently dropped).
    subrequestsNotRun = { count: 0 },
  } = ctx;
  // URLs the policy declined to request: kept in `visited` (never retried) but not charged to the page budget.
  let skippedPages = 0;
  const outOfTime = () => !!crawlDeadlineTs && Date.now() > crawlDeadlineTs;

  let budgetExhausted = false;
  const checkExternalLink = createExternalLinkChecker(timeout, undefined, guard, ctx.meter);

  while (queue.length > 0 && visited.size - skippedPages < maxPages) {
    // Crawl-wide wall-clock budget (#640): stop taking new pages once there
    // is no longer time to safely attempt one more (worst case: pageTimeout)
    // before the deadline this run was allotted (live-crawler.js's
    // crawlDeadlineTs, derived from the module's own assigned timeout).
    // Whatever is already in `pages` ships as a partial report instead of
    // the runner's outer race timeout discarding it entirely. The very
    // first page is always attempted regardless — an assigned budget
    // smaller than a single page's own timeout is a misconfiguration the
    // runner's own race timer remains the safety net for, not something to
    // fake a deadline for here.
    if (crawlDeadlineTs && visited.size - skippedPages > 0 && Date.now() + pageTimeout > crawlDeadlineTs) {
      budgetExhausted = true;
      break;
    }

    const rawUrl = queue.shift();
    const url = rawUrl && normaliseCrawlUrl(rawUrl);
    if (!url || visited.has(url)) continue;
    visited.add(url);
    // Not requested: robots.txt Disallow or a sensitive auth URL. The policy records it, the report says
    // "not fetched" — it is neither a page checked nor a page that failed.
    if (policy.check(url)) { skippedPages += 1; continue; }

    try {
      // The main page fetch uses its OWN budget (pageTimeout), separate from
      // `timeout` (used below for per-asset/per-link HEAD checks) — a page
      // that stalls must cost at most one bounded slot in the queue, not an
      // unbounded share of the module's overall wall-clock ceiling.
      const pageMeter = createMeter();
      let pageResult;
      try {
        pageResult = await fetchPage(url, pageTimeout, authHeadersFor(url, auth), guard, pageMeter);
      } finally {
        addMeter(pageMeterTotal, pageMeter);
      }
      const record = pageTimingRecord(url, pageResult, pageMeter);
      pageTimings.push(record);

      // #806: a page whose <link rel="canonical"> names a DIFFERENT page on
      // this host is that page's alias (`/index.html`, `/?utm=…`, a trailing-
      // slash twin). It is not recorded as a page of its own — pages, titles
      // and per-page findings de-duplicate under the canonical, which is
      // queued next and recorded once. The alias's links are still followed.
      if (pageResult.status < 400 && pageResult.body && pageResult.contentType?.includes('text/html')) {
        const canonical = aliasTarget({ url, canonicalHref: extractCanonicalHref(pageResult.body), aliasOf });
        if (canonical) {
          aliasOf.set(url, canonical);
          if (!visited.has(canonical) && !queue.includes(canonical)) queue.unshift(canonical);
          for (const link of extractLinks(pageResult.body, baseUrl, url).internal) {
            if (!visited.has(link.href) && !queue.includes(link.href)) queue.push(link.href);
          }
          continue;
        }
      }

      pages.push(pageResult);

      if (pageResult.offSiteRedirect) {
        // #634: the target's own first hop was a normal redirect (fine) —
        // it left the target's origin, so it's disclosed, not graded as a
        // finding against this site.
        offSiteRedirects.push({
          page: url,
          redirectTo: pageResult.finalUrl,
          status: pageResult.status,
          message: 'third-party redirect chain, terminal host ≠ target',
        });
      } else if (pageResult.rateLimited) {
        rateLimited.push({ url, status: pageResult.status, kind: 'page' });
        continue;
      } else if (pageResult.status >= 400) {
        errors.push({ url, status: pageResult.status, type: 'http-error',
          message: `HTTP ${pageResult.status} ${pageResult.statusText}` });
      }

      if (pageResult.redirected) {
        redirects.push({ from: url, to: pageResult.finalUrl, status: pageResult.redirectStatus });
      }

      if (pageResult.redirectCarriesErrorPage) {
        errors.push({ url, status: pageResult.redirectStatus, type: 'redirect-error-page',
          message: `redirect carries an error page (HTTP ${pageResult.redirectStatus} with an __next_error__ body)` });
      }

      if (!pageResult.contentType?.includes('text/html')) continue;
      if (!pageResult.body) continue;

      const body = pageResult.body;
      const textContent = replaceSpans(body, [tagKind(0)]).trim();
      if (textContent.length < 50 && !url.includes('api')) {
        errors.push({ url, type: 'empty-page',
          message: `Page appears blank or nearly empty (${textContent.length} chars of text)` });
      }

      // The page is judged as the page it ACTUALLY is: a URL that redirected to
      // /login is the login screen, so its SEO findings belong to /login (once),
      // never to the URL that was requested.
      const judgedUrl = judgedUrlFor(url, pageResult);
      const indexability = classifyIndexability({ url: judgedUrl, body, headers: pageResult.headers, robots });
      if (!indexability.indexable) {
        indexabilitySkipped.push({ url, ...(judgedUrl !== url ? { judgedAs: judgedUrl } : {}), reasons: indexability.reasons });
      }

      const title = extractTitle(body);
      if (!title) {
        if (!errors.some((e) => e.type === 'missing-title' && e.url === judgedUrl)) {
          errors.push({ url: judgedUrl, type: 'missing-title', message: 'Page has no <title> or title is empty' });
        }
      } else if (indexability.indexable) {
        // Duplicate titles only matter between pages search engines index.
        titlesByUrl.set(judgedUrl, title);
      }

      // An API endpoint that happens to answer HTML (a GraphQL explorer at
      // /api/graphql — gluecron.com, 2026-10-04) is not a page search
      // engines index: no description or canonical is owed. One definition
      // of "API path", shared with the a11y and SEO live checks.
      // Neither is owed on a page that is not indexable (noindex, X-Robots-Tag,
      // robots.txt Disallow): a canonical would contradict the noindex.
      if (!isApiEndpointPath(url) && indexability.indexable) {
        if (!hasHeadTag(body, 'meta', { name: 'description' }, 'content')
          && !missingMetaDescription.some((m) => m.url === judgedUrl)) {
          missingMetaDescription.push({ url: judgedUrl, message: 'No meta description tag' });
        }
        if (!hasHeadTag(body, 'link', { rel: 'canonical' }, 'href')
          && !missingCanonical.some((m) => m.url === judgedUrl)) {
          missingCanonical.push({ url: judgedUrl, message: 'No <link rel="canonical"> tag' });
        }
      }

      if (pageResult.responseMs && pageResult.responseMs > slowThresholdMs) {
        slowPages.push({ url, responseMs: pageResult.responseMs,
          message: `Page took ${pageResult.responseMs}ms (threshold ${slowThresholdMs}ms)` });
      }

      const idsOnPage = new Set();
      const idRegex = /\bid\s*=\s*["']([^"'\s]+)["']/gi;
      let idMatch;
      while ((idMatch = idRegex.exec(body)) !== null) {
        idsOnPage.add(idMatch[1]);
      }
      const anchorRegex = /<a\s+[^>]*href\s*=\s*["']#([^"'\s]+)["']/gi;
      let anchorMatch;
      while ((anchorMatch = anchorRegex.exec(body)) !== null) {
        const targetId = anchorMatch[1];
        // HTML: a fragment of "top" (any case) scrolls to the top of the
        // document when no element has that id — it is never broken.
        if (/^top$/i.test(targetId)) continue;
        if (!idsOnPage.has(targetId)) {
          anchorMissingId.push({ page: url, anchor: `#${targetId}`,
            message: `<a href="#${targetId}"> targets a non-existent id` });
        }
      }

      // Judged where a visitor sees it (errorContentTypes, the one rule).
      for (const type of errorContentTypes({
        title: extractTitle(body) || '',
        headings: extractTopHeadings(body),
        visibleText: extractVisibleText(body),
      })) {
        errors.push({ url, type, message: `Error pattern detected on page: "${type}"` });
      }

      // A link that requires POST (data-method, hx-post...) is never requested; it is queued so the skip is counted.
      policy.markPostOnly(postOnlyHrefs(body, url));
      const links = extractLinks(body, baseUrl, url);
      for (const link of links.internal) {
        if (!visited.has(link.href) && !queue.includes(link.href)) queue.push(link.href);
      }

      const subrequestsStartedAt = Date.now();
      const images = extractImages(body, baseUrl, url);
      for (const imgUrl of images) {
        if (policy.check(imgUrl, { kind: 'image' })) continue;
        if (outOfTime()) { subrequestsNotRun.count += 1; continue; }
        try {
          // authHeadersFor is same-origin gated — external images get no auth
          const imgResult = await checkUrl(imgUrl, timeout, authHeadersFor(imgUrl, auth), guard, meter);
          if (imgResult.rateLimited) {
            rateLimited.push({ url: imgResult.url, status: imgResult.status, kind: 'image' });
          } else if (imgResult.status >= 400) {
            brokenImages.push({ page: url, image: imgUrl, status: imgResult.status });
          }
        } catch (err) {
          if (err && err.blocked) blocked.push({ url: imgUrl, kind: 'image', reason: err.reason });
          else brokenImages.push({ page: url, image: imgUrl, status: 'timeout/error' });
        }
      }

      await collectAssetStatuses(body, url, timeout, brokenScripts, brokenStylesheets, auth, rateLimited, { guard, blocked, meter, policy, outOfTime, subrequestsNotRun });

      if (checkExternal) {
        for (const link of links.external.filter((l) => !policy.check(l.href, { kind: 'external-link' })).slice(0, 20)) {
          if (outOfTime()) { subrequestsNotRun.count += 1; continue; }
          const linkResult = await checkExternalLink(link.href);
          if (linkResult.blocked) {
            if (!blocked.some((b) => b.url === link.href)) blocked.push({ url: link.href, kind: 'external-link', reason: linkResult.reason });
          } else if (linkResult.error) {
            recordBrokenLink(brokenLinks, { page: url, link: link.href, status: 'timeout/error', type: 'external' });
          } else if (linkResult.rateLimited) {
            if (!rateLimited.some((r) => r.url === link.href)) rateLimited.push({ url: link.href, status: linkResult.status, kind: 'external-link', ...(linkResult.reason ? { reason: linkResult.reason } : {}) });
          } else if (linkResult.status >= 400) {
            recordBrokenLink(brokenLinks, { page: url, link: link.href, status: linkResult.status, type: 'external' });
          }
        }
      }

      record.subrequestMs = Date.now() - subrequestsStartedAt;
      timing.subrequestWallMs += record.subrequestMs;

      if (url.startsWith('https://')) {
        const httpResources = body.match(/(?:src|href|action)\s*=\s*["']http:\/\//gi);
        if (httpResources && httpResources.length > 0) {
          errors.push({ url, type: 'mixed-content',
            message: `${httpResources.length} HTTP resource(s) on HTTPS page (mixed content)` });
        }
      }

    } catch (err) {
      if (err && err.isTimeout) {
        const elapsedMs = err.elapsedMs || pageTimeout;
        timedOutPages.push({ url, elapsedMs, message: `Page fetch timed out after ${elapsedMs}ms (budget ${pageTimeout}ms)` });
      } else if (err && err.blocked) {
        // A page a hosted scan refuses to request is NOT checked, never a fetch failure.
        blocked.push({ url, kind: 'page', reason: err.reason });
      } else {
        errors.push({ url, type: 'fetch-error', message: 'Could not reach target URL during HTTP crawl.', diagnostic: diagnosticText(err) });
      }
    }
  }

  return { budgetExhausted };
}

async function collectAssetStatuses(body, url, timeout, brokenScripts, brokenStylesheets, auth, rateLimited = [], egress = {}) {
  const { guard = null, blocked = [], meter, policy = null, outOfTime = () => false, subrequestsNotRun = { count: 0 } } = egress;
  const scriptRegex = /<script[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
  const scriptUrls = new Set();
  let scriptMatch;
  while ((scriptMatch = scriptRegex.exec(body)) !== null) {
    try {
      const resolved = new URL(scriptMatch[1].trim(), url).href;
      scriptUrls.add(resolved);
    } catch { /* error-ok — malformed script src — nothing to fetch */ }
  }
  for (const scriptUrl of scriptUrls) {
    if (policy && policy.check(scriptUrl, { kind: 'script' })) continue;
    if (outOfTime()) { subrequestsNotRun.count += 1; continue; }
    try {
      const r = await checkUrl(scriptUrl, timeout, authHeadersFor(scriptUrl, auth), guard, meter);
      if (r.rateLimited) rateLimited.push({ url: r.url, status: r.status, kind: 'script' });
      else if (r.status >= 400) brokenScripts.push({ page: url, script: scriptUrl, status: r.status });
    } catch (err) {
      if (err && err.blocked) blocked.push({ url: scriptUrl, kind: 'script', reason: err.reason });
      else brokenScripts.push({ page: url, script: scriptUrl, status: 'timeout/error' });
    }
  }

  const styleRegex = /<link\s+[^>]*rel\s*=\s*["'](?:stylesheet|preload)["'][^>]*href\s*=\s*["']([^"']+)["']/gi;
  const styleUrls = new Set();
  let styleMatch;
  while ((styleMatch = styleRegex.exec(body)) !== null) {
    try {
      const resolved = new URL(styleMatch[1].trim(), url).href;
      styleUrls.add(resolved);
    } catch { /* error-ok — malformed stylesheet href — nothing to fetch */ }
  }
  for (const styleUrl of styleUrls) {
    if (policy && policy.check(styleUrl, { kind: 'stylesheet' })) continue;
    if (outOfTime()) { subrequestsNotRun.count += 1; continue; }
    try {
      const r = await checkUrl(styleUrl, timeout, authHeadersFor(styleUrl, auth), guard, meter);
      if (r.rateLimited) rateLimited.push({ url: r.url, status: r.status, kind: 'stylesheet' });
      else if (r.status >= 400) brokenStylesheets.push({ page: url, stylesheet: styleUrl, status: r.status });
    } catch (err) {
      if (err && err.blocked) blocked.push({ url: styleUrl, kind: 'stylesheet', reason: err.reason });
      else brokenStylesheets.push({ page: url, stylesheet: styleUrl, status: 'timeout/error' });
    }
  }
}

module.exports = {
  hasHeadTag, crawlWithHttp, pageTimingRecord, judgedUrlFor };
