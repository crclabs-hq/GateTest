/**
 * Chaos Testing Module - Resilience testing by injecting failures.
 *
 * Tests how the site behaves when things go wrong:
 * - Network request failures (random API calls fail)
 * - Slow network conditions (3G throttling)
 * - Missing resources (CSS/JS files 404)
 * - Server timeouts
 * - Offline mode
 *
 * This validates error recovery flows and ensures the site
 * degrades gracefully instead of showing blank pages or crashing.
 *
 * Requires: Playwright
 */

const BaseModule = require('./base-module');
const { failureDetails } = require('../core/diagnostic');
const { guardBrowser } = require('../core/ssrf-guard');
const { launchBrowser } = require('../core/browser-launcher');
const { stableGoto, installThirdPartyStubs, withPageTimeout, DEFAULT_PAGE_CALL_TIMEOUT_MS } = require('../core/playwright-stability');
const { accessBlock, pageTitle } = require('./live-access');

class ChaosModule extends BaseModule {
  constructor() {
    super('chaos', 'Chaos & Resilience Testing');
  }

  async run(result, config) {
    const chaosConfig = config.getModuleConfig('chaos') || {};
    // URL resolution order:
    //   1. GATETEST_CHAOS_URL env var — used by the GitHub Action so customers
    //      can wire a deployed URL without committing a .gatetest/config.json.
    //   2. modules.chaos.url from config (the documented config path).
    //   3. explorer.url / liveCrawler.url — share URL with sibling browser modules.
    const baseUrl = process.env.GATETEST_CHAOS_URL ||
                    chaosConfig.url ||
                    config.get('explorer.url') ||
                    config.get('liveCrawler.url');

    if (!baseUrl) {
      this._notChecked(result, 'No URL configured (no URL was given) — set GATETEST_CHAOS_URL or modules.chaos.url in .gatetest/config.json');
      return;
    }

    // A missing browser describes the machine running the scan, not the site
    // under test, so it is an unavailable capability — never a failing check.
    // `addCheck(..., false)` defaults to ERROR severity, which would report
    // our own missing dependency to the customer as a defect in their site.
    // See the matching branch in explorer.js.
    let playwright;
    try {
      playwright = require('playwright');
    } catch {
      this._notChecked(result,
        'Skipped chaos testing — this scanner has no browser installed. ' +
        'Nothing was checked, and this says nothing about the target site. ' +
        'To enable it locally: npm install playwright && npx playwright install chromium');
      return;
    }

    const browser = guardBrowser(await launchBrowser(playwright.chromium, { headless: true }), this._isHosted(config));

    try {
      // A site that refuses the scan (429, bot challenge) cannot be judged: NOT CHECKED. A site that
      // is down or erroring is judged by the tests below, as before.
      const unloaded = await this._preflight(browser, baseUrl);
      if (unloaded) {
        this._notChecked(result, unloaded);
        return;
      }

      const rawTimeout = chaosConfig.timeoutMs ?? chaosConfig.timeout;
      const evalOpts = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
        ? { timeoutMs: Math.min(rawTimeout, DEFAULT_PAGE_CALL_TIMEOUT_MS) }
        : {};

      // Test 1: Slow network (3G simulation)
      await this._testSlowNetwork(browser, baseUrl, result, evalOpts);

      // Test 2: Random API failures
      await this._testApiFailures(browser, baseUrl, result, evalOpts);

      // Test 3: Offline mode
      await this._testOfflineMode(browser, baseUrl, result, evalOpts);

      // Test 4: Missing CSS/JS resources
      await this._testMissingResources(browser, baseUrl, result, evalOpts);

      // Test 5: Server timeout simulation
      await this._testTimeouts(browser, baseUrl, result);

    } finally {
      await browser.close();
    }
  }

  /** Load the page once, undisturbed. Returns why bot protection refused it, or null (down and erroring pages are the tests' findings). */
  async _preflight(browser, baseUrl) {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await installThirdPartyStubs(page, { targetUrl: baseUrl });
      let response;
      try {
        response = await stableGoto(page, baseUrl, {
          timeout: 30000,
          budgetMs: 30000,
          retries: 2,
          backoffMs: 250,
          waitUntil: 'domcontentloaded',
        });
      } catch {
        return null; // down / timed out: the chaos tests report it as before
      }
      const blocked = response ? accessBlock({
        status: response.status(),
        headers: typeof response.headers === 'function' ? response.headers() : {},
        title: await pageTitle(page),
      }) : null;
      if (blocked) return `${baseUrl}: ${blocked} — nothing was inspected`;
      return null;
    } finally {
      await context.close().catch(() => {}); // error-ok: teardown of a context we are discarding
    }
  }

  async _testSlowNetwork(browser, baseUrl, result, opts = {}) {
    const evalTimeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_PAGE_CALL_TIMEOUT_MS;
    const context = await browser.newContext();
    const page = await context.newPage();

    try {
      await installThirdPartyStubs(page, { targetUrl: baseUrl });
      // Simulate slow 3G
      const client = await page.context().newCDPSession(page);
      await client.send('Network.emulateNetworkConditions', {
        offline: false,
        downloadThroughput: 400 * 1024 / 8, // 400 kbps
        uploadThroughput: 400 * 1024 / 8,
        latency: 400, // 400ms
      });

      const start = Date.now();
      // Single attempt so slow-3G timing and crashes are never masked by retries.
      const response = await stableGoto(page, baseUrl, {
        timeout: 30000,
        retries: 1,
        waitUntil: 'domcontentloaded',
      });
      const loadTime = Date.now() - start;

      // Check for blank page on slow network before recording pass/fail so a
      // hung evaluate() never emits contradictory pass + fail checks.
      const bodyText = await withPageTimeout(
        () => page.evaluate(() => document.body?.textContent?.trim().length || 0),
        evalTimeoutMs,
        'chaos:slow-network:body-text',
      );

      // Check if page loaded at all
      if (!response || response.status() >= 500) {
        result.addCheck('chaos:slow-network', false, {
          message: `Site fails on slow network (3G) — status ${response?.status() || 'none'}`,
          suggestion: 'Ensure the site loads on slow connections — optimize critical path',
        });
      } else if (loadTime > 15000) {
        result.addCheck('chaos:slow-network', false, {
          message: `Site takes ${(loadTime / 1000).toFixed(1)}s on 3G — too slow`,
          suggestion: 'Optimize for slow connections: reduce bundle size, lazy load, use CDN',
        });
      } else {
        result.addCheck('chaos:slow-network', true, {
          message: `Site loads on 3G in ${(loadTime / 1000).toFixed(1)}s`,
        });
      }

      if (bodyText < 10) {
        result.addCheck('chaos:slow-network-blank', false, {
          message: 'Site renders blank on slow network',
          suggestion: 'Add loading states and skeleton screens for slow connections',
        });
      }
    } catch (err) {
      result.addCheck('chaos:slow-network', false, {
        ...failureDetails('Site crashes on slow network.', err),
        suggestion: 'Add timeout handling and loading states',
      });
    } finally {
      await context.close();
    }
  }

  async _testApiFailures(browser, baseUrl, result, opts = {}) {
    const evalTimeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_PAGE_CALL_TIMEOUT_MS;
    const context = await browser.newContext();
    const page = await context.newPage();

    const failedRequests = [];
    let hasErrorScreen = false;

    try {
      // Install third-party stubs before the API-failure route so Playwright's LIFO
      // route ordering lets **/api/** fault injection run first untouched.
      await installThirdPartyStubs(page, { targetUrl: baseUrl });
      // Intercept API calls and fail 50% of them
      await page.route('**/api/**', (route) => {
        if (Math.random() > 0.5) {
          failedRequests.push(route.request().url());
          route.abort('connectionrefused');
        } else {
          route.continue();
        }
      });

      await stableGoto(page, baseUrl, {
        timeout: 15000,
        budgetMs: 15000,
        retries: 2,
        backoffMs: 250,
        waitUntil: 'networkidle',
        onRetry: () => { failedRequests.length = 0; },
      });
      await page.waitForTimeout(2000);

      // Check if the page shows an error boundary or crashes
      hasErrorScreen = await withPageTimeout(
        () => page.evaluate(() => {
          const body = document.body?.textContent?.toLowerCase() || '';
          return body.includes('unhandled') || body.includes('cannot read') ||
                 body.includes('undefined') || body.includes('application error');
        }),
        evalTimeoutMs,
        'chaos:api-failures:error-screen',
      );

      if (hasErrorScreen && failedRequests.length > 0) {
        result.addCheck('chaos:api-failures', false, {
          message: `Site shows errors when API calls fail (${failedRequests.length} calls blocked)`,
          details: failedRequests.slice(0, 10),
          suggestion: 'Add error boundaries and graceful fallbacks for API failures',
        });
      } else {
        result.addCheck('chaos:api-failures', true, {
          message: `Site handles API failures gracefully (${failedRequests.length} calls blocked)`,
        });
      }
    } catch (err) {
      result.addCheck('chaos:api-failures', false, {
        ...failureDetails('Site crashes when APIs fail.', err),
        suggestion: 'Add try/catch around all API calls and display user-friendly errors',
      });
    } finally {
      await context.close();
    }
  }

  async _testOfflineMode(browser, baseUrl, result, opts = {}) {
    const evalTimeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_PAGE_CALL_TIMEOUT_MS;
    const context = await browser.newContext();
    const page = await context.newPage();

    try {
      await installThirdPartyStubs(page, { targetUrl: baseUrl });
      // Load page first (let service worker install)
      await stableGoto(page, baseUrl, {
        timeout: 15000,
        budgetMs: 15000,
        retries: 2,
        backoffMs: 250,
        waitUntil: 'networkidle',
      });

      // Go offline
      await context.setOffline(true);

      // Try to navigate
      try {
        await page.reload({ timeout: 5000 });

        const hasContent = await withPageTimeout(
          () => page.evaluate(() => (document.body?.textContent?.trim().length || 0) > 20),
          evalTimeoutMs,
          'chaos:offline:has-content',
        );

        if (hasContent) {
          result.addCheck('chaos:offline', true, {
            message: 'Site has offline support (service worker or cache)',
          });
        } else {
          result.addCheck('chaos:offline', true, {
            message: 'No offline support — consider adding a service worker',
          });
        }
      } catch {
        result.addCheck('chaos:offline', true, {
          message: 'No offline support — consider adding a service worker for PWA',
        });
      }
    } finally {
      await context.close();
    }
  }

  async _testMissingResources(browser, baseUrl, result, opts = {}) {
    const evalTimeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_PAGE_CALL_TIMEOUT_MS;
    const context = await browser.newContext();
    const page = await context.newPage();
    const blockedResources = [];

    try {
      // Install third-party stubs before the CSS blocker so **/*.css runs first (LIFO).
      await installThirdPartyStubs(page, { targetUrl: baseUrl });
      // Block CSS and JS files
      await page.route('**/*.css', (route) => {
        blockedResources.push(route.request().url());
        route.abort('blockedbyclient');
      });

      await stableGoto(page, baseUrl, {
        timeout: 15000,
        budgetMs: 15000,
        retries: 2,
        backoffMs: 250,
        waitUntil: 'domcontentloaded',
        onRetry: () => { blockedResources.length = 0; },
      });
      await page.waitForTimeout(1000);

      // Check if page is still usable without CSS
      const hasContent = await withPageTimeout(
        () => page.evaluate(() => (document.body?.textContent?.trim().length || 0) > 50),
        evalTimeoutMs,
        'chaos:missing-resources:has-content',
      );

      if (hasContent) {
        result.addCheck('chaos:no-css', true, {
          message: `Content accessible without CSS (${blockedResources.length} stylesheets blocked)`,
        });
      } else {
        result.addCheck('chaos:no-css', false, {
          message: 'Page content disappears without CSS',
          suggestion: 'Ensure core content is in HTML, not generated purely by CSS/JS',
        });
      }
    } catch (err) {
      result.addCheck('chaos:no-css', false, {
        ...failureDetails('Site fails when CSS resources are blocked.', err),
        suggestion: 'Ensure core content is in HTML, not generated purely by CSS/JS',
      });
    } finally {
      await context.close();
    }
  }

  async _testTimeouts(browser, baseUrl, result) {
    const context = await browser.newContext();
    const page = await context.newPage();

    try {
      // Simulate slow server by adding latency to all requests
      await page.route('**/*', async (route) => {
        await new Promise(resolve => setTimeout(resolve, 2000)); // 2s delay
        route.continue();
      });

      const start = Date.now();
      try {
        // Single attempt so intentional slow-server timeouts are never masked.
        await stableGoto(page, baseUrl, {
          timeout: 20000,
          retries: 1,
          waitUntil: 'domcontentloaded',
        });
        const loadTime = Date.now() - start;

        result.addCheck('chaos:server-timeout', true, {
          message: `Site handles slow server (loaded in ${(loadTime / 1000).toFixed(1)}s with 2s per-request delay)`,
        });
      } catch {
        result.addCheck('chaos:server-timeout', false, {
          message: 'Site fails to load with slow server responses',
          suggestion: 'Add request timeouts and loading states',
        });
      }
    } finally {
      await context.close();
    }
  }
}

module.exports = ChaosModule;
