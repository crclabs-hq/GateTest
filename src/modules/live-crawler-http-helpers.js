'use strict';

const http = require('http');
const https = require('https');
const { URL } = require('url');
const { extractTitle, replaceSpans, commentKind, elementKind } = require('../core/html-extract');

const UA = 'GateTest/1.0 (Quality Assurance Crawler)';

// Enough to see the `<html id="__next_error__">` root of a Next.js error
// shell, small enough that a hostile redirect body cannot balloon memory.
const REDIRECT_BODY_CAP = 64 * 1024;
const REDIRECT_ERROR_PAGE_MARKER = /id\s*=\s*["']__next_error__["']/;

function collectBody(res, cap) {
  return new Promise((resolve) => {
    let body = '';
    res.on('data', (chunk) => { if (body.length < cap) body += chunk; });
    res.on('end', () => resolve(body));
    res.on('error', () => resolve(body));
  });
}

/**
 * What a hosted scan adds to a node request (`guard` is src/core/ssrf-guard.js
 * NODE_EGRESS_GUARD; null = the CLI on the operator's own machine, nothing added):
 * an IP-literal host in a private range is refused before any socket opens, and the
 * address a name resolves to is checked at connect time, so the address that is dialled
 * is the address that was checked (no DNS-rebinding window). The refusal is an Error
 * with `.blocked` set, never a broken-link verdict: callers say "not checked".
 */
function egressOptions(guard, parsedUrl) {
  if (!guard) return {};
  const reason = guard.blockReason(parsedUrl.hostname);
  if (reason) {
    const err = new Error(`refused: ${reason}`);
    err.blocked = true;
    err.reason = reason;
    throw err;
  }
  return { lookup: guard.lookup };
}

/** A same-origin redirect chain longer than this, or one that revisits a URL, is a loop: reported, not followed. */
const MAX_REDIRECT_HOPS = 10;

function fetchPageOnce(url, timeout, extraHeaders, _originHost, guard, chain) {
  // The chain this entry has walked: a visited set and a hop count, threaded through the recursive follows.
  // A site that redirects every path (even its login page) to itself would otherwise recurse until the heap is gone.
  const walked = chain || { hops: 0, seen: new Set([url]) };
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    // The origin THIS crawl entry started at — threaded through recursive
    // redirect-follows below so a later hop is judged against where the
    // chain began, not merely against the immediately previous hop (#634).
    const originHost = _originHost || parsedUrl.origin;
    const client = parsedUrl.protocol === 'https:' ? https : http;
    const startedAt = Date.now();

    const req = client.get(url, {
      timeout,
      ...egressOptions(guard, parsedUrl),
      headers: {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,*/*',
        ...(extraHeaders || {}),
      },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        let redirectUrl;
        let redirectOrigin;
        try {
          redirectUrl = new URL(res.headers.location, url).href;
          redirectOrigin = new URL(redirectUrl).origin;
        } catch {
          // Malformed Location header — nothing safe to follow; treat this
          // hop as terminal rather than let a broken redirect reject/hang.
          resolve({
            url, finalUrl: url, status: res.statusCode, statusText: res.statusMessage,
            contentType: res.headers['content-type'] || '', headers: res.headers, body: '',
            redirected: false, responseMs: Date.now() - startedAt,
          });
          res.resume();
          return;
        }

        if (redirectOrigin === originHost && (walked.seen.has(redirectUrl) || walked.hops >= MAX_REDIRECT_HOPS)) {
          resolve({
            url, finalUrl: url, status: res.statusCode, statusText: res.statusMessage,
            contentType: res.headers['content-type'] || '', headers: res.headers, body: '',
            redirected: false, redirectLoop: true, responseMs: Date.now() - startedAt,
          });
          res.resume();
          return;
        }

        if (redirectOrigin !== originHost) {
          // Off-site hop (#634): the site being crawled answered with a
          // perfectly ordinary redirect — 2xx/3xx from the target's OWN
          // origin is fine, and grading stops right there. The bug was
          // following the chain FURTHER once it left the target, ending up
          // on a page this crawl does not own and reporting THAT status
          // against the original URL (reproduced: gluecron.com/login/google
          // → Google's own OAuth redirect chain → a 404 on
          // accounts.google.com, reported as a broken link on gluecron.com).
          resolve({
            url, finalUrl: redirectUrl, status: res.statusCode, statusText: res.statusMessage,
            contentType: res.headers['content-type'] || '', headers: res.headers, body: '',
            redirected: true, redirectStatus: res.statusCode, originalUrl: url,
            offSiteRedirect: true, responseMs: Date.now() - startedAt,
          });
          res.resume();
          return;
        }

        // Auth headers only follow a redirect that stays on the same origin —
        // never leak session material to a third-party redirect target.
        const redirectHeaders =
          redirectOrigin === parsedUrl.origin ? extraHeaders : undefined;
        // A redirect is supposed to carry no page. Read this hop's body
        // (capped) so a 3xx that ships a rendered framework error page —
        // Next.js `<html id="__next_error__">` — is disclosed instead of
        // silently followed (#812: /docs answered 307 with a 16 KB one).
        collectBody(res, REDIRECT_BODY_CAP).then((hopBody) => {
          const hopIsErrorPage = REDIRECT_ERROR_PAGE_MARKER.test(hopBody);
          return fetchPageOnce(redirectUrl, timeout, redirectHeaders, originHost, guard, { hops: walked.hops + 1, seen: new Set(walked.seen).add(redirectUrl) }).then(redirectResult => {
            resolve({
              ...redirectResult,
              redirected: true,
              redirectStatus: res.statusCode,
              originalUrl: url,
              ...(hopIsErrorPage || redirectResult.redirectCarriesErrorPage
                ? { redirectCarriesErrorPage: true }
                : {}),
            });
          });
        }).catch(reject);
        return;
      }

      let body = '';
      let bytes = 0;
      const ttfbMs = Date.now() - startedAt;
      res.on('data', chunk => { body += chunk; bytes += chunk.length; });
      res.on('end', () => {
        resolve({
          url,
          finalUrl: url,
          status: res.statusCode,
          statusText: res.statusMessage,
          contentType: res.headers['content-type'] || '',
          // The response headers, kept with the page so the page-level
          // modules can audit every crawled page's headers/cookies (#815).
          headers: res.headers,
          body,
          redirected: false,
          responseMs: Date.now() - startedAt,
          // Time to the response headers, and the body's size in bytes (this hop).
          ttfbMs,
          bytes,
        });
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      // Flagged (not just worded) so a caller can tell "this page stalled"
      // apart from any other network failure without parsing message text.
      const err = new Error(`Timeout after ${timeout}ms`);
      err.isTimeout = true;
      err.elapsedMs = Date.now() - startedAt;
      reject(err);
    });
  });
}

function checkUrlOnce(url, timeout, extraHeaders, method = 'HEAD', guard) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const client = parsedUrl.protocol === 'https:' ? https : http;

    const req = client.request(url, {
      method,
      timeout,
      ...egressOptions(guard, parsedUrl),
      headers: { 'User-Agent': UA, ...(extraHeaders || {}) },
    }, (res) => {
      resolve({ url, status: res.statusCode, statusText: res.statusMessage, headers: res.headers });
      // A GET is only here for its status line: stop the body.
      if (method === 'GET') res.destroy(); else res.resume();
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Timeout'));
    });
    req.end();
  });
}

// Link (and image) extraction runs a flat regex over raw HTML, so it must
// never be shown text that only LOOKS like markup: `<script>`/`<style>`/
// `<template>` bodies and HTML comments can all contain a literal
// `href="..."` or `src="..."` that is not a real link (e.g. an inline
// templating script emitting anchor markup as a string — reproduced on
// gluecron.com, which 404'd on a URL lifted from its own markdown-preview
// script). One strip, imported by every raw-HTML extractor in this file.
function stripNonNavigableRegions(html) {
  // One linear pass per kind, in the order the regexes ran (html-extract.js `replaceSpans`).
  let stripped = replaceSpans(html, [commentKind]);
  for (const name of ['script', 'style', 'template']) {
    stripped = replaceSpans(stripped, [elementKind([name], { closer: 'plain' })]);
  }
  // Resource hints (<link rel="preconnect"|"dns-prefetch">, and
  // rel="preload"/"modulepreload" specifically for as="font") name an
  // origin or a URL the browser should warm up — they are never a page
  // navigation, so blank the whole tag out before the href regex runs.
  stripped = replaceSpans(stripped, [elementKind(['link'])], (tag) => (isResourceHintLinkTag(tag) ? '' : tag));
  return stripped;
}

function isResourceHintLinkTag(linkTag) {
  const relMatch = linkTag.match(/\brel\s*=\s*["']([^"']+)["']/i);
  if (!relMatch) return false;
  const rels = relMatch[1].toLowerCase().split(/\s+/);
  if (rels.includes('preconnect') || rels.includes('dns-prefetch')) return true;
  if (rels.includes('preload') || rels.includes('modulepreload')) {
    const asMatch = linkTag.match(/\bas\s*=\s*["']([^"']+)["']/i);
    return !!asMatch && asMatch[1].toLowerCase() === 'font';
  }
  return false;
}

// One definition of "which URL is this" for the crawl (#806). `new URL()`
// already gives an empty path its `/` and drops a default port, but the
// queue was seeded with the raw target string (`https://tallrig.com`) while
// every discovered link was resolved (`https://tallrig.com/`), so the apex
// was fetched twice and its title reported as a duplicate. Every URL that
// enters `visited`, the queue or a link list goes through here: empty path
// becomes `/`, default ports and the fragment are dropped.
function normaliseCrawlUrl(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href;
  } catch { return url; }
}

// The href of the page's own <link rel="canonical">, whatever the attribute
// order, or null. Commented-out and templated markup is ignored.
function extractCanonicalHref(html) {
  const navigableHtml = stripNonNavigableRegions(html || '');
  const linkRe = /<link\b[^>]*>/gi;
  let m;
  while ((m = linkRe.exec(navigableHtml)) !== null) {
    const rel = m[0].match(/\brel\s*=\s*["']([^"']+)["']/i);
    if (!rel || !rel[1].toLowerCase().split(/\s+/).includes('canonical')) continue;
    const href = m[0].match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (href && href[1].trim()) return href[1].trim();
  }
  return null;
}

// What a crawled page is, once its canonical is honoured (#806). Returns the
// normalised canonical URL when it is a DIFFERENT page on the same host —
// the page is then an alias that both engines skip recording (the canonical
// is queued and recorded once, so pages, titles and links de-duplicate under
// it) — or null when the page stands for itself: no canonical, self-
// canonical, cross-host canonical (a syndicated copy is not this site's
// duplicate), unparseable, or a canonical cycle (the target was itself an
// alias, so honouring it would drop both).
function aliasTarget({ url, canonicalHref, aliasOf }) {
  if (!canonicalHref) return null;
  let target;
  let self;
  try {
    self = new URL(url);
    target = new URL(canonicalHref, url);
  } catch { return null; }
  if (target.host !== self.host || target.protocol !== self.protocol) return null;
  const key = normaliseCrawlUrl(target.href);
  if (key === normaliseCrawlUrl(self.href)) return null;
  if (aliasOf.has(key)) return null;
  return key;
}

function extractLinks(html, baseUrl, pageUrl) {
  const internal = [];
  const external = [];
  const hrefRegex = /href\s*=\s*["']([^"'#]+)/gi;
  let match;
  const navigableHtml = stripNonNavigableRegions(html);

  while ((match = hrefRegex.exec(navigableHtml)) !== null) {
    const href = match[1].trim();
    if (href.startsWith('mailto:') || href.startsWith('tel:') ||
        href.startsWith('javascript:') || href.startsWith('data:')) continue;

    try {
      const resolved = normaliseCrawlUrl(new URL(href, pageUrl).href);
      if (resolved.startsWith(baseUrl)) {
        internal.push({ href: resolved, source: pageUrl });
      } else if (href.startsWith('http')) {
        external.push({ href: resolved, source: pageUrl });
      }
    } catch { /* error-ok — malformed href — nothing to crawl */ }
  }

  return { internal, external };
}

// "What is this page's <title>" — imported by the HTTP engine's
// missing-title check, whose finding feeds the duplicate-title grouping in
// live-crawler.js (titlesByUrl). A bare `/<title>/` requires an
// attribute-free tag; framework-rendered pages commonly emit
// `<title data-sm="...">` and were reported as missing a title they plainly
// had (tallrig.com, #641). The browser engine reads `page.title()` off the
// real DOM instead of this regex, so it never had this bug and doesn't call
// this helper — but if it's ever changed to parse raw HTML for a title, this
// is the one function to reach for. The one definition now lives in
// `src/core/html-extract.js` (#653: also shared with `src/modules/seo.js`
// and the website's quick URL scan) — re-exported here for backward
// compatibility with existing callers of this module.

// One definition of "what icon does this page declare" — <link rel="icon">,
// the legacy "shortcut icon" (splits into the tokens ['shortcut','icon'], so
// checking for the 'icon' token alone covers it) and apple-touch-icon are
// all "the site has a favicon" as far as a user/browser is concerned (#641:
// live-crawler.js previously only ever probed /favicon.ico and flagged
// tallrig.com despite its declared <link rel="icon" href="/favicon.svg">).
// Reuses stripNonNavigableRegions so a <link> sitting inside a commented-out
// or templated block is never mistaken for a live declaration.
function extractDeclaredIconHref(html) {
  const navigableHtml = stripNonNavigableRegions(html);
  const linkRe = /<link\b[^>]*>/gi;
  let m;
  while ((m = linkRe.exec(navigableHtml)) !== null) {
    const tag = m[0];
    const relMatch = tag.match(/\brel\s*=\s*["']([^"']+)["']/i);
    if (!relMatch) continue;
    const rels = relMatch[1].toLowerCase().split(/\s+/);
    if (!rels.includes('icon') && !rels.includes('apple-touch-icon')) continue;
    const hrefMatch = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (hrefMatch && hrefMatch[1].trim()) return hrefMatch[1].trim();
  }
  return null;
}

function extractImages(html, baseUrl, pageUrl) {
  const images = [];
  const srcRegex = /<img[^>]+src\s*=\s*["']([^"']+)/gi;
  let match;
  const navigableHtml = stripNonNavigableRegions(html);

  while ((match = srcRegex.exec(navigableHtml)) !== null) {
    // An inline data:/blob: image is part of the page; there is nothing to
    // fetch, so it cannot be broken or time out (gatetest.io badge, 2026-10-03).
    if (/^\s*(?:data|blob):/i.test(match[1])) continue;
    try {
      const resolved = new URL(match[1].trim(), pageUrl).href;
      images.push(resolved);
    } catch { /* error-ok — malformed img src — nothing to fetch */ }
  }

  return images;
}

function getSuggestion(errorType) {
  const suggestions = {
    'http-error': 'Check server routes and ensure all pages return 200 status',
    'empty-page': 'Page is rendering blank — check component rendering and data loading',
    'missing-title': 'Add a <title> tag to every page for SEO and usability',
    'app-error': 'Application error displayed to users — check error boundaries and server logs',
    'server-error': 'Internal server error — check server logs and API endpoints',
    '404-content': 'Page displays 404 content — fix routing or remove dead links',
    'generic-error': 'Error message visible to users — fix the underlying issue',
    'js-error-in-html': 'JavaScript error rendered in page — check console and error boundaries',
    'js-runtime-error': 'JavaScript runtime error — check for null/undefined access patterns',
    'module-error': 'Module not found error — check imports and build configuration',
    'hydration-error': 'React hydration mismatch — ensure server and client render match',
    'runtime-error': 'Unhandled runtime error — add error boundaries and fix root cause',
    'mixed-content': 'HTTP resources on HTTPS page — update all resource URLs to HTTPS',
    'fetch-error': 'Page could not be loaded — check if the server is running',
    'redirect-error-page': 'A redirect answered with a rendered error page — the route throws before it redirects; make it a next.config redirect or fix the exception',
  };
  return suggestions[errorType] || 'Investigate and fix the issue';
}

// ── Error-page content: one definition for both crawl engines ───────────
// A page is an error page when it states an error where a visitor sees it:
// its <title> or a top heading, or anywhere on a page with little else on
// it. A full page whose copy MENTIONS "something went wrong" or "page not
// found" (product copy, docs), and a framework's serialized not-found
// component inside a <script>, are not error pages (gatetest.io
// 2026-10-03: 52 healthy pages flagged as 404-content).
const ERROR_PATTERNS = [
  { regex: /application error/i, type: 'app-error' },
  { regex: /internal server error/i, type: 'server-error' },
  { regex: /page not found|page could not be found/i, type: '404-content' },
  { regex: /something went wrong/i, type: 'generic-error' },
  { regex: /uncaught (type)?error/i, type: 'js-error-in-html' },
  { regex: /cannot read propert/i, type: 'js-runtime-error' },
  { regex: /module not found/i, type: 'module-error' },
  { regex: /hydration failed/i, type: 'hydration-error' },
  { regex: /unhandled runtime error/i, type: 'runtime-error' },
];
const ERROR_PAGE_MAX_TEXT = 600;

/** Error-pattern types a page shows, judged by where they appear. */
function errorContentTypes({ title = '', headings = [], visibleText = '' }) {
  const prominent = [title || '', ...(headings || [])].join('\n');
  const shortPage = String(visibleText || '').trim().length < ERROR_PAGE_MAX_TEXT;
  return ERROR_PATTERNS
    .filter(({ regex }) => regex.test(prominent) || (shortPage && regex.test(visibleText || '')))
    .map(({ type }) => type);
}

// ── One check, and one finding, per external URL ─────────────────────────
// A footer link appears on every page. Checking it per page re-requested the
// same URL ~105 times on gatetest.io and reported it 105 times (2026-10-03).
// The result is cached for the crawl, and a broken URL is ONE entry that
// lists the pages linking to it.
function createExternalLinkChecker(timeout, check, guard, meter) {
  const run = check || ((href, t) => checkUrl(href, t, undefined, guard, meter));
  const cache = new Map(); // href -> Promise<{status, rateLimited?} | {error, blocked?}>
  return function checkExternal(href) {
    if (!cache.has(href)) {
      cache.set(href, run(href, timeout).then((r) => r, (err) => ({ error: err && err.message ? err.message : 'error', ...(err && err.blocked ? { blocked: true, reason: err.reason } : {}) })));
    }
    return cache.get(href);
  };
}

/** Add a broken link, merging repeats of the same URL into one entry with a `pages` list. */
function recordBrokenLink(brokenLinks, entry) {
  const existing = brokenLinks.find((b) => b.link === entry.link && b.type === entry.type);
  if (existing) {
    existing.pages = existing.pages || [existing.page];
    if (!existing.pages.includes(entry.page)) existing.pages.push(entry.page);
    existing.occurrences = existing.pages.length;
    return;
  }
  brokenLinks.push({ ...entry, pages: [entry.page], occurrences: 1 });
}

// ── Rate limiting is the site's answer to OUR request rate ───────────────
// A 429 (or a 503 that carries Retry-After) says "slow down", not "this
// page is broken". The crawler fetches a page plus its scripts, styles and
// images back to back, and over 100 pages that burst tripped gluecron.com's
// limiter: ~35 pages reported as HTTP 429 failures, while 120 parallel
// requests from a browser drew none (2026-10-03). So: honour Retry-After
// (capped), back off this host for the rest of the crawl, retry twice, and
// if it is still limiting, return the response marked `rateLimited` —
// callers report that page as "not checked", never as a broken page.
const RATE_LIMIT_MAX_WAIT_MS = 10000;
const RATE_LIMIT_RETRIES = 2;
// Global politeness: at most this many of OUR requests in flight to one host (the engines are
// sequential, and withRateLimitRetry enforces the same bound for any caller).
const MAX_CONCURRENT_REQUESTS_PER_HOST = 1;
const BACKOFF_FIRST_MS = 250;
const BACKOFF_MAX_MS = 2000;

// Backoff belongs to the rate-limit BUCKET that answered 429, not to the host: one strict endpoint
// (/forgot-password) must not slow /pricing. A bucket is the one named by the response's
// RateLimit-Policy / X-RateLimit-Policy / X-RateLimit-Bucket / X-RateLimit-Resource header, else the URL path.
const hostDelayMs = new Map(); // bucket key -> politeness delay after a 429, for this process's crawl
const bucketNotBefore = new Map(); // bucket key -> epoch ms before which its Retry-After forbids a request
const pathBucket = new Map(); // host+path -> the named bucket a response said it belongs to
const hostPacing = new Map(); // host -> { intervalMs, lastAt }: robots.txt Crawl-delay
const hostLane = new Map(); // host -> tail of the promise chain that serialises requests to it
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hostAndPath(url) {
  try { const u = new URL(url); return { host: u.host, path: u.host + u.pathname }; } catch { return { host: '', path: String(url) }; }
}

function headerOf(headers, name) {
  const h = headers || {};
  const v = h[name] !== undefined ? h[name] : h[name.replace(/(^|-)([a-z])/g, (m, d, c) => d + c.toUpperCase())];
  return Array.isArray(v) ? v.join(',') : v;
}

/** The bucket name a response declares for itself, or null. `"burst";q=100;w=60` names "burst". */
function declaredBucket(headers) {
  const policy = headerOf(headers, 'ratelimit-policy') || headerOf(headers, 'x-ratelimit-policy');
  if (policy) {
    const named = /^\s*"([^"]+)"/.exec(String(policy));
    return `policy:${named ? named[1] : String(policy).trim()}`;
  }
  const named = headerOf(headers, 'x-ratelimit-bucket') || headerOf(headers, 'x-ratelimit-resource');
  return named ? `bucket:${String(named).trim()}` : null;
}

/** The backoff key for a URL: its learned named bucket if a response ever declared one, else its path. */
function bucketKeyFor(url) {
  const { path } = hostAndPath(url);
  return pathBucket.get(path) || `path:${path}`;
}

function learnBucket(url, headers) {
  const declared = declaredBucket(headers);
  if (!declared) return null;
  const { host, path } = hostAndPath(url);
  const key = `${host}|${declared}`;
  pathBucket.set(path, key);
  return key;
}

/** robots.txt Crawl-delay: at least `intervalMs` between our requests to this URL's host (0 clears it). */
function setHostPacing(url, intervalMs) {
  const { host } = hostAndPath(url);
  if (!host) return;
  if (intervalMs > 0) hostPacing.set(host, { intervalMs, lastAt: 0 }); else hostPacing.delete(host);
}

async function paceHost(url, meter) {
  const { host } = hostAndPath(url);
  const pace = hostPacing.get(host);
  if (!pace) return;
  const wait = pace.lastAt + pace.intervalMs - Date.now();
  if (wait > 0) await timedSleep(wait, meter, 'politenessMs');
  pace.lastAt = Date.now();
}

function isRateLimited(res) {
  if (!res) return false;
  if (res.status === 429) return true;
  const h = res.headers || {};
  return res.status === 503 && (h['retry-after'] !== undefined || h['Retry-After'] !== undefined);
}

function retryAfterMs(res, attempt) {
  const h = (res && res.headers) || {};
  const raw = h['retry-after'] !== undefined ? h['retry-after'] : h['Retry-After'];
  let ms = NaN;
  if (raw !== undefined) {
    const secs = Number(raw);
    ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(raw) - Date.now();
  }
  if (!Number.isFinite(ms) || ms < 0) ms = 1000 * 2 ** attempt;
  return Math.min(ms, RATE_LIMIT_MAX_WAIT_MS);
}

// `meter` (live-crawler-timing.js createMeter) is optional: when given, it is told
// how long each request took, how long the two sleeps below lasted, and what the
// site answered with, so a crawl can show where its time went.
// Politeness (backoff after a 429, robots.txt Crawl-delay) may never eat the whole crawl: once a crawl has
// slept `capMs` of it, further politeness sleeps are skipped and the cap is reported. Reset per crawl.
const politenessBudget = { capMs: Infinity, usedMs: 0, hit: false };
function setPolitenessBudget(capMs) {
  politenessBudget.capMs = capMs > 0 ? capMs : Infinity;
  politenessBudget.usedMs = 0;
  politenessBudget.hit = false;
}
const politenessBudgetState = () => ({ capMs: Number.isFinite(politenessBudget.capMs) ? politenessBudget.capMs : null, usedMs: politenessBudget.usedMs, hit: politenessBudget.hit });

async function timedSleep(ms, meter, field) {
  if (field === 'politenessMs') {
    const left = politenessBudget.capMs - politenessBudget.usedMs;
    if (ms > left) { politenessBudget.hit = true; ms = Math.max(0, left); }
    politenessBudget.usedMs += ms;
    if (ms <= 0) return;
  }
  const t = Date.now();
  await sleep(ms);
  if (meter) meter[field] += Date.now() - t;
}

async function withRateLimitRetry(url, once, meter) {
  const { host } = hostAndPath(url);
  const previous = hostLane.get(host) || Promise.resolve();
  const turn = previous.then(() => attemptsWithBackoff(url, once, meter), () => attemptsWithBackoff(url, once, meter));
  hostLane.set(host, turn.catch(() => {}));
  return turn;
}

async function attemptsWithBackoff(url, once, meter) {
  let res;
  for (let attempt = 0; ; attempt += 1) {
    const key = bucketKeyFor(url);
    // This bucket's own Retry-After (set by an earlier 429), never another bucket's.
    const forbiddenFor = Math.min((bucketNotBefore.get(key) || 0) - Date.now(), RATE_LIMIT_MAX_WAIT_MS);
    if (forbiddenFor > 0) await timedSleep(forbiddenFor, meter, 'retryAfterMs');
    const delay = hostDelayMs.get(key) || 0;
    if (delay) await timedSleep(delay, meter, 'politenessMs');
    await paceHost(url, meter);
    const startedAt = Date.now();
    try { res = await once(); } finally {
      if (meter) { meter.networkMs += Date.now() - startedAt; meter.requests += 1; }
    }
    const declared = learnBucket(url, res && res.headers);
    if (!isRateLimited(res)) return res;
    const limitedKey = declared || bucketKeyFor(url);
    if (meter) {
      meter.rateLimitResponses += 1;
      if (res.status === 429) meter.http429 += 1;
      const h = res.headers || {};
      if (h['retry-after'] !== undefined) meter.retryAfter.push(String(h['retry-after']));
      meter.limited.push({ url, status: res.status, retryAfter: h['retry-after'] !== undefined ? String(h['retry-after']) : null });
    }
    const wait = retryAfterMs(res, attempt);
    const current = hostDelayMs.get(limitedKey) || 0;
    hostDelayMs.set(limitedKey, Math.min(Math.max(current * 2, BACKOFF_FIRST_MS), BACKOFF_MAX_MS));
    bucketNotBefore.set(limitedKey, Date.now() + wait);
    if (attempt >= RATE_LIMIT_RETRIES) return { ...res, rateLimited: true };
  }
}

function fetchPage(url, timeout, extraHeaders, guard, meter) {
  return withRateLimitRetry(url, () => fetchPageOnce(url, timeout, extraHeaders, undefined, guard), meter);
}

// A bot challenge is the site refusing a scanner, not the page being gone:
// Cloudflare answers 403 with `cf-mitigated: challenge` (claude.ai,
// npmjs.com, vultr.com on 2026-10-04), other WAFs a 403 from the edge.
function isBotChallenge(res) {
  if (!res || (res.status !== 403 && res.status !== 503)) return false;
  const h = res.headers || {};
  const mitigated = String(h['cf-mitigated'] || '').toLowerCase();
  if (mitigated === 'challenge') return true;
  const server = String(h.server || '').toLowerCase();
  return res.status === 403 && (/^cloudflare$|akamaighost|^ddos-guard/.test(server) || h['x-amzn-waf-action'] !== undefined);
}

async function checkUrl(url, timeout, extraHeaders, guard, meter) {
  let res = await withRateLimitRetry(url, () => checkUrlOnce(url, timeout, extraHeaders, 'HEAD', guard), meter);
  // Some servers answer HEAD with 404/405/403 for a page a browser's GET
  // gets fine (marketplace.visualstudio.com/items: HEAD 404, GET 200). A
  // link is broken only if a GET fails too.
  if (res && !res.rateLimited && res.status >= 400) {
    const viaGet = await withRateLimitRetry(url, () => checkUrlOnce(url, timeout, extraHeaders, 'GET', guard), meter);
    if (viaGet) res = viaGet;
  }
  if (res && !res.rateLimited && isBotChallenge(res)) return { ...res, rateLimited: true, reason: 'bot-challenge' };
  return res;
}

module.exports = {
  isBotChallenge, stripNonNavigableRegions,
  fetchPage, checkUrl, extractLinks, extractImages, getSuggestion,
  extractTitle, extractDeclaredIconHref,
  normaliseCrawlUrl, extractCanonicalHref, aliasTarget,
  isRateLimited, retryAfterMs, _hostDelayMs: hostDelayMs,
  setHostPacing, paceHost, setPolitenessBudget, politenessBudgetState, bucketKeyFor, declaredBucket, MAX_CONCURRENT_REQUESTS_PER_HOST, RATE_LIMIT_MAX_WAIT_MS,
  _resetBackoff: () => { hostDelayMs.clear(); bucketNotBefore.clear(); pathBucket.clear(); hostPacing.clear(); setPolitenessBudget(0); },
  errorContentTypes, ERROR_PATTERNS,
  createExternalLinkChecker, recordBrokenLink,
};
