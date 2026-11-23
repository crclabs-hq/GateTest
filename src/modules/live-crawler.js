/**
 * Live Site Crawler Module — tests a RUNNING website by visiting every page.
 *
 * Solves the real problem: "Claude says it's fixed but it's not."
 *
 * Crawls a live URL, checks every page for HTTP errors, JS console errors,
 * broken images, dead links, missing titles, blank pages, redirect chains,
 * mixed content, missing meta tags. Produces a structured report that can
 * be fed directly back to Claude for automated fix loops.
 *
 * Engines split into sibling files for length-budget compliance:
 *   - live-crawler-browser-engine.js — Playwright (JS-rendered, real DOM)
 *   - live-crawler-http-engine.js    — fetch-based (no JS execution)
 *   - live-crawler-http-helpers.js   — shared HTTP utilities + suggestions
 *   - live-crawler-report.js         — Claude-feedback markdown + JSON
 */

const BaseModule = require('./base-module');
const { failureDetails, splitDiagnostics } = require('../core/diagnostic');
const { URL } = require('url');
const { checkUrl, setHostPacing, setPolitenessBudget, politenessBudgetState, getSuggestion, extractDeclaredIconHref, normaliseCrawlUrl } = require('./live-crawler-http-helpers');
const { crawlWithBrowser } = require('./live-crawler-browser-engine');
const { crawlWithHttp } = require('./live-crawler-http-engine');
const { generateFeedbackReport } = require('./live-crawler-report');
const { resolveAuth, authHeadersFor, isLoginUrl } = require('./live-crawler-auth');
const { createMeter, summariseTiming } = require('./live-crawler-timing');
const { loadRobots } = require('./live-crawler-indexability');
const { createPolicy } = require('./live-crawler-politeness');

const POLITENESS_BUDGET_SHARE = 0.5;
const { retainPagesForChecks } = require('../core/live-scan-config');
const { NODE_EGRESS_GUARD } = require('../core/ssrf-guard');

// One definition of the per-page fetch budget, imported by both engines
// (live-crawler-http-engine.js, live-crawler-browser-engine.js) and this
// module's own default when .gatetest config / --crawl-page-timeout don't
// override it.
const DEFAULT_PAGE_TIMEOUT_MS = 15000;

// Headroom above the raw crawlMax × pageTimeout arithmetic (#640): time for
// the aux checks (sitemap/robots/favicon), the feedback report, and the
// runner's own overhead. One definition, used both by estimateTimeoutMs()
// (the runner-consulted outer ceiling) and by run()'s own internal pacing
// below, so the two figures can never independently drift (doctrine #4).
const CRAWL_BUDGET_MARGIN_MS = 30000;

class LiveCrawlerModule extends BaseModule {
  constructor() {
    super('liveCrawler', 'Live Site Crawl & Verification');
  }

  /** One definition of "which URL is this crawl targeting" — shared by run() and estimateTimeoutMs() below. */
  _resolveBaseUrl(config, crawlConfig) {
    return crawlConfig.url ||
      config.get('liveCrawler.url') ||
      config.get('targetUrl') ||
      config.get('webUrl') ||
      config.get('wpUrl');
  }

  /** One definition of "how long should this crawl's own configured workload take" (#640). */
  _estimatedCrawlBudgetMs(maxPages, pageTimeout) {
    return maxPages * pageTimeout + CRAWL_BUDGET_MARGIN_MS;
  }

  /**
   * Runner hook consulted by GateTestRunner._moduleTimeoutMs (see that
   * method's precedence comment in src/core/runner.js). A crawl's own
   * workload — crawlMax pages × the per-page timeout — routinely exceeds
   * the generic module ceiling meant for a lint pass, and used to be killed
   * outright with zero pages recorded (#640: a 60-page crawl of a slow host
   * died at the 120s default with nothing collected). Returning null (no
   * URL configured, or no getModuleConfig to ask) defers to the runner's
   * normal env-var/heavy/default cascade.
   */
  estimateTimeoutMs(config) {
    if (!config || typeof config.getModuleConfig !== 'function') return null;
    const crawlConfig = config.getModuleConfig('liveCrawler') || {};
    const baseUrl = this._resolveBaseUrl(config, crawlConfig);
    if (!baseUrl) return null;
    const maxPages = crawlConfig.maxPages || 100;
    const pageTimeout = crawlConfig.pageTimeout || DEFAULT_PAGE_TIMEOUT_MS;
    return this._estimatedCrawlBudgetMs(maxPages, pageTimeout);
  }

  async run(result, config) {
    // Issue #768 item 3: a JSON API host has no DOM to crawl for broken
    // links/images/anchors — running this module against one produces
    // noise (0 links found, reported as a false "clean" crawl) rather than
    // an honest "does not apply". See BaseModule#_isJsonApiHost.
    if (this._isJsonApiHost(config)) {
      this._notChecked(result, 'JSON API host — HTML checks do not apply');
      return;
    }

    const crawlConfig = config.getModuleConfig('liveCrawler') || {};
    const baseUrl = this._resolveBaseUrl(config, crawlConfig);

    if (!baseUrl) {
      this._notChecked(result, 'No live URL configured (no URL was given) — set modules.liveCrawler.url in .gatetest/config.json');
      return;
    }

    const maxPages = crawlConfig.maxPages || 100;
    const timeout = crawlConfig.timeout || 10000;
    // Per-page fetch budget — separate from `timeout` (the socket timeout
    // used for individual asset/link HEAD checks). A handful of pages that
    // each take a few seconds can add up past the module's wall-clock
    // ceiling before the run ever reaches generateFeedbackReport, producing
    // "zero pages recorded" with no report at all. Bounding each page's own
    // fetch keeps a stalled page from silently eating the whole budget, and
    // labels it as a timeout finding instead of a generic fetch error.
    const pageTimeout = crawlConfig.pageTimeout || DEFAULT_PAGE_TIMEOUT_MS;
    const checkExternal = crawlConfig.checkExternal !== false;
    const slowThresholdMs = crawlConfig.slowThresholdMs || 2500;

    const auth = resolveAuth(crawlConfig, baseUrl);
    if (auth.storageStateMissing) {
      result.addCheck('crawl:auth-config', false, {
        severity: 'error',
        message: `storageState file not found: ${auth.storageState}`,
        suggestion: 'Export a Playwright storage state (e.g. `npx playwright codegen --save-storage=state.json <url>`) and point modules.liveCrawler.storageState / --crawl-storage-state at it.',
      });
    }
    if (auth.enabled) {
      const parts = [];
      if (Object.keys(auth.headers).length > 0) parts.push(`${Object.keys(auth.headers).length} header(s)`);
      if (auth.cookie) parts.push('cookie');
      if (auth.storageState && !auth.storageStateMissing) parts.push('storage state');
      result.addCheck('crawl:auth', true, {
        message: `Authenticated crawl: carrying ${parts.join(' + ')} (same-origin only — never sent to external hosts)`,
      });
    }

    const collectors = {
      visited: new Set(),
      queue: [normaliseCrawlUrl(baseUrl)],
      aliasOf: new Map(),
      pages: [],
      errors: [],
      brokenLinks: [],
      redirects: [],
      brokenImages: [],
      brokenScripts: [],
      brokenStylesheets: [],
      missingMetaDescription: [],
      missingCanonical: [],
      slowPages: [],
      anchorMissingId: [],
      titlesByUrl: new Map(),
      timedOutPages: [],
      offSiteRedirects: [],
      rateLimited: [],
      blocked: [],
      // Indexability and timing (live-crawler-indexability.js, live-crawler-timing.js).
      robots: null,
      indexabilitySkipped: [],
      pageTimings: [],
      pageMeter: createMeter(),
      meter: createMeter(),
      timing: { subrequestWallMs: 0 },
      subrequestsNotRun: { count: 0 },
    };

    let playwright = null;
    let useBrowser = crawlConfig.browser !== false;
    if (useBrowser) {
      try { playwright = require('playwright'); }
      catch { playwright = null; useBrowser = false; }
    }

    result.addCheck('crawl:start', true, {
      message: `Crawling ${baseUrl} (max ${maxPages} pages, mode: ${useBrowser ? 'browser (JS-rendered)' : 'HTTP-only'})...`,
    });

    const runStartedAt = Date.now();
    // The wall-clock budget the runner is ACTUALLY racing this run against
    // — injected by GateTestRunner._runModule as config._moduleTimeoutMs
    // when run through the runner (see estimateTimeoutMs above); falls back
    // to this module's own estimate for direct/test invocations that
    // bypass the runner. Pacing the crawl loop against this exact figure
    // (not just a generic default) is what turns a tight budget into a
    // partial report instead of the runner's own race silently discarding
    // every page already fetched (#640).
    const assignedTimeoutMs = (typeof config._moduleTimeoutMs === 'number' && config._moduleTimeoutMs > 0)
      ? config._moduleTimeoutMs
      : this._estimatedCrawlBudgetMs(maxPages, pageTimeout);
    // Stop attempting new pages with at least one page's worst-case
    // duration still in hand, so the aux checks + report below always have
    // time to run before the runner's own race timer (using this exact
    // budget) could fire. Never negative — the engines always allow their
    // very first page attempt regardless of this deadline (see
    // crawlWithHttp/crawlWithBrowser), so an assigned budget smaller than
    // one page's own timeout still gets exactly one try rather than being
    // inflated into a deadline the outer race timer doesn't actually have;
    // in that genuinely pathological case (module budget < a single page's
    // own timeout) the runner's own race remains the safety net, same as
    // before this fix.
    const crawlDeadlineTs = runStartedAt + Math.max(0, assignedTimeoutMs - pageTimeout);

    // A hosted scan fetches a stranger's site from our box: every request this crawl makes
    // (pages, and the images / scripts / stylesheets / links the page names) is refused
    // when it targets a private, loopback or link-local address. The CLI crawls the
    // operator's own machine, so it is not guarded. Decided by the runner's hosted flag alone:
    // nothing in a scanned repository's config can switch it off.
    const guard = this._isHosted(config) ? NODE_EGRESS_GUARD : null;
    const engineCtx = {
      baseUrl, maxPages, timeout, pageTimeout, checkExternal, slowThresholdMs, auth,
      crawlDeadlineTs, guard,
      ...collectors,
    };

    // robots.txt, once for the whole crawl: it decides which pages the SEO
    // indexability checks apply to.
    // Politeness waits (429 backoff, Crawl-delay) may use at most half of the crawl's time budget.
    setPolitenessBudget(Math.floor(assignedTimeoutMs * POLITENESS_BUDGET_SHARE));
    const robotsStartedAt = Date.now();
    const robotsInfo = await loadRobots(baseUrl, {
      timeout, headers: authHeadersFor(baseUrl, auth), guard, meter: collectors.meter,
    });
    collectors.timing.subrequestWallMs += Date.now() - robotsStartedAt;
    engineCtx.robots = robotsInfo.robots;
    // What the crawl may request: robots.txt Disallow and sensitive auth URLs are not fetched (and are
    // reported), and a robots.txt Crawl-delay paces every later request to the host (capped, reported).
    const policy = createPolicy({ baseUrl, robots: robotsInfo.robots, allowSensitiveAuth: crawlConfig.allowSensitiveAuth === true });
    engineCtx.policy = policy;
    setHostPacing(baseUrl, policy.crawlDelay ? policy.crawlDelay.appliedMs : 0);

    let crawlOutcome;
    if (useBrowser) {
      crawlOutcome = await crawlWithBrowser(playwright, engineCtx);
    } else {
      crawlOutcome = await crawlWithHttp(engineCtx);
    }
    collectors.budgetExhausted = !!(crawlOutcome && crawlOutcome.budgetExhausted);
    collectors.maxPages = maxPages;
    collectors.crawlElapsedMs = Date.now() - runStartedAt;

    // Every warning-severity check this run raises is ALSO collected here,
    // in parallel with the addCheck() calls that make it count in the
    // recap's "N warnings" — so the report/JSON/--feedback can never show a
    // count with nothing behind it (issue #703: a crawl printed
    // "1 warnings" in the recap while the report said ALL CLEAR and the
    // warning's text appeared nowhere — duplicate-titles, missing-meta,
    // missing-canonical, slow-pages, anchor-missing-target and the
    // no-session auth-wall check all fed the count but never the report).
    // crawl:page-timeouts is deliberately excluded — it already has its own
    // "Page Timeouts" report section and JSON finding type, so adding it
    // here too would double-print the same finding.
    const warnings = [];
    this._emitChecks(result, baseUrl, collectors, warnings);
    const timingSummary = summariseTiming({
      totalCrawlMs: collectors.crawlElapsedMs, pageTimings: collectors.pageTimings,
      pageMeter: collectors.pageMeter, subMeter: collectors.meter,
      subrequestWallMs: collectors.timing.subrequestWallMs,
    });
    const indexability = this._emitIndexabilityChecks(result, collectors, robotsInfo, useBrowser);
    const politeness = this._emitPolitenessChecks(result, policy, useBrowser, collectors.subrequestsNotRun.count);
    this._emitAuthWallCheck(result, collectors, auth, warnings);
    this._retainPagesForChecks(result, collectors.pages, crawlConfig.checkPages);

    // A crawl that was cut short by its own budget has none to spare on
    // aux probes — every extra second spent here eats into the margin
    // reserved above for actually writing the report before the runner's
    // race timer fires.
    if (!collectors.budgetExhausted) {
      if (crawlConfig.checkSitemap !== false) await this._checkAuxUrl(result, baseUrl, '/sitemap.xml', timeout,
        'crawl:sitemap-missing', 'warning', 'No /sitemap.xml found',
        'Generate a sitemap.xml. Most frameworks have a plugin for this.', auth, warnings);
      if (crawlConfig.checkRobotsTxt !== false && robotsInfo.state !== 'fetched') await this._checkAuxUrl(result, baseUrl, '/robots.txt', timeout,
        'crawl:robots-missing', 'info', 'No /robots.txt found',
        'Add a /robots.txt even if it just says "User-agent: *\\nAllow: /" — signals intentionality.', auth, warnings);
      if (crawlConfig.checkFavicon !== false) await this._checkFavicon(result, baseUrl, timeout, auth, collectors.pages);
    }

    generateFeedbackReport(config, {
      baseUrl,
      pagesScanned: collectors.pages.length,
      errors: collectors.errors,
      brokenLinks: collectors.brokenLinks,
      brokenImages: collectors.brokenImages,
      // Included so the report — and the exit code derived from it
      // (crawlExitCode, issue #677 item 2) — cover every error-severity
      // finding this module can raise, not just links/images.
      brokenScripts: collectors.brokenScripts,
      brokenStylesheets: collectors.brokenStylesheets,
      redirects: collectors.redirects,
      timedOutPages: collectors.timedOutPages,
      rateLimited: collectors.rateLimited,
      blocked: collectors.blocked,
      budgetExhausted: collectors.budgetExhausted,
      maxPages: collectors.maxPages,
      crawlElapsedMs: collectors.crawlElapsedMs,
      pageTimings: collectors.pageTimings,
      timing: timingSummary,
      indexability,
      politeness,
      warnings,
    });
  }

  /**
   * Say what the SEO indexability checks did and did not judge (doctrine #1, #6).
   * Returns the `indexability` block for the report. Timing is deliberately NOT a check:
   * milliseconds differ run to run and checks must be byte-identical for an unchanged site
   * (live-crawler-determinism.test.js); it goes to the report and the JSON only.
   */
  _emitIndexabilityChecks(result, c, robotsInfo, useBrowser) {
    const skipped = c.indexabilitySkipped;
    const indexability = {
      // The canonical, duplicate-title and meta-description checks (and so this gating)
      // belong to the HTTP engine; the browser engine raises none of them.
      engine: useBrowser ? 'browser' : 'http',
      ...(useBrowser ? { note: 'browser engine: the indexability-gated SEO checks (canonical, duplicate titles, meta description) are not run; the noindex skip applies to the HTTP engine only' } : {}),
      robotsTxt: robotsInfo.state,
      ...(robotsInfo.reason ? { robotsTxtReason: robotsInfo.reason } : {}),
      skippedPages: skipped.length,
      skipped: skipped.slice(0, 100),
      checksSkipped: ['crawl:missing-canonical', 'crawl:duplicate-titles', 'crawl:missing-meta-description'],
    };
    if (skipped.length > 0) {
      result.addCheck('crawl:seo-indexability', true, {
        severity: 'info',
        message: `SEO indexability checks: ${skipped.length} page(s) skipped (noindex or robots-disallowed) — canonical, duplicate-title and meta-description checks only apply to pages search engines index`,
        details: indexability.skipped.slice(0, 30),
      });
    }
    if (robotsInfo.state === 'not-checked') {
      result.addCheck('crawl:robots-txt:not-checked', true, {
        severity: 'info',
        ...failureDetails(`robots.txt was not checked (${robotsInfo.reason}) — pages it might disallow were judged on noindex alone`, robotsInfo.diagnostic),
      });
    }
    return indexability;
  }

  /**
   * Say what the crawl did NOT request (doctrine #1, #6): robots.txt Disallow, sensitive auth URLs, and any
   * Crawl-delay it paced itself by. Counts and URLs only, so the checks stay byte-identical run to run.
   */
  _emitPolitenessChecks(result, policy, useBrowser, subrequestsNotRun) {
    const p = policy.summary();
    const n = (count, one, many) => `${count} ${count === 1 ? one : many}`;
    if (p.robotsSkippedPages > 0) {
      result.addCheck('crawl:robots-not-fetched', true, {
        severity: 'info',
        message: `${n(p.robotsSkippedPages, 'page', 'pages')} not fetched (robots.txt Disallow) — NOT CHECKED, not clean`,
        details: p.robotsSkipped.filter((s) => s.kind === 'page').slice(0, 30),
      });
    }
    if (p.robotsSkippedAssets > 0) {
      result.addCheck('crawl:assets-not-checked', true, {
        severity: 'info',
        message: `${n(p.robotsSkippedAssets, 'asset', 'assets')} not checked: robots.txt Disallow — the broken image / script / stylesheet checks did not look at them`,
        details: p.robotsSkipped.filter((s) => s.kind !== 'page' && s.kind !== 'external-link').slice(0, 30),
      });
    }
    if (p.sensitiveAuthSkipped > 0) {
      result.addCheck('crawl:sensitive-auth-not-fetched', true, {
        severity: 'info',
        message: `${n(p.sensitiveAuthSkipped, 'sensitive auth URL', 'sensitive auth URLs')} not fetched (${p.sensitiveAuthSkippedPages} page(s), ${p.sensitiveAuthSkippedAssets} asset(s), ${p.sensitiveAuthSkippedLinks} link(s); password reset, magic link, 2FA/OTP, verify-email, unsubscribe, logout, delete-account, POST-only links) — NOT CHECKED`,
        details: p.sensitiveAuthSkippedUrls.slice(0, 30),
      });
    }
    if (p.sensitiveAuthFetchedByOptIn > 0) {
      result.addCheck('crawl:sensitive-auth-opt-in', true, {
        severity: 'info',
        message: `${n(p.sensitiveAuthFetchedByOptIn, 'sensitive auth URL was', 'sensitive auth URLs were')} requested because allowSensitiveAuth (--crawl-allow-sensitive-auth) is on`,
      });
    }
    if (p.crawlDelay) {
      result.addCheck('crawl:crawl-delay', true, {
        severity: 'info',
        message: `robots.txt asks for a Crawl-delay of ${p.crawlDelay.requestedSeconds}s; applied ${p.crawlDelay.appliedMs / 1000}s between requests${p.crawlDelay.capped ? ' (capped)' : ''}`,
      });
    }
    const budget = politenessBudgetState();
    p.politenessBudget = budget;
    if (budget.hit) {
      result.addCheck('crawl:politeness-budget-hit', true, {
        severity: 'info',
        message: `politeness waits (429 backoff, Crawl-delay) reached their cap of ${Math.round(budget.capMs / 1000)}s (half the crawl budget); later waits were skipped, so later requests went out faster than the site asked`,
      });
    }
    p.subrequestsNotRun = subrequestsNotRun;
    if (subrequestsNotRun > 0) {
      result.addCheck('crawl:subrequests-budget', true, {
        severity: 'info',
        message: `${n(subrequestsNotRun, 'asset / link check was', 'asset / link checks were')} not run: the crawl time budget ran out — NOT CHECKED`,
      });
    }
    // The browser engine's page loads and external links go through the policy; what Chromium itself
    // loads for a page (scripts, images, XHR) does not, and is not checked against robots.txt.
    p.browserSubresources = useBrowser
      ? 'not checked: Chromium loads a page\'s scripts, images and XHR itself, outside the robots.txt and sensitive-auth policy'
      : null;
    if (useBrowser) {
      result.addCheck('crawl:browser-subresources-not-checked', true, { severity: 'info', message: p.browserSubresources });
    }
    return p;
  }

  /**
   * Per-page checks (#815): when `modules.liveCrawler.checkPages` is set
   * (the CLI does so under `--crawl` with a page-level module, default 25,
   * `--crawl-check-pages`), the crawl hands the pages it fetched to the
   * page-level modules that run after it, on this result — the one page
   * store, read through `BaseModule#_crawledPages`. Not serialised: the
   * report carries the counts (`crawl:page-checks`), never the bodies.
   * Unset (bare `--crawl`, the hosted scan) keeps today's single entry page.
   */
  _retainPagesForChecks(result, pages, checkPages) {
    if (!(checkPages > 0)) return;
    const kept = retainPagesForChecks(pages, checkPages);
    result.crawledPages = kept.pages;
    const skipped = [];
    if (kept.capped > 0) skipped.push(`${kept.capped} over the --crawl-check-pages ${checkPages} cap`);
    if (kept.oversize > 0) skipped.push(`${kept.oversize} over the per-page size cap`);
    const notChecked = kept.capped + kept.oversize;
    result.addCheck('crawl:page-checks', true, {
      severity: 'info',
      message: notChecked === 0
        ? `${kept.checked} of ${kept.crawled} crawled HTML page(s) handed to the page-level modules`
        : `${kept.checked} of ${kept.crawled} crawled HTML page(s) handed to the page-level modules — ${notChecked} page(s) not checked (${skipped.join('; ')})`,
      details: { crawled: kept.crawled, checked: kept.checked, notChecked, cap: checkPages, capped: kept.capped, oversize: kept.oversize },
    });
  }

  /**
   * One representative "page URL" for a warning, read from the SAME item
   * shapes the collectors above already push (`{url}`, `{page}`, `{from}`,
   * or duplicate-titles' `{urls: [...]}`) — never a second, hand-typed
   * notion of where a finding happened (doctrine #4).
   */
  _itemUrl(item) {
    if (!item) return null;
    if (typeof item === 'string') return item;
    if (item.url) return item.url;
    if (item.page) return item.page;
    if (item.from) return item.from;
    if (Array.isArray(item.urls)) return item.urls.join(', ');
    return null;
  }

  /** Record one report-visible warning entry alongside the addCheck() call that already made it count (issue #703). */
  _pushWarning(warnings, key, message, list) {
    if (!warnings) return;
    const urls = (list || []).map((item) => this._itemUrl(item)).filter(Boolean);
    warnings.push({ module: this.name, key, url: urls.length ? urls.join(', ') : null, message });
  }

  _emitChecks(result, baseUrl, c, warnings) {
    result.addCheck('crawl:pages-scanned', true, {
      message: `Crawled ${c.pages.length} page(s) from ${baseUrl}`,
    });

    const timedOutPages = c.timedOutPages || [];
    if (timedOutPages.length > 0) {
      const attempted = c.pages.length + timedOutPages.length;
      result.addCheck('crawl:page-timeouts', false, {
        severity: 'warning',
        message: `${timedOutPages.length} of ${attempted} page(s) timed out — a stalled page no longer blocks the rest of the crawl, but it was NOT checked`,
        details: timedOutPages.slice(0, 30),
        suggestion: 'Investigate why the page never responded (slow backend, infinite loop, hung upstream call). Raise --crawl-page-timeout if the page is just slow, not broken.',
      });
    }

    const rateLimited = c.rateLimited || [];
    if (rateLimited.length > 0) {
      // Not a defect on the site: it asked us to slow down and kept asking
      // after we backed off. Said, never silently passed (doctrine §6).
      result.addCheck('crawl:rate-limited', true, {
        severity: 'info',
        message: `${rateLimited.length} URL(s) NOT checked — the site rate-limited the crawl (HTTP 429) even after backing off, or answered a scanner with a bot challenge; they are not reported as broken`,
        details: rateLimited.slice(0, 30),
        suggestion: 'Re-run with a smaller --max-pages, or allow-list the scanner\'s user agent in the site\'s rate limiter.',
      });
    }

    const blocked = c.blocked || [];
    if (blocked.length > 0) {
      // A hosted scan does not request a private, loopback or link-local address, even when the
      // page names one. Said, never silently passed or called broken (doctrine §6).
      result.addCheck('crawl:blocked-urls', true, {
        severity: 'info',
        message: `${blocked.length} URL(s) NOT checked — they point at a private, loopback or link-local address, which a hosted scan never requests; they are not reported as broken`,
        details: blocked.slice(0, 30),
      });
    }

    const offSiteRedirects = c.offSiteRedirects || [];
    if (offSiteRedirects.length > 0) {
      // #634: a link redirecting off-site is disclosed, never graded as a
      // broken link — the crawl does not own the terminal host's status.
      result.addCheck('crawl:off-site-redirect', true, {
        severity: 'info',
        message: `${offSiteRedirects.length} link(s) redirected off-site — not followed past the target's own origin, so the terminal host's status is not graded against this site`,
        details: offSiteRedirects.slice(0, 30),
      });
    }

    // Doctrine #1 (three-state): a crawl cut short by its own wall-clock
    // budget must say so explicitly, carrying what it DID fetch, rather
    // than the runner's outer race discarding everything and reporting
    // "no data was collected for this run" (#640).
    if (c.budgetExhausted) {
      const elapsedS = ((c.crawlElapsedMs || 0) / 1000).toFixed(1);
      result.addCheck('crawl:not-checked:budget', true, {
        severity: 'info',
        message: `${c.pages.length} of ${c.maxPages} pages fetched in ${elapsedS}s — crawl budget exhausted before the page limit was reached`,
        suggestion: 'Raise the module timeout (.gatetest config modules.liveCrawler under moduleTimeouts, or GATETEST_MODULE_TIMEOUT_MS) or lower --crawl-max / --crawl-page-timeout for this host.',
      });
    }

    if (c.errors.length > 0) {
      const grouped = {};
      for (const err of c.errors) {
        if (!grouped[err.type]) grouped[err.type] = [];
        grouped[err.type].push(err);
      }
      for (const [type, errs] of Object.entries(grouped)) {
        result.addCheck(`crawl:error:${type}`, false, {
          message: `${errs.length} "${type}" error(s) found`,
          ...splitDiagnostics(errs.map(e => ({ url: e.url, message: e.message, ...(e.diagnostic ? { error: e.diagnostic } : {}) }))),
          suggestion: getSuggestion(type),
        });
      }
    }

    this._emitListCheck(result, c.brokenLinks, 'crawl:broken-links', 'error',
      'broken link(s) found', 'Fix or remove broken links');
    this._emitListCheck(result, c.brokenImages, 'crawl:broken-images', 'error',
      'broken image(s) found', 'Fix image paths or replace missing images');
    this._emitListCheck(result, c.brokenScripts, 'crawl:broken-scripts', 'error',
      'broken script(s) found — features depending on these scripts will silently fail for real users',
      'Audit <script src> URLs. 404s typically mean a CDN deprecated the asset or a deploy didn\'t ship the bundle.');
    this._emitListCheck(result, c.brokenStylesheets, 'crawl:broken-stylesheets', 'error',
      'broken stylesheet(s) found — users see unstyled HTML',
      'Audit <link rel="stylesheet"> URLs and CDN endpoints for 404s.');
    this._emitListCheck(result, c.missingMetaDescription, 'crawl:missing-meta-description', 'warning',
      'page(s) missing meta description — Google generates poor snippet text for these pages',
      'Add <meta name="description" content="..."> to each page. Ideal length 150-160 characters.', warnings);
    this._emitListCheck(result, c.missingCanonical, 'crawl:missing-canonical', 'warning',
      'page(s) missing <link rel="canonical"> — risks duplicate-content SEO penalties',
      'Add <link rel="canonical" href="..."> pointing at the page\'s preferred URL.', warnings);
    this._emitListCheck(result, c.slowPages, 'crawl:slow-pages', 'warning',
      'page(s) slower than threshold — real users bounce on slow TTFB',
      'Investigate slow endpoints. Common causes: cold-start backends, unindexed DB queries, blocking 3rd-party scripts.', warnings);
    this._emitListCheck(result, c.anchorMissingId, 'crawl:anchor-missing-target', 'warning',
      'broken anchor link(s) — clicking does nothing for users',
      'Either remove the anchor or add the corresponding id="..." attribute to the target element.', warnings);

    const titleCounts = new Map();
    for (const t of c.titlesByUrl.values()) {
      titleCounts.set(t, (titleCounts.get(t) || 0) + 1);
    }
    const duplicateTitles = [];
    for (const [title, count] of titleCounts.entries()) {
      if (count > 1) {
        const urls = Array.from(c.titlesByUrl.entries())
          .filter(([, t]) => t === title)
          .map(([u]) => u);
        duplicateTitles.push({ title, count, urls });
      }
    }
    if (duplicateTitles.length > 0) {
      const message = `${duplicateTitles.length} title(s) used by multiple pages — confuses users + dilutes SEO`;
      result.addCheck('crawl:duplicate-titles', false, {
        severity: 'warning',
        message,
        details: duplicateTitles.slice(0, 20),
        suggestion: 'Each page should have a unique <title> describing that page specifically.',
      });
      this._pushWarning(warnings, 'crawl:duplicate-titles', message, duplicateTitles);
    }

    if (c.redirects.length > 0) {
      result.addCheck('crawl:redirects', true, {
        message: `${c.redirects.length} redirect(s) detected`,
        details: c.redirects.slice(0, 20),
      });
    }

    const nothingWrong = c.errors.length === 0
      && c.brokenLinks.length === 0
      && c.brokenImages.length === 0
      && timedOutPages.length === 0;

    // "Site is clean" is a claim, and it needs evidence: at least one page must
    // actually have been fetched. Both engines record a fetch-error when a page
    // fails, so an unreachable site cannot reach this branch — but a crawl that
    // simply visited nothing (an exhausted budget, a config that permits no
    // pages) would otherwise have reported "Site is clean — 0 pages", which
    // asserts a verdict off zero observations. Same shape as the aiReview
    // false-clean fixed in d04bd39.
    if (c.budgetExhausted) {
      // An incomplete crawl can never claim "clean" — that would assert a
      // verdict the crawl didn't finish earning. crawl:not-checked:budget
      // above already discloses the shortfall; only add crawl:no-pages on
      // top of it if truly nothing was fetched before the budget ran out.
      if (c.pages.length === 0) {
        const message = 'Crawl finished without fetching any pages — nothing was verified, so this is NOT a clean result';
        result.addCheck('crawl:no-pages', false, {
          severity: 'warning',
          message,
          suggestion: 'Check the start URL is reachable and that the page budget is above zero.',
        });
        this._pushWarning(warnings, 'crawl:no-pages', message);
      }
    } else if (nothingWrong && c.pages.length > 0) {
      result.addCheck('crawl:clean', true, {
        message: `Site is clean — ${c.pages.length} pages, 0 errors, 0 broken links, 0 broken images`,
      });
    } else if (nothingWrong) {
      const message = 'Crawl finished without fetching any pages — nothing was verified, so this is NOT a clean result';
      result.addCheck('crawl:no-pages', false, {
        severity: 'warning',
        message,
        suggestion: 'Check the start URL is reachable and that the page budget is above zero.',
      });
      this._pushWarning(warnings, 'crawl:no-pages', message);
    }
  }

  /**
   * Detect the auth-wall pattern: internal pages redirecting to a login
   * screen. Without a session this means whole authed sections (/dashboard/*)
   * were never actually tested — the exact failure mode that makes agents
   * bypass the crawler instead of using it.
   */
  _emitAuthWallCheck(result, c, auth, warnings) {
    const loginRedirects = c.redirects.filter(r => isLoginUrl(r.to) && !isLoginUrl(r.from));
    if (loginRedirects.length === 0) return;

    if (!auth.enabled) {
      const message = `${loginRedirects.length} page(s) redirected to a login screen — the crawler has no session, so pages behind auth were NOT tested`;
      result.addCheck('crawl:auth-wall', false, {
        severity: 'warning',
        message,
        details: loginRedirects.slice(0, 20),
        suggestion: 'Give the crawler a session: --crawl-header "Authorization: Bearer $TOKEN", --crawl-cookie "session=...", or --crawl-storage-state state.json (config: modules.liveCrawler.headers / cookie / storageState; values support ${ENV_VAR}).',
      });
      this._pushWarning(warnings, 'crawl:auth-wall', message, loginRedirects);
    } else {
      result.addCheck('crawl:auth-rejected', false, {
        severity: 'error',
        message: `Auth was configured but ${loginRedirects.length} page(s) still redirected to a login screen — the session appears invalid or expired`,
        details: loginRedirects.slice(0, 20),
        suggestion: 'Refresh the token/cookie/storage state and re-run. Check the header name and cookie name match what the app expects.',
      });
    }
  }

  _emitListCheck(result, list, key, severity, messageSuffix, suggestion, warnings) {
    if (list.length === 0) return;
    const message = `${list.length} ${messageSuffix}`;
    result.addCheck(key, false, {
      severity,
      message,
      details: list.slice(0, 30),
      suggestion,
    });
    if (severity === 'warning') this._pushWarning(warnings, key, message, list);
  }

  async _checkAuxUrl(result, baseUrl, urlPath, timeout, key, severity, baseMessage, suggestion, auth, warnings) {
    try {
      const auxUrl = new URL(urlPath, baseUrl).href;
      const r = await checkUrl(auxUrl, timeout, authHeadersFor(auxUrl, auth));
      // A refusal (401/403/405/429) is the site declining to answer, not the file being absent: said as not checked,
      // never as "No /sitemap.xml found" (a WAF that 403s every path would otherwise get a finding for each file).
      if ([401, 403, 405, 429].includes(r.status)) {
        result.addCheck(`${key}:not-checked`, true, {
          severity: 'info',
          message: `${urlPath} was not checked: the site refused the request (HTTP ${r.status})`,
        });
      } else if (r.status >= 400) {
        const message = `${baseMessage} (HTTP ${r.status})`;
        result.addCheck(key, false, {
          severity,
          message,
          suggestion,
        });
        if (severity === 'warning' && warnings) {
          warnings.push({ module: this.name, key, url: auxUrl, message });
        }
      }
    } catch (err) {
      // A probe that could not complete is "not checked", not "present":
      // say so on the report (doctrine §6) instead of passing by silence.
      result.addCheck(`${key}:not-checked`, true, {
        severity: 'info',
        ...failureDetails(`${urlPath} was not checked — the request failed.`, err),
      });
    }
  }

  /**
   * Favicon presence (#641): probing only /favicon.ico missed the "modern
   * alternative" the rule's own old suggestion text named — a
   * <link rel="icon"|"shortcut icon"|"apple-touch-icon" href="..."> in
   * <head> (tallrig.com declares /favicon.svg this way and was flagged
   * anyway). Discover the declared icon on the first crawled page, resolve
   * it against the page URL, and only report when NEITHER it nor
   * /favicon.ico actually resolves. Severity stays info, as before.
   */
  async _checkFavicon(result, baseUrl, timeout, auth, pages) {
    const homepageBody = pages[0] && pages[0].body;
    const declaredHref = homepageBody ? extractDeclaredIconHref(homepageBody) : null;

    const candidates = [];
    if (declaredHref) {
      try { candidates.push(new URL(declaredHref, baseUrl).href); }
      catch { /* error-ok — malformed declared href, /favicon.ico is still checked below */ }
    }
    candidates.push(new URL('/favicon.ico', baseUrl).href);

    let anyResolved = false;
    let anyChecked = false;
    for (const candidate of candidates) {
      try {
        const r = await checkUrl(candidate, timeout, authHeadersFor(candidate, auth));
        anyChecked = true;
        if (r.status < 400) { anyResolved = true; break; }
      } catch { /* this candidate could not be reached — try the next one */ }
    }

    if (anyResolved) return;

    if (!anyChecked) {
      result.addCheck('crawl:favicon-missing:not-checked', true, {
        severity: 'info',
        message: `Favicon was not checked — ${declaredHref ? 'the declared icon and ' : ''}/favicon.ico could not be reached`,
      });
      return;
    }

    result.addCheck('crawl:favicon-missing', false, {
      severity: 'info',
      message: declaredHref
        ? `No favicon found — declared icon "${declaredHref}" and /favicon.ico both failed to resolve`
        : 'No /favicon.ico found and no <link rel="icon"> declared',
      suggestion: 'Add a favicon.ico in the site root, or a <link rel="icon" href="..."> in <head> that actually resolves.',
    });
  }
}

module.exports = LiveCrawlerModule;
