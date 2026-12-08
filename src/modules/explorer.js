/**
 * Autonomous Explorer Module — discovers and exercises interactive elements
 * across pages (buttons, forms, dropdowns, links, toggles, disclosures),
 * verifies navigation and JS errors, and checks visual regressions.
 *
 * Requires: Playwright (npm install playwright)
 */

const BaseModule = require('./base-module');
const { splitDiagnostics, diagnosticText } = require('../core/diagnostic');
const fs = require('fs');
const path = require('path');
const { FIXTURE_EMAIL, siteUrl } = require('../core/site-url');
const { resolveMemoryRoot, artifactsDisabled } = require('../core/report-paths');
const { guardBrowser } = require('../core/ssrf-guard');
const { launchBrowser } = require('../core/browser-launcher');
const { stableGoto, installThirdPartyStubs, withPageTimeout, DEFAULT_PAGE_CALL_TIMEOUT_MS } = require('../core/playwright-stability');
const { accessBlock, pageTitle } = require('./live-access');

const DYNAMIC_OVERLAY_SELECTORS = [
  '[role="dialog"]', '[role="alertdialog"]', '[role="menu"]',
  '[role="listbox"]', '[role="tooltip"]', '.modal', '.dialog',
  '.dropdown-menu', '.popover', '.toast', '.overlay', '.drawer',
  '[data-state="open"]', '[aria-expanded="true"]', 'dialog[open]',
];

function positiveNumber(raw, fallback) {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

class ExplorerModule extends BaseModule {
  constructor() {
    super('explorer', 'Autonomous Interactive Element Explorer');
  }

  async run(result, config) {
    const explorerConfig = config.getModuleConfig('explorer') || {};
    const baseUrl =
      explorerConfig.url ||
      config.get('explorer.url') ||
      config.get('liveCrawler.url') ||
      config.get('targetUrl') ||
      config.get('webUrl') ||
      config.get('wpUrl');

    if (!baseUrl) {
      this._notChecked(result, 'No URL configured (no URL was given) — set modules.explorer.url in .gatetest/config.json');
      return;
    }

    // A missing browser describes the scanner machine, not the target site, so
    // it is an unavailable capability (NOT CHECKED), never a failing check.
    let playwright;
    try {
      playwright = require('playwright');
    } catch {
      this._notChecked(result,
        'Skipped autonomous exploration — this scanner has no browser installed. ' +
        'Nothing was checked, and this says nothing about the target site. ' +
        'To enable it locally: npm install playwright && npx playwright install chromium');
      return;
    }

    const maxPages = explorerConfig.maxPages || 50;
    const timeout = positiveNumber(explorerConfig.timeoutMs ?? explorerConfig.timeout, 30000);
    const evalTimeoutMs = Math.min(
      positiveNumber(explorerConfig.pageCallTimeoutMs ?? explorerConfig.timeoutMs ?? explorerConfig.timeout, DEFAULT_PAGE_CALL_TIMEOUT_MS),
      DEFAULT_PAGE_CALL_TIMEOUT_MS,
    );
    const retries = Number.isFinite(explorerConfig.retries) && explorerConfig.retries >= 1
      ? Math.floor(explorerConfig.retries)
      : 2;
    const backoffMs = typeof explorerConfig.backoffMs === 'number' && Number.isFinite(explorerConfig.backoffMs) && explorerConfig.backoffMs >= 0
      ? explorerConfig.backoffMs
      : 250;
    const waitUntil = explorerConfig.waitUntil || 'domcontentloaded';
    const viewports = explorerConfig.viewports || [
      { width: 1280, height: 800, name: 'desktop' },
      { width: 375, height: 812, name: 'mobile' },
    ];

    const browser = guardBrowser(await launchBrowser(playwright.chromium, { headless: true }), this._isHosted(config));

    try {
      for (const viewport of viewports) {
        const context = await browser.newContext({
          viewport: { width: viewport.width, height: viewport.height },
          userAgent: 'GateTest/1.0 Explorer',
        });

        try {
          const consoleErrors = [];
          const jsErrors = [];

          const page = await context.newPage();
          if (explorerConfig.stubThirdParty !== false) {
            await installThirdPartyStubs(page, { targetUrl: baseUrl });
          }
          page.on('console', msg => {
            if (msg.type() === 'error') {
              consoleErrors.push({ text: msg.text(), url: page.url() });
            }
          });
          page.on('pageerror', err => {
            jsErrors.push({ message: err.message, url: page.url() });
          });

          const visited = new Set();
          const queue = [baseUrl];
          const interactions = [];
          const errors = [];
          let refusedStart = null;

          while (queue.length > 0 && visited.size < maxPages) {
            const url = queue.shift();
            if (!url || visited.has(url)) continue;
            visited.add(url);

            const consoleStart = consoleErrors.length;
            const jsStart = jsErrors.length;
            try {
              const response = await stableGoto(page, url, {
                timeout,
                budgetMs: timeout,
                retries,
                backoffMs,
                waitUntil,
                onRetry: () => {
                  consoleErrors.length = consoleStart;
                  jsErrors.length = jsStart;
                },
              });

              const blocked = response ? accessBlock({
                status: response.status(),
                headers: typeof response.headers === 'function' ? response.headers() : {},
                title: await withPageTimeout(() => pageTitle(page), evalTimeoutMs, 'explorer.page-title')
                  .catch(() => { /* error-ok — title is only a hint for challenge-page detection */ return ''; }),
              }) : null;
              if (blocked) {
                if (url === baseUrl) refusedStart = blocked;
                continue;
              }

              if (!response || response.status() >= 400) {
                errors.push({ url, type: 'http-error', status: response?.status() || 0, viewport: viewport.name });
                continue;
              }

              await page.waitForTimeout(500);

              // 1. DISCOVER ALL INTERACTIVE ELEMENTS
              const elements = await this._discoverElements(page, evalTimeoutMs);
              result.addCheck(`explorer:${viewport.name}:discover:${this._shortUrl(url, baseUrl)}`, true, {
                message: `Found ${elements.length} interactive elements`,
              });

              // 2. TEST EACH ELEMENT
              for (const element of elements) {
                try {
                  const interactionResult = await this._testElement(page, element, url, evalTimeoutMs);
                  interactions.push(interactionResult);
                  if (!interactionResult.passed) {
                    errors.push({
                      url,
                      element: interactionResult.description,
                      type: interactionResult.errorType,
                      error: interactionResult.error,
                      viewport: viewport.name,
                    });
                  }
                } catch (err) {
                  errors.push({
                    url,
                    element: element.description,
                    type: 'interaction-crash',
                    error: diagnosticText(err),
                    viewport: viewport.name,
                  });
                }

                // Navigate back if the interaction changed the page
                const currentUrl = page.url();
                if (currentUrl !== url) {
                  if (currentUrl.startsWith(baseUrl) && !visited.has(currentUrl) && !queue.includes(currentUrl)) {
                    queue.push(currentUrl);
                  }
                  const backConsoleStart = consoleErrors.length;
                  const backJsStart = jsErrors.length;
                  await stableGoto(page, url, {
                    timeout,
                    budgetMs: timeout,
                    retries,
                    backoffMs,
                    waitUntil,
                    onRetry: () => {
                      consoleErrors.length = backConsoleStart;
                      jsErrors.length = backJsStart;
                    },
                  });
                  await page.waitForTimeout(300);
                }
              }

              // 3. EXTRACT INTERNAL LINKS FOR CRAWLING
              const links = await withPageTimeout(
                () => page.evaluate((base) => Array.from(document.querySelectorAll('a[href]'), a => a.href)
                  .filter(href => href.startsWith(base) && !href.includes('#')), baseUrl),
                evalTimeoutMs,
                'explorer.extract-links',
              );
              for (const link of links) {
                if (!visited.has(link) && !queue.includes(link)) queue.push(link);
              }

              // 4. CHECK FOR VISUAL ISSUES
              await this._checkVisualIssues(page, url, viewport, result, baseUrl, evalTimeoutMs);
            } catch (err) {
              errors.push({ url, type: 'page-error', error: diagnosticText(err), viewport: viewport.name });
            }
          }

          // Refused by bot protection (429, or a challenge): nothing was explored, NOT CHECKED.
          if (refusedStart) {
            this._notChecked(result, `${viewport.name}: ${baseUrl} refused the scan — ${refusedStart} — nothing was inspected`);
            continue;
          }

          if (consoleErrors.length > 0) {
            result.addCheck(`explorer:${viewport.name}:console-errors`, false, {
              message: `${consoleErrors.length} console error(s) detected`,
              details: consoleErrors.slice(0, 20),
              suggestion: 'Fix JavaScript errors shown in browser console',
            });
          }

          if (jsErrors.length > 0) {
            result.addCheck(`explorer:${viewport.name}:js-errors`, false, {
              message: `${jsErrors.length} uncaught JavaScript error(s)`,
              details: jsErrors.slice(0, 20),
              suggestion: 'Fix uncaught exceptions — add error boundaries and null checks',
            });
          }

          if (errors.length > 0) {
            const grouped = {};
            for (const err of errors) {
              const key = err.type;
              if (!grouped[key]) grouped[key] = [];
              grouped[key].push(err);
            }
            for (const [type, errs] of Object.entries(grouped)) {
              result.addCheck(`explorer:${viewport.name}:${type}`, false, {
                message: `${errs.length} "${type}" error(s) at ${viewport.name} viewport`,
                ...splitDiagnostics(errs.slice(0, 15)),
              });
            }
          }

          const passedInteractions = interactions.filter(i => i.passed).length;
          result.addCheck(`explorer:${viewport.name}:summary`, errors.length === 0, {
            message: `${viewport.name}: ${visited.size} pages, ${interactions.length} interactions (${passedInteractions} passed), ${errors.length} errors`,
          });
        } finally {
          try { await context.close(); } catch { /* error-ok — teardown of a context we are discarding */ }
        }
      }
    } finally {
      try { await browser.close(); } catch { /* error-ok — teardown of a browser we are discarding */ }
    }

    // Generate coverage map
    this._generateCoverageMap(config, result);
  }

  async _discoverElements(page, evalTimeoutMs = DEFAULT_PAGE_CALL_TIMEOUT_MS) {
    return withPageTimeout(() => page.evaluate(() => {
      const elements = [];
      const seen = new Set();

      // Buttons
      document.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"]').forEach((el, i) => {
        const id = `btn-${i}-${el.textContent?.trim().slice(0, 20)}`;
        if (seen.has(id)) return;
        seen.add(id);
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;
        elements.push({
          type: 'button',
          selector: el.id ? `#${el.id}` : `button:nth-of-type(${i + 1})`,
          description: `Button: "${el.textContent?.trim().slice(0, 40) || el.getAttribute('aria-label') || 'unnamed'}"`,
          visible: rect.width > 0 && rect.height > 0,
        });
      });

      // Links
      document.querySelectorAll('a[href]').forEach((el, i) => {
        const href = el.getAttribute('href');
        if (!href || href === '#' || href.startsWith('javascript:') || href.startsWith('mailto:') || href.startsWith('tel:')) return;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;
        elements.push({
          type: 'link',
          selector: el.id ? `#${el.id}` : `a:nth-of-type(${i + 1})`,
          href,
          description: `Link: "${el.textContent?.trim().slice(0, 40) || href}"`,
          visible: true,
        });
      });

      // Form inputs
      document.querySelectorAll('input:not([type="hidden"]), textarea, select').forEach((el, i) => {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;
        const type = el.tagName === 'SELECT' ? 'select' :
                     el.tagName === 'TEXTAREA' ? 'textarea' :
                     el.getAttribute('type') || 'text';
        elements.push({
          type: 'input',
          inputType: type,
          selector: el.id ? `#${el.id}` : `input:nth-of-type(${i + 1})`,
          name: el.getAttribute('name') || el.getAttribute('aria-label') || '',
          description: `Input (${type}): "${el.getAttribute('name') || el.getAttribute('placeholder') || el.getAttribute('aria-label') || 'unnamed'}"`,
          visible: true,
        });
      });

      // Checkboxes and radios
      document.querySelectorAll('input[type="checkbox"], input[type="radio"]').forEach((el, i) => {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;
        elements.push({
          type: 'toggle',
          inputType: el.getAttribute('type'),
          selector: el.id ? `#${el.id}` : `input[type="${el.type}"]:nth-of-type(${i + 1})`,
          description: `${el.type}: "${el.getAttribute('name') || el.getAttribute('aria-label') || 'unnamed'}"`,
          visible: true,
        });
      });

      // Disclosure/details elements
      document.querySelectorAll('details, [aria-expanded]').forEach((el, i) => {
        elements.push({
          type: 'disclosure',
          selector: el.id ? `#${el.id}` : `details:nth-of-type(${i + 1})`,
          description: `Disclosure: "${el.querySelector('summary')?.textContent?.trim().slice(0, 40) || 'unnamed'}"`,
          visible: true,
        });
      });

      return elements;
    }), evalTimeoutMs, 'explorer.discover-elements');
  }

  async _countVisibleOverlays(page, evalTimeoutMs, label) {
    return withPageTimeout(
      () => page.evaluate((selectors) => selectors.reduce(
        (count, sel) => count + document.querySelectorAll(sel).length,
        0,
      ), DYNAMIC_OVERLAY_SELECTORS),
      evalTimeoutMs,
      label,
    );
  }

  async _testElement(page, element, originalUrl, evalTimeoutMs = DEFAULT_PAGE_CALL_TIMEOUT_MS) {
    const interaction = {
      url: originalUrl,
      type: element.type,
      description: element.description,
      passed: true,
      error: null,
      errorType: null,
    };

    try {
      switch (element.type) {
        case 'button': {
          const el = await page.$(element.selector);
          if (!el) { interaction.passed = true; return interaction; } // Element gone, skip

          // Snapshot state BEFORE click to detect if anything changes
          const beforeUrl = page.url();
          const beforeHtml = await withPageTimeout(
            () => page.evaluate(() => document.body.innerHTML.length),
            evalTimeoutMs,
            'explorer.button.before-html',
          );
          const beforeVisible = await this._countVisibleOverlays(page, evalTimeoutMs, 'explorer.button.before-visible');

          // Check if the button has any event handlers or href at all
          const hasHandler = await withPageTimeout(() => page.evaluate((sel) => {
            const el = document.querySelector(sel);
            if (!el) return true; // Can't check, assume ok
            const tag = el.tagName.toLowerCase();
            const parent = el.closest('a[href]') || el.closest('form');
            const hasOnClick = el.hasAttribute('onclick');
            const hasHref = tag === 'a' && el.hasAttribute('href') && el.getAttribute('href') !== '#';
            const hasFormAction = tag === 'input' && (el.type === 'submit' || el.type === 'button') && parent?.tagName === 'FORM';
            const href = el.getAttribute('href') || el.closest('a')?.getAttribute('href');
            if (href === '#' || href === '#!' || href === 'javascript:void(0)' || href === 'javascript:;') {
              return 'suspicious-href';
            }
            return hasOnClick || hasHref || hasFormAction || 'unknown';
          }, element.selector), evalTimeoutMs, 'explorer.button.has-handler');

          // Track network requests & console errors triggered by the click
          let networkRequestFired = false;
          const onRequest = () => { networkRequestFired = true; };
          const clickErrors = [];
          const onError = (err) => { clickErrors.push(err.message); };
          page.on('request', onRequest);
          page.on('pageerror', onError);
          try {
            await el.click({ timeout: 5000 }).catch(() => {}); // error-ok — Playwright click failures are observed via page error listeners
            await page.waitForTimeout(800);
          } finally {
            page.removeListener?.('request', onRequest);
            page.removeListener?.('pageerror', onError);
          }

          // Snapshot state AFTER click
          const afterUrl = page.url();
          const afterHtml = await withPageTimeout(
            () => page.evaluate(() => document.body.innerHTML.length),
            evalTimeoutMs,
            'explorer.button.after-html',
          );
          const afterVisible = await this._countVisibleOverlays(page, evalTimeoutMs, 'explorer.button.after-visible');

          // Check if clicking caused an error state
          const hasError = await withPageTimeout(() => page.evaluate(() => {
            const body = document.body.textContent || '';
            return /uncaught|error|exception|cannot read/i.test(body) &&
                   body.length < 500;
          }), evalTimeoutMs, 'explorer.button.has-error');

          if (hasError) {
            interaction.passed = false;
            interaction.errorType = 'button-causes-error';
            interaction.error = `Clicking ${element.description} caused an error page`;
          }

          // Check if click triggered JS errors
          if (clickErrors.length > 0) {
            interaction.passed = false;
            interaction.errorType = 'button-js-error';
            interaction.error = `Clicking ${element.description} threw: ${clickErrors[0]}`;
          }

          // DEAD BUTTON DETECTION: Did anything at all happen?
          const urlChanged = beforeUrl !== afterUrl;
          const domChanged = Math.abs(afterHtml - beforeHtml) > 50;
          const visibilityChanged = beforeVisible !== afterVisible;
          const somethingHappened = urlChanged || domChanged || visibilityChanged || networkRequestFired;

          if (!somethingHappened && !hasError && hasHandler === 'suspicious-href') {
            // Button with # href and nothing happened — definitely dead
            interaction.passed = false;
            interaction.errorType = 'dead-button';
            interaction.error = `DEAD BUTTON: ${element.description} — clicked but nothing happened (href="#", no DOM change, no navigation, no network request)`;
          } else if (!somethingHappened && !hasError && hasHandler === 'unknown') {
            // Can't confirm it has a handler AND nothing visibly happened — flag as warning
            interaction.passed = false;
            interaction.errorType = 'suspect-dead-button';
            interaction.error = `SUSPECT DEAD BUTTON: ${element.description} — clicked but no visible change detected (no URL change, no DOM change, no modal/dialog, no network request)`;
          }

          break;
        }

        case 'input': {
          const el = await page.$(element.selector);
          if (!el) return interaction;

          if (element.inputType === 'email') {
            await el.fill(FIXTURE_EMAIL).catch(() => {}); // error-ok — Playwright fill failure is non-fatal in exploration
          } else if (element.inputType === 'number') {
            await el.fill('42').catch(() => {}); // error-ok — Playwright fill failure is non-fatal in exploration
          } else if (element.inputType === 'url') {
            await el.fill(siteUrl()).catch(() => {}); // error-ok — Playwright fill failure is non-fatal in exploration
          } else if (element.inputType === 'tel') {
            await el.fill('+1234567890').catch(() => {}); // error-ok — Playwright fill failure is non-fatal in exploration
          } else if (element.inputType === 'search' || element.inputType === 'text') {
            await el.fill('GateTest QA').catch(() => {}); // error-ok — Playwright fill failure is non-fatal in exploration
          } else if (element.inputType === 'select') {
            // Select first non-empty option
            await page.selectOption(element.selector, { index: 1 }).catch(() => {}); // error-ok — Playwright fill failure is non-fatal in exploration
          } else if (element.inputType === 'textarea') {
            await el.fill('GateTest automated exploration test').catch(() => {}); // error-ok — Playwright fill failure is non-fatal in exploration
          }
          break;
        }

        case 'toggle': {
          const el = await page.$(element.selector);
          if (!el) return interaction;
          await el.click({ timeout: 3000 }).catch(() => {}); // error-ok — toggle click failure is non-fatal in exploration
          await page.waitForTimeout(300);
          break;
        }

        case 'disclosure': {
          const el = await page.$(element.selector);
          if (!el) return interaction;
          await el.click({ timeout: 3000 }).catch(() => {}); // error-ok — disclosure click failure is non-fatal in exploration
          await page.waitForTimeout(300);
          break;
        }

        case 'link': {
          // Links are tested by the crawler — just verify they're clickable
          const el = await page.$(element.selector);
          if (el) {
            const isDisabled = await withPageTimeout(
              () => el.evaluate(e => e.hasAttribute('disabled') || e.getAttribute('aria-disabled') === 'true'),
              evalTimeoutMs,
              'explorer.link.is-disabled',
            );
            if (isDisabled) {
              interaction.passed = false;
              interaction.errorType = 'disabled-link';
              interaction.error = `Link is disabled: ${element.description}`;
            }
          }
          break;
        }
      }
    } catch (err) {
      interaction.passed = false;
      interaction.errorType = 'interaction-error';
      interaction.error = diagnosticText(err);
    }

    return interaction;
  }

  async _checkVisualIssues(page, url, viewport, result, baseUrl, evalTimeoutMs = DEFAULT_PAGE_CALL_TIMEOUT_MS) {
    const shortUrl = this._shortUrl(url, baseUrl);

    // Check for horizontal overflow
    const hasHorizontalScroll = await withPageTimeout(
      () => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth),
      evalTimeoutMs,
      'explorer.visual.overflow',
    );

    if (hasHorizontalScroll) {
      result.addCheck(`explorer:${viewport.name}:overflow:${shortUrl}`, false, {
        message: `Horizontal scroll detected at ${viewport.name} viewport`,
        suggestion: 'Fix CSS overflow — content wider than viewport',
      });
    }

    // Check for overlapping/clipped text
    const overflowElements = await withPageTimeout(() => page.evaluate(() => {
      const issues = [];
      document.querySelectorAll('*').forEach(el => {
        const style = window.getComputedStyle(el);
        if (style.overflow === 'hidden' && el.scrollHeight > el.clientHeight + 5) {
          const text = el.textContent?.trim().slice(0, 50);
          if (text && text.length > 10) {
            issues.push({ text, tag: el.tagName.toLowerCase() });
          }
        }
      });
      return issues.slice(0, 5);
    }), evalTimeoutMs, 'explorer.visual.text-clip');

    if (overflowElements.length > 0) {
      result.addCheck(`explorer:${viewport.name}:text-clip:${shortUrl}`, false, {
        message: `${overflowElements.length} element(s) with clipped/hidden text overflow`,
        details: overflowElements,
        suggestion: 'Text is being cut off — adjust container sizing or use text-overflow',
      });
    }

    // Check for broken images (natural dimensions = 0)
    const brokenImages = await withPageTimeout(() => page.evaluate(() => Array.from(document.querySelectorAll('img'))
      .filter(img => !img.complete || img.naturalWidth === 0)
      .map(img => img.src)
      .slice(0, 10)), evalTimeoutMs, 'explorer.visual.broken-images');

    if (brokenImages.length > 0) {
      result.addCheck(`explorer:${viewport.name}:broken-images:${shortUrl}`, false, {
        message: `${brokenImages.length} broken image(s) detected`,
        details: brokenImages,
        suggestion: 'Fix image sources — images failed to load',
      });
    }

    // Take screenshot for visual record under the artifact root, skipped under --no-artifacts.
    if (artifactsDisabled()) return;
    const screenshotDir = path.join(resolveMemoryRoot(this._getProjectRoot()), 'screenshots');
    if (!fs.existsSync(screenshotDir)) {
      fs.mkdirSync(screenshotDir, { recursive: true });
    }
    const filename = `${viewport.name}-${shortUrl.replace(/[^a-z0-9]/gi, '-')}.png`;
    await withPageTimeout(() => page.screenshot({
      path: path.join(screenshotDir, filename),
      fullPage: true,
    }), evalTimeoutMs, 'explorer.visual.screenshot');
  }

  _shortUrl(url, baseUrl) {
    return url.replace(baseUrl, '').replace(/^\//, '') || 'home';
  }

  _getProjectRoot() {
    return process.cwd();
  }

  _generateCoverageMap(config, result) {
    // Until 2026-10-15 this created an empty `<project>/.gatetest/reports/`
    // and reported a coverage map "generated" there — no file was ever
    // written (Doctrine #1: success that did not happen). No map exists yet,
    // so nothing is written and the check says so.
    result.addCheck('explorer:coverage-map', true, {
      severity: 'info',
      message: 'Interactive coverage map: not available yet — interactions are reported as checks above',
    });
  }
}

module.exports = ExplorerModule;
