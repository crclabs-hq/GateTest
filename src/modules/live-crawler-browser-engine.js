'use strict';
const { diagnosticText } = require('../core/diagnostic');

const {
  normaliseCrawlUrl, aliasTarget, errorContentTypes,
  createExternalLinkChecker, recordBrokenLink, paceHost,
} = require('./live-crawler-http-helpers');
const { createMeter } = require('./live-crawler-timing');
const { createPolicy } = require('./live-crawler-politeness');
const { sameOrigin, parseCookiesForBrowser } = require('./live-crawler-auth');
const { guardBrowserContext } = require('../core/ssrf-guard');
const { launchBrowser } = require('../core/browser-launcher');
const { stableGoto, installThirdPartyStubs, withPageTimeout, DEFAULT_PAGE_CALL_TIMEOUT_MS } = require('../core/playwright-stability');



// A browser load has no per-attempt request meter: `totalMs` is the whole navigation
// (it waits for the network to go idle), TTFB is Chromium's own responseStart. The
// browser engine does not back off on a 429, so a 429 is recorded, never waited on.
function recordBrowserTiming({ url, response, status, body, startedAt, pageTimings, pageMeter }) {
  let ttfbMs = null;
  try {
    const t = response && response.request().timing();
    if (t && t.responseStart >= 0) ttfbMs = Math.round(t.responseStart);
  } catch { /* error-ok — timing is advisory; a missing figure is reported as null */ }
  const limited = status === 429;
  const retryAfter = limited && response && response.headers()['retry-after'];
  const totalMs = Date.now() - startedAt;
  pageMeter.networkMs += totalMs;
  pageMeter.requests += 1;
  if (limited) { pageMeter.rateLimitResponses += 1; pageMeter.http429 += 1; if (retryAfter) pageMeter.retryAfter.push(String(retryAfter)); pageMeter.limited.push({ url, status, retryAfter: retryAfter ? String(retryAfter) : null }); }
  pageTimings.push({
    url, status, ttfbMs, totalMs, bytes: Buffer.byteLength(body || ''), requests: 1,
    rateLimited: limited ? { responses: 1, http429: 1, retryAfter: retryAfter ? [String(retryAfter)] : [] } : null,
    politenessDelayMs: 0, retryAfterWaitMs: 0, subrequestMs: 0,
  });
}

async function crawlWithBrowser(playwright, ctx) {
  const {
    baseUrl, maxPages, timeout, pageTimeout, checkExternal,
    visited, pages, errors, brokenLinks, brokenImages, queue,
    redirects, timedOutPages, auth, crawlDeadlineTs,
    aliasOf = new Map(), // #806: canonical alias URL -> the canonical it was folded into
    rateLimited = [], guard,
    pageTimings = [], pageMeter = createMeter(), meter = createMeter(),
    // What may be requested at all (live-crawler-politeness.js): robots.txt Disallow, sensitive auth URLs.
    robots = null,
    policy = createPolicy({ baseUrl, robots }),
    subrequestsNotRun = { count: 0 },
  } = ctx;
  // URLs the policy declined to request: kept in `visited` (never retried) but not charged to the page budget.
  let skippedPages = 0;
  const checkExternalLink = createExternalLinkChecker(timeout, undefined, guard, meter);
  const evalTimeoutMs = typeof pageTimeout === 'number' && Number.isFinite(pageTimeout) && pageTimeout > 0
    ? Math.min(pageTimeout, DEFAULT_PAGE_CALL_TIMEOUT_MS)
    : DEFAULT_PAGE_CALL_TIMEOUT_MS;

  let budgetExhausted = false;

  const browser = await launchBrowser(playwright.chromium, { headless: true });
  try {
    const contextOptions = {
      userAgent: 'GateTest/1.0 (Quality Assurance Browser Crawler)',
    };
    if (auth && auth.enabled && auth.storageState) {
      contextOptions.storageState = auth.storageState;
    }
    const context = await browser.newContext(contextOptions);

    if (auth && auth.enabled) {
      if (auth.cookie) {
        await context.addCookies(parseCookiesForBrowser(auth.cookie, baseUrl));
      }
      if (Object.keys(auth.headers).length > 0) {
        // Route interception instead of setExtraHTTPHeaders: auth headers must
        // ONLY reach the crawl target's origin, never third-party requests the
        // page happens to make (analytics, CDNs, external links).
        await context.route('**/*', (route) => {
          const request = route.request();
          if (sameOrigin(request.url(), auth.origin)) {
            route.continue({ headers: { ...request.headers(), ...auth.headers } });
          } else {
            route.continue();
          }
        });
      }
    }

    // Hosted scan: every request Chromium makes, redirect hops included, is checked (guard is set
    // by the runner's hosted flag alone). Registered after the auth route so it runs first.
    if (guard) await guardBrowserContext(context);

    const consoleErrors = [];
    const jsErrors = [];

    const page = await context.newPage();
    await installThirdPartyStubs(page, { targetUrl: baseUrl });

    page.on('console', msg => {
      if (msg.type() === 'error') {
        consoleErrors.push({ text: msg.text(), url: page.url() });
      }
    });
    page.on('pageerror', err => {
      jsErrors.push({ message: err.message, url: page.url() });
    });

    while (queue.length > 0 && visited.size - skippedPages < maxPages) {
      // Crawl-wide wall-clock budget (#640) — same deadline, reasoning, and
      // always-attempt-the-first-page exception as the HTTP engine.
      if (crawlDeadlineTs && visited.size - skippedPages > 0 && Date.now() + pageTimeout > crawlDeadlineTs) {
        budgetExhausted = true;
        break;
      }

      const rawUrl = queue.shift();
      const url = rawUrl && normaliseCrawlUrl(rawUrl);
      if (!url || visited.has(url)) continue;
      visited.add(url);
      // Not requested: robots.txt Disallow or a sensitive auth URL (recorded by the policy, reported as not fetched).
      if (policy.check(url)) { skippedPages += 1; continue; }

      await paceHost(url, pageMeter);
      const pageStartedAt = Date.now();
      const consoleStart = consoleErrors.length;
      const jsStart = jsErrors.length;
      try {
        // Same per-page budget as the HTTP engine (live-crawler.js's
        // pageTimeout, one definition) — a page that never settles must not
        // consume the module's whole wall-clock ceiling on its own.
        const response = await stableGoto(page, url, {
          timeout: pageTimeout,
          budgetMs: pageTimeout,
          retries: Number.isFinite(ctx.gotoRetries) ? ctx.gotoRetries : 2,
          backoffMs: Number.isFinite(ctx.gotoBackoffMs) ? ctx.gotoBackoffMs : 250,
          waitUntil: 'networkidle',
          onRetry: () => {
            consoleErrors.length = consoleStart;
            jsErrors.length = jsStart;
          },
        });
        const status = response?.status() || 0;
        const body = await withPageTimeout(() => page.content(), evalTimeoutMs, 'live-crawler:page.content');
        recordBrowserTiming({ url, response, status, body, startedAt: pageStartedAt, pageTimings, pageMeter });

        // #806: same canonical-alias fold as the HTTP engine — one definition
        // (aliasTarget), fed the rendered DOM's canonical link.
        if (status < 400) {
          const canonicalHref = await withPageTimeout(
            () => page.evaluate(() => document.querySelector('link[rel~="canonical"]')?.getAttribute('href') || null),
            evalTimeoutMs,
            'live-crawler:canonical',
          );
          const canonical = aliasTarget({ url, canonicalHref, aliasOf });
          if (canonical) {
            aliasOf.set(url, canonical);
            if (!visited.has(canonical) && !queue.includes(canonical)) queue.unshift(canonical);
            continue;
          }
        }

        const finalUrl = page.url();
        if (redirects && finalUrl && finalUrl !== url) {
          redirects.push({ from: url, to: finalUrl, status });
        }

        // A 429 is the site's answer to our request rate, not to the page:
        // record it as not checked and skip the page checks below, which
        // would otherwise judge the limiter's reply as an empty page.
        if (status === 429) {
          pages.push({ url, status, body });
          rateLimited.push({ url, status, kind: 'page' });
          continue;
        }
        if (status >= 400) {
          errors.push({ url, status, type: 'http-error', message: `HTTP ${status}` });
        }

        const textContent = await withPageTimeout(
          () => page.evaluate(() => document.body?.innerText?.trim() || ''),
          evalTimeoutMs,
          'live-crawler:text-content',
        );
        if (textContent.length < 50 && !url.includes('api')) {
          errors.push({ url, type: 'empty-page',
            message: `Page appears blank after JS execution (${textContent.length} chars of visible text)` });
        }

        const title = await page.title();
        if (!title || title.trim().length === 0) {
          errors.push({ url, type: 'missing-title', message: 'Page has no <title> or title is empty' });
        }

        // Same rule as the HTTP engine (errorContentTypes): the title, the
        // rendered h1/h2 text, or a short page.
        const headings = await withPageTimeout(
          () => page.evaluate(() => Array.from(document.querySelectorAll('h1, h2'))
            .map((h) => (h.innerText || '').trim()).filter(Boolean)),
          evalTimeoutMs,
          'live-crawler:headings',
        );
        for (const type of errorContentTypes({ title, headings, visibleText: textContent })) {
          errors.push({ url, type, message: `Error pattern "${type}" visible on rendered page` });
        }

        const broken = await withPageTimeout(
          () => page.evaluate(() => {
            return Array.from(document.querySelectorAll('img'))
              .filter(img => img.src && (!img.complete || img.naturalWidth === 0))
              .map(img => img.src);
          }),
          evalTimeoutMs,
          'live-crawler:broken-images',
        );
        for (const imgSrc of broken) {
          brokenImages.push({ page: url, image: imgSrc, status: 'failed-to-render' });
        }

        // A link the page marks as non-GET (data-method, data-turbo-method, hx-post...) is never requested.
        policy.markPostOnly(await withPageTimeout(
          () => page.evaluate(() => Array.from(document.querySelectorAll(
            'a[href][data-method], a[href][data-turbo-method], a[href][hx-post], a[href][hx-put], a[href][hx-patch], a[href][hx-delete]'))
            .filter((a) => /^(post|put|patch|delete)$/i.test(a.getAttribute('data-method') || a.getAttribute('data-turbo-method') || 'post'))
            .map((a) => a.href)),
          evalTimeoutMs,
          'live-crawler:post-only-links',
        ));

        const renderedLinks = await withPageTimeout(
          () => page.evaluate((base) => {
            return Array.from(document.querySelectorAll('a[href]'))
              .map(a => a.href)
              .filter(href => href.startsWith(base) && !href.includes('#'));
          }, baseUrl),
          evalTimeoutMs,
          'live-crawler:rendered-links',
        );
        for (const link of renderedLinks) {
          const normalised = normaliseCrawlUrl(link);
          if (!visited.has(normalised) && !queue.includes(normalised)) queue.push(normalised);
        }

        if (checkExternal) {
          const extLinks = await withPageTimeout(
            () => page.evaluate((base) => {
              return Array.from(document.querySelectorAll('a[href]'))
                .map(a => a.href)
                .filter(href => href.startsWith('http') && !href.startsWith(base));
            }, baseUrl),
            evalTimeoutMs,
            'live-crawler:external-links',
          );
          for (const extLink of extLinks.filter((l) => !policy.check(l, { kind: 'external-link' })).slice(0, 20)) {
            if (crawlDeadlineTs && Date.now() > crawlDeadlineTs) { subrequestsNotRun.count += 1; continue; }
            const linkResult = await checkExternalLink(extLink);
            if (linkResult.error) {
              recordBrokenLink(brokenLinks, { page: url, link: extLink, status: 'timeout/error', type: 'external' });
            } else if (linkResult.rateLimited) {
              if (!rateLimited.some((r) => r.url === extLink)) rateLimited.push({ url: extLink, status: linkResult.status, kind: 'external-link', ...(linkResult.reason ? { reason: linkResult.reason } : {}) });
            } else if (linkResult.status >= 400) {
              recordBrokenLink(brokenLinks, { page: url, link: extLink, status: linkResult.status, type: 'external' });
            }
          }
        }

        if (url.startsWith('https://')) {
          const mixedCount = await withPageTimeout(
            () => page.evaluate(() => {
              return Array.from(document.querySelectorAll('[src^="http:"], [href^="http:"]'))
                .filter(el => !el.getAttribute('href')?.startsWith('http://localhost'))
                .length;
            }),
            evalTimeoutMs,
            'live-crawler:mixed-content',
          );
          if (mixedCount > 0) {
            errors.push({ url, type: 'mixed-content',
              message: `${mixedCount} HTTP resource(s) on HTTPS page (mixed content)` });
          }
        }

        pages.push({ url, status, body });

      } catch (err) {
        const isTimeout = err && (err.code === 'PAGE_CALL_TIMEOUT' || err.name === 'TimeoutError' || /timeout.*exceeded/i.test(err.message || ''));
        if (isTimeout && timedOutPages) {
          const elapsedMs = Date.now() - pageStartedAt;
          timedOutPages.push({ url, elapsedMs, message: `Page load timed out after ${elapsedMs}ms (budget ${evalTimeoutMs}ms)` });
        } else {
          errors.push({ url, type: 'fetch-error', message: 'Failed to load the page', diagnostic: diagnosticText(err) });
        }
      }
    }

    if (consoleErrors.length > 0) {
      errors.push({
        url: baseUrl,
        type: 'console-errors',
        message: `${consoleErrors.length} console error(s) detected across site`,
        details: consoleErrors.slice(0, 20),
      });
    }

    if (jsErrors.length > 0) {
      errors.push({
        url: baseUrl,
        type: 'js-exceptions',
        message: `${jsErrors.length} uncaught JavaScript exception(s)`,
        details: jsErrors.slice(0, 20),
      });
    }

  } finally {
    await browser.close();
  }

  return { budgetExhausted };
}

module.exports = { crawlWithBrowser };
