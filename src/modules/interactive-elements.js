/**
 * Interactive Elements Module — the live/dynamic counterpart to the static
 * `links` module. Crawls a real site with Playwright and verifies every
 * link and button actually works — not just that it compiles.
 *
 * Design note (why this isn't a duplicate of `explorer`): `explorer` is the
 * full autonomous QA surface (forms, toggles, disclosures, screenshots,
 * visual-regression checks) and clicks every button it finds. This module
 * is narrower and safer by construction:
 *
 *   - Links (`<a href>` without `role="button"`) are verified with a direct
 *     HTTP HEAD request against the literal URL, not a simulated click.
 *     This is faster, catches server-side 404s that a client-side router
 *     would swallow on a simulated click, and carries zero destructive
 *     risk — a HEAD request never mutates state.
 *   - Buttons (`<button>`, `[role="button"]`, `input[type=button|submit]`)
 *     ARE click-tested, because there's no way to verify "does this button
 *     do something" without clicking it. Before clicking, the element's
 *     text/aria-label is checked against a destructive-action pattern list
 *     (delete, cancel, unsubscribe, deactivate, sign out, archive, revoke,
 *     ...) — matches are SKIPPED, never clicked. This is the safety gap
 *     the visual/runtime testing spec explicitly calls out: automated
 *     crawlers must never fire real delete/cancel/logout actions against a
 *     live site.
 *   - Any modal/dialog left open by a button click is dismissed (Escape,
 *     then a best-effort close-button click) before the next element is
 *     tested, so state doesn't leak between interactions on the same page.
 *   - Page scrolling before element discovery is capped at a small,
 *     configurable step count so infinite-scroll pages can't turn one
 *     page visit into an unbounded crawl.
 *
 * Requires: Playwright (already an approved GateTest dependency). Reuses
 * the HTTP HEAD helper from live-crawler-http-helpers.js instead of
 * duplicating it.
 */

'use strict';

const path = require('path');
const BaseModule = require('./base-module');
const { splitDiagnostics, diagnosticText } = require('../core/diagnostic');
const { checkUrl, fetchPage } = require('./live-crawler-http-helpers');
const { NODE_EGRESS_GUARD, guardBrowserContext } = require('../core/ssrf-guard');
const { launchBrowser } = require('../core/browser-launcher');
const { botUserAgent } = require('../core/site-url');
const { accessBlock, pageTitle } = require('./live-access');
const { withPageTimeout, DEFAULT_PAGE_CALL_TIMEOUT_MS } = require('../core/playwright-stability');

const clampPageTimeout = (ms) => (typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.min(ms, DEFAULT_PAGE_CALL_TIMEOUT_MS) : DEFAULT_PAGE_CALL_TIMEOUT_MS);
const rethrowTimeout = (fallback) => (err) => { if (err && err.code === 'PAGE_CALL_TIMEOUT') throw err; return fallback; };

const DESTRUCTIVE_PATTERNS = [
  /\bdelete\b/i,
  /\bremove\b/i,
  /\bcancel\b/i,
  /\bunsubscribe\b/i,
  /\bdeactivat/i,
  /\bsign[\s-]*out\b/i,
  /\blog[\s-]*(out|off)\b/i,
  /\barchive\b/i,
  /\brevoke\b/i,
  /\bdisconnect\b/i,
  /\buninstall\b/i,
  /\bterminate\b/i,
  /\bclose\s+account\b/i,
  /\bpermanently\b/i,
  /\bdiscard\b/i,
  /\bclear\s+(all|data|cache|history)\b/i,
  /\breset\b/i,
  /\bban\b/i,
  /\bblock\b/i,
  /\bsuspend\b/i,
  /\bwipe\b/i,
  /\bpurge\b/i,
  /\bempty\s+trash\b/i,
];

// Deliberately broad — covers modals/dialogs AND lighter-weight dynamic UI
// (dropdown menus, popovers, mega-nav category panels, toasts). A nav
// category button that opens a hover/click dropdown is "doing something"
// even though nothing navigates — narrower selector lists misclassify
// those as dead buttons (confirmed against a real mega-nav during the
// platform-homepage proof run for this module — then Vapron, now Tallrig).
const MODAL_SELECTORS = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="tooltip"]',
  '.modal',
  '.dialog',
  '.dropdown-menu',
  '.popover',
  '.toast',
  '.overlay',
  '.drawer',
  '[data-state="open"]',
  '[aria-expanded="true"]',
  'dialog[open]',
];

const DEFAULT_MAX_PAGES = 15;
const DEFAULT_MAX_ELEMENTS_PER_PAGE = 40;
const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_HTTP_TIMEOUT_MS = 6000;
const DEFAULT_SCROLL_STEPS = 3;

const MAX_ACTION_LABEL_LENGTH = 40;

function isDestructive(text) {
  const t = (text || '').trim();
  if (!t) return false;
  // Real destructive actions are short, imperative button labels
  // ("Cancel", "Delete Account", "Unsubscribe") — never long sentences.
  // An FAQ question like "Can I cancel at any time?" contains the same
  // keyword but isn't an action button; without this guard it gets
  // safety-skipped and its actual dead/working state never gets tested
  // (confirmed against a real pricing-FAQ accordion during this
  // module's zoobicon.com proof run). Question marks and long text both
  // rule out an imperative action label.
  if (t.endsWith('?') || t.length > MAX_ACTION_LABEL_LENGTH) return false;
  return DESTRUCTIVE_PATTERNS.some((re) => re.test(t));
}

function resolvePlaywright() {
  try {
    return require('playwright');
  } catch {
    const candidates = [
      path.join(__dirname, '..', '..', 'website'),
      path.join(process.cwd(), 'website'),
    ];
    for (const fromDir of candidates) {
      try {
        const resolved = require.resolve('playwright', { paths: [fromDir] });
        return require(resolved);
      } catch { /* error-ok — playwright not resolvable from this candidate — the next is tried; null makes the caller report it as missing */ }
    }
  }
  return null;
}

class InteractiveElementsModule extends BaseModule {
  constructor() {
    super('interactiveElements', 'Interactive Element Crawler — Links & Buttons');
  }

  async run(result, config) {
    // Issue #768 item 3: a JSON API host has no clickable buttons and no
    // <a href> links to crawl — see BaseModule#_isJsonApiHost.
    if (this._isJsonApiHost(config)) {
      this._notChecked(result, 'JSON API host — HTML checks do not apply');
      return;
    }

    const moduleCfg = config.getModuleConfig('interactiveElements') || {};
    const baseUrl = process.env.GATETEST_INTERACTIVE_URL || moduleCfg.url || config.get('explorer.url')
      || config.get('liveCrawler.url') || config.get('webUrl') || config.get('wpUrl') || config.get('targetUrl');

    if (!baseUrl) {
      this._notChecked(result, 'No target URL configured (no URL was given) — set GATETEST_INTERACTIVE_URL or modules.interactiveElements.url in .gatetest/config.json');
      return;
    }

    const playwright = resolvePlaywright();
    if (!playwright) {
      this._notChecked(result, 'Playwright not available in this environment — interactive element checks skipped. npm install playwright && npx playwright install chromium');
      return;
    }

    let browser;
    try {
      browser = await launchBrowser(playwright.chromium, { headless: true, timeout: 15000 });
    } catch (err) {
      this._notChecked(result, 'Browser launch failed — environment likely lacks chromium binaries.', err);
      return;
    }

    // Hosted: the browser and the link checks refuse private targets; the CLI on the
    // operator's own machine is not guarded (same rule as live-crawler).
    this._guard = this._isHosted(config) ? NODE_EGRESS_GUARD : null;
    try {
      const stats = await this._crawl(browser, baseUrl, moduleCfg);
      this._report(result, stats, baseUrl);
    } finally {
      try {
        await browser.close();
      } catch {
        /* error-ok — teardown of a browser we are discarding; the findings are already recorded */
      }
    }
  }

  async _crawl(browser, baseUrl, moduleCfg) {
    const maxPages = moduleCfg.maxPages || DEFAULT_MAX_PAGES;
    const maxElementsPerPage = moduleCfg.maxElementsPerPage || DEFAULT_MAX_ELEMENTS_PER_PAGE;
    const timeout = moduleCfg.timeout || DEFAULT_TIMEOUT_MS;
    const pageTimeout = moduleCfg.pageCallTimeout !== undefined ? moduleCfg.pageCallTimeout : clampPageTimeout(timeout);
    const httpTimeout = moduleCfg.httpTimeout || DEFAULT_HTTP_TIMEOUT_MS;
    const scrollSteps = typeof moduleCfg.scrollSteps === 'number' ? moduleCfg.scrollSteps : DEFAULT_SCROLL_STEPS;

    const stats = {
      pagesVisited: 0,
      linksChecked: 0,
      buttonsChecked: 0,
      brokenLinks: [],
      // Issue #768 item 4: a page the crawler tried to NAVIGATE to (the
      // start URL, or a discovered internal link queued for its own visit)
      // and failed to load. Kept separate from `brokenLinks` — which is
      // reserved for URLs that actually went through `_checkLinks`'s HTTP
      // HEAD/GET verification — so a navigation failure to page 1 can never
      // produce the self-contradictory "N broken link(s) found across 0
      // page(s) — 0 links checked" (a "broken link" claimed by a module
      // that checked zero links).
      unreachablePages: [],
      deadButtons: [],
      hoverOnlyButtons: [],
      buttonErrors: [],
      skippedDestructive: [],
      pageErrors: [],
    };

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, userAgent: botUserAgent('InteractiveElements') });
    if (this._guard) await guardBrowserContext(context);
    const page = await context.newPage();

    const checkedLinkUrls = new Set();
    const visited = new Set();
    const queue = [baseUrl];

    try {
      while (queue.length > 0 && visited.size < maxPages) {
        const url = queue.shift();
        if (!url || visited.has(url)) continue;
        visited.add(url);

        let response;
        try {
          response = await page.goto(url, { timeout, waitUntil: 'networkidle' });
        } catch {
          try {
            response = await page.goto(url, { timeout, waitUntil: 'load' });
          } catch (err) {
            stats.pageErrors.push({ url, error: diagnosticText(err) });
            continue;
          }
        }

        const blocked = response ? accessBlock({
          status: response.status(),
          headers: typeof response.headers === 'function' ? response.headers() : {},
          title: await pageTitle(page),
        }) : null;
        if (!response || blocked || response.status() >= 400) {
          // A page the crawler could not NAVIGATE to is not "a broken link
          // we checked" — it never reached `_checkLinks`, so it must never
          // count toward `linksChecked`/`brokenLinks` (#768 item 4).
          stats.unreachablePages.push({ url, status: response ? response.status() : 0, ...(blocked ? { blocked } : {}) });
          continue;
        }
        await this._boundedScroll(page, scrollSteps, pageTimeout);
        let discovered;
        try {
          discovered = await this._discover(page, baseUrl, pageTimeout);
        } catch (err) {
          stats.pageErrors.push({ url, error: diagnosticText(err) });
          continue;
        }
        stats.pagesVisited++;
        const { links, buttons } = discovered;

        for (const link of links) {
          if (link.internal && !visited.has(link.absoluteUrl) && !queue.includes(link.absoluteUrl)) {
            queue.push(link.absoluteUrl);
          }
        }

        await this._checkLinks(links.slice(0, maxElementsPerPage), checkedLinkUrls, httpTimeout, stats);
        await this._checkButtons(page, buttons.slice(0, maxElementsPerPage), url, timeout, stats, pageTimeout);
      }
    } finally {
      await context.close().catch(() => {}); // error-ok: best-effort DOM probe; element may be detached mid-test, finding still recorded
    }

    return stats;
  }

  async _boundedScroll(page, steps, timeoutMs = DEFAULT_PAGE_CALL_TIMEOUT_MS) {
    for (let i = 0; i < steps; i++) {
      try {
        await withPageTimeout(() => page.evaluate(() => window.scrollBy(0, window.innerHeight)), timeoutMs, 'interactiveElements.scrollBy');
      } catch (err) {
        if (err instanceof RangeError) throw err;
        if (err && err.code === 'PAGE_CALL_TIMEOUT') return;
      } // error-ok: best-effort DOM probe; element may be detached mid-test, finding still recorded
      await page.waitForTimeout(150);
    }
    await withPageTimeout(() => page.evaluate(() => window.scrollTo(0, 0)), timeoutMs, 'interactiveElements.scrollTo').catch((err) => { if (err instanceof RangeError) throw err; }); // error-ok: best-effort DOM probe; element may be detached mid-test, finding still recorded
    await page.waitForTimeout(150);
  }

  async _discover(page, baseUrl, timeoutMs = DEFAULT_PAGE_CALL_TIMEOUT_MS) {
    return withPageTimeout(() => page.evaluate((base) => {
      function isVisible(el) {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }

      const links = [];
      document.querySelectorAll('a[href]').forEach((el) => {
        if (el.getAttribute('role') === 'button') return; // handled as a button below
        const href = el.getAttribute('href');
        if (!href || href === '#' || href.startsWith('javascript:') || href.startsWith('mailto:') || href.startsWith('tel:')) return;
        if (!isVisible(el)) return;
        let absoluteUrl;
        try {
          absoluteUrl = new URL(href, base).toString();
        } catch {
          return;
        }
        links.push({
          href,
          absoluteUrl,
          internal: absoluteUrl.startsWith(base) || absoluteUrl.startsWith(new URL(base).origin),
          text: el.textContent ? el.textContent.trim().slice(0, 60) : href,
        });
      });

      const buttons = [];
      let idx = 0;
      document
        .querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"]')
        .forEach((el) => {
          idx++;
          if (!isVisible(el)) return;
          if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return;
          const text = el.textContent ? el.textContent.trim().slice(0, 60) : '';
          const label = el.getAttribute('aria-label') || '';
          buttons.push({
            selector: el.id ? `#${CSS.escape(el.id)}` : `button-idx-${idx}`,
            nthFallback: idx,
            tag: el.tagName.toLowerCase(),
            text: text || label,
            description: `${el.tagName.toLowerCase()}: "${text || label || 'unnamed'}"`,
          });
        });

      return { links, buttons };
    }, baseUrl), timeoutMs, 'interactiveElements.discover');
  }

  async _checkLinks(links, checkedLinkUrls, httpTimeout, stats) {
    for (const link of links) {
      if (!link.internal) continue; // external liveness is out of scope — links module + liveCrawler cover static/HTTP external checks
      if (checkedLinkUrls.has(link.absoluteUrl)) continue;
      checkedLinkUrls.add(link.absoluteUrl);
      stats.linksChecked++;
      try {
        const status = await this._checkLinkLive(link.absoluteUrl, httpTimeout);
        if (status === 404 || status >= 500) {
          stats.brokenLinks.push({ url: link.absoluteUrl, status, text: link.text });
        }
      } catch (err) {
        stats.brokenLinks.push({ url: link.absoluteUrl, status: 0, text: link.text, error: err.message || String(err) });
      }
    }
  }

  /**
   * Resolve liveness for one URL. HEAD is the fast path, but some servers
   * (Next.js middleware in particular) mishandle HEAD — hanging, timing
   * out, or answering 404/405 for a route that's perfectly fine on GET.
   * A HEAD result that looks broken is verified with a real GET before
   * being trusted, so a HEAD-handling quirk never produces a false
   * "broken link" report (confirmed against real Next.js routes during
   * the platform-homepage proof run for this module).
   */
  async _checkLinkLive(url, timeout) {
    try {
      const headRes = await checkUrl(url, timeout, undefined, this._guard);
      if (headRes.status < 400) return headRes.status;
    } catch {
      /* error-ok — HEAD failed outright — fall through to a GET verification */
    }
    const getRes = await fetchPage(url, timeout, undefined, this._guard);
    return getRes.status;
  }

  async _checkButtons(page, buttons, pageUrl, timeout, stats, pageTimeout = clampPageTimeout(timeout)) {
    for (const btn of buttons) {
      stats.buttonsChecked++;

      if (isDestructive(btn.text)) {
        stats.skippedDestructive.push({ description: btn.description, url: pageUrl });
        continue;
      }

      try {
        const outcome = await this._testButton(page, btn, pageTimeout);
        if (outcome.errored) {
          stats.buttonErrors.push({ description: btn.description, url: pageUrl, message: outcome.errorMessage });
        } else if (outcome.hoverOnly) {
          stats.hoverOnlyButtons.push({ description: btn.description, url: pageUrl });
        } else if (outcome.dead) {
          stats.deadButtons.push({ description: btn.description, url: pageUrl });
        }
      } catch (err) {
        stats.buttonErrors.push({ description: btn.description, url: pageUrl, error: diagnosticText(err) });
      }

      await this._dismissModals(page, pageTimeout);
      if (page.url() !== pageUrl) {
        try {
          await page.goto(pageUrl, { timeout, waitUntil: 'networkidle' });
        } catch {
          await page.goto(pageUrl, { timeout, waitUntil: 'load' }).catch(() => {}); // error-ok: best-effort DOM probe; element may be detached mid-test, finding still recorded
        }
      }
    }
  }

  async _testButton(page, btn, timeoutMs = DEFAULT_PAGE_CALL_TIMEOUT_MS) {
    const locator = btn.selector.startsWith('#')
      ? page.locator(btn.selector).first()
      : page.locator('button, [role="button"], input[type="button"], input[type="submit"]').nth(btn.nthFallback - 1);

    const beforeUrl = page.url();
    const beforeHtmlLen = await withPageTimeout(() => page.evaluate(() => document.body.innerHTML.length), timeoutMs, 'interactiveElements.beforeHtmlLen').catch(rethrowTimeout(0));
    const beforeModalCount = await this._countModals(page, timeoutMs);
    const beforeSelfState = await this._readSelfState(locator, timeoutMs);
    const beforeRootState = await this._readRootState(page, timeoutMs);

    let networkRequestFired = false;
    const onRequest = () => { networkRequestFired = true; };
    const clickErrors = [];
    const onError = (err) => { clickErrors.push(err.message || String(err)); };
    page.on('request', onRequest);
    page.on('pageerror', onError);

    try {
      await locator.click({ timeout: 5000 });
    } catch {
      /* error-ok — click failures are observed via page state, not thrown */
    }
    await page.waitForTimeout(600);

    page.removeListener('request', onRequest);
    page.removeListener('pageerror', onError);

    if (clickErrors.length > 0) {
      return { errored: true, errorMessage: clickErrors[0], dead: false };
    }

    const afterUrl = page.url();
    const afterHtmlLen = await withPageTimeout(() => page.evaluate(() => document.body.innerHTML.length), timeoutMs, 'interactiveElements.afterHtmlLen').catch(rethrowTimeout(0));
    const afterModalCount = await this._countModals(page, timeoutMs);
    const afterSelfState = await this._readSelfState(locator, timeoutMs);
    const afterRootState = await this._readRootState(page, timeoutMs);

    const urlChanged = beforeUrl !== afterUrl;
    const domChanged = Math.abs(afterHtmlLen - beforeHtmlLen) > 30;
    const modalChanged = beforeModalCount !== afterModalCount;
    const selfStateChanged = beforeSelfState !== afterSelfState;
    const rootStateChanged = beforeRootState !== afterRootState;
    const somethingHappened = urlChanged || domChanged || modalChanged || selfStateChanged || rootStateChanged || networkRequestFired;

    if (somethingHappened) {
      return { errored: false, dead: false, hoverOnly: false };
    }

    // False-positive guard: before calling this a dead button, check
    // whether it's actually a HOVER-triggered element (common for mega-nav
    // category triggers / CSS-only dropdowns with no click handler at
    // all). A button that visibly does something on hover is not "dead"
    // — it works, just not via the interaction this crawler tests by
    // default. Reported as its own finding (hoverOnly), never folded into
    // dead-button — those two things need different fixes (dead = wire up
    // a handler; hover-only = add a keyboard/tap-equivalent trigger).
    const hoverChanged = await this._checkHoverReveal(page, locator, beforeSelfState, beforeRootState, timeoutMs).catch(() => false);
    if (hoverChanged) {
      return { errored: false, dead: false, hoverOnly: true };
    }

    return { errored: false, dead: true, hoverOnly: false };
  }

  /**
   * Hovers the element and re-reads the same self/root state signals
   * _testButton already uses for clicks. A CSS-only `:hover` dropdown
   * touches the exact same signals (class/aria-expanded on the trigger,
   * or a root-level class toggle) a click-driven one would — reusing
   * _readSelfState/_readRootState instead of a separate detection path
   * keeps the two checks consistent.
   */
  async _checkHoverReveal(page, locator, beforeSelfState, beforeRootState, timeoutMs = DEFAULT_PAGE_CALL_TIMEOUT_MS) {
    await locator.hover({ timeout: 3000 }).catch(() => { throw new Error('hover failed'); });
    await page.waitForTimeout(300);
    const afterHoverSelfState = await this._readSelfState(locator, timeoutMs);
    const afterHoverRootState = await this._readRootState(page, timeoutMs);
    // Move the mouse away so the hover state doesn't leak into the next
    // element's "before" reading.
    await page.mouse.move(0, 0).catch(() => {}); // error-ok: best-effort DOM probe; element may be detached mid-test, finding still recorded
    return afterHoverSelfState !== beforeSelfState || afterHoverRootState !== beforeRootState;
  }

  /**
   * Many dropdown/mega-nav triggers reveal an already-present panel purely
   * via CSS (a class or aria-expanded toggle on the trigger itself), which
   * doesn't move `body.innerHTML.length` enough to register as a DOM
   * change and isn't one of the MODAL_SELECTORS if the site uses its own
   * class convention. Reading the clicked element's own class/expanded/
   * pressed/data-state attributes before and after the click catches that
   * common pattern without needing to guess every framework's CSS naming.
   */
  async _readSelfState(locator, timeoutMs = DEFAULT_PAGE_CALL_TIMEOUT_MS) {
    try {
      return await withPageTimeout(() => locator.evaluate((el) => [
        el.className, el.getAttribute('aria-expanded'), el.getAttribute('aria-pressed'), el.getAttribute('data-state'),
      ].join('|')), timeoutMs, 'interactiveElements.readSelfState');
    } catch { return '__gone__'; }
  }

  /**
   * Theme toggles ("dark mode" switches) are the classic example of a
   * button whose effect lands neither on itself nor inside `<body>`'s
   * content — they flip a class or data attribute on `<html>` (the
   * standard Tailwind/next-themes convention: `document.documentElement
   * .classList.toggle('dark')`). Confirmed as a real false-positive
   * ("Toggle colour theme" on the platform homepage, then Vapron) during
   * this module's proof run.
   */
  async _readRootState(page, timeoutMs = DEFAULT_PAGE_CALL_TIMEOUT_MS) {
    return withPageTimeout(() => page.evaluate(() => {
      const root = document.documentElement;
      return [root.className, root.getAttribute('data-theme'), document.body.className].join('|');
    }), timeoutMs, 'interactiveElements.readRootState').catch(() => '__gone__');
  }

  async _countModals(page, timeoutMs = DEFAULT_PAGE_CALL_TIMEOUT_MS) {
    return withPageTimeout(() => page.evaluate((selectors) => selectors.reduce((count, sel) => count + document.querySelectorAll(sel).length, 0), MODAL_SELECTORS), timeoutMs, 'interactiveElements.countModals').catch(() => 0);
  }

  async _dismissModals(page, timeoutMs = DEFAULT_PAGE_CALL_TIMEOUT_MS) {
    const openCount = await this._countModals(page, timeoutMs);
    if (openCount === 0) return;
    await page.keyboard.press('Escape').catch(() => {}); // error-ok: best-effort DOM probe; element may be detached mid-test, finding still recorded
    await page.waitForTimeout(200);
    if ((await this._countModals(page, timeoutMs)) === 0) return;
    const closeSelectors = ['[aria-label="Close" i]', '.close', '[data-dismiss="modal"]', 'button:has-text("Close")'];
    for (const sel of closeSelectors) {
      try {
        const el = page.locator(sel).first();
        if (await el.isVisible({ timeout: 500 })) {
          await el.click({ timeout: 1000 }).catch(() => {}); // error-ok: best-effort DOM probe; element may be detached mid-test, finding still recorded
          break;
        }
      } catch {
        /* error-ok — selector not present or not clickable — try the next one */
      }
    }
    await page.waitForTimeout(200);
  }

  _report(result, stats, baseUrl) {
    if (stats.pageErrors.length > 0) {
      result.addCheck('interactive-elements:page-errors', false, {
        severity: 'warning',
        message: `${stats.pageErrors.length} page(s) failed to load during the crawl`,
        ...splitDiagnostics(stats.pageErrors.slice(0, 15)),
      });
    }

    // #768 item 4: disclosed separately from the broken-link tally below —
    // a page the crawler could not navigate to was never run through
    // `_checkLinks`, so it must never inflate (or, at 0 pages visited,
    // singlehandedly BECOME) the "N broken link(s) ... — K links checked"
    // count.
    if (stats.unreachablePages.length > 0) {
      result.addCheck('interactive-elements:unreachable-pages', false, {
        severity: 'warning',
        message: `${stats.unreachablePages.length} page(s) could not be loaded while crawling from ${baseUrl} (navigation failed or returned an error status) — not counted as broken links, since the crawler never reached them to check anything`,
        details: stats.unreachablePages.slice(0, 30),
      });
    }

    // A crawl that never loaded a single page has no basis for ANY link
    // count, broken or clean (Doctrine #1: a verdict needs evidence). This
    // is what fixes the self-contradictory "1 broken link(s) found across 0
    // page(s) — 0 links checked" — that shape is now structurally
    // impossible: `brokenLinks` only ever gains entries from `_checkLinks`,
    // which only runs on a page AFTER `pagesVisited` is incremented.
    if (stats.pagesVisited === 0) {
      const startStatus = stats.unreachablePages[0] && stats.unreachablePages[0].status;
      this._notChecked(
        result,
        `Interactive-element crawl of ${baseUrl} did not load any page — links and buttons were NOT checked` +
          (stats.unreachablePages[0] && stats.unreachablePages[0].blocked ? ` (${stats.unreachablePages[0].blocked})` : startStatus ? ` (the start URL returned HTTP ${startStatus})` : ''),
        stats.pageErrors.length > 0 ? stats.pageErrors[0].error : undefined
      );
    } else if (stats.brokenLinks.length > 0) {
      result.addCheck('interactive-elements:broken-links', false, {
        severity: 'error',
        message: `${stats.brokenLinks.length} broken link(s) found across ${stats.pagesVisited} page(s) — ${stats.linksChecked} links checked`,
        ...splitDiagnostics(stats.brokenLinks.slice(0, 30)),
        suggestion: 'Fix or remove links pointing at pages that 404 or 5xx',
      });
    } else {
      result.addCheck('interactive-elements:broken-links', true, {
        severity: 'info',
        message: `${stats.linksChecked} internal link(s) verified live across ${stats.pagesVisited} page(s) — 0 broken`,
      });
    }

    if (stats.deadButtons.length > 0) {
      result.addCheck('interactive-elements:dead-buttons', false, {
        severity: 'error',
        message: `${stats.deadButtons.length} dead button(s) found — clicked but nothing happened (no navigation, no DOM change, no modal, no network request)`,
        details: stats.deadButtons.slice(0, 30),
        suggestion: 'Wire up a click handler, or remove the button if it is no longer needed',
      });
    } else if (stats.buttonsChecked > 0) {
      result.addCheck('interactive-elements:dead-buttons', true, {
        severity: 'info',
        message: `${stats.buttonsChecked - stats.skippedDestructive.length} button(s) click-tested — 0 dead`,
      });
    }

    if (stats.buttonErrors.length > 0) {
      result.addCheck('interactive-elements:button-errors', false, {
        severity: 'error',
        message: `${stats.buttonErrors.length} button(s) threw an uncaught error when clicked`,
        ...splitDiagnostics(stats.buttonErrors.slice(0, 30)),
        suggestion: 'Fix the uncaught exception — add error handling around the click handler',
      });
    }

    if (stats.hoverOnlyButtons.length > 0) {
      // Deliberately NOT folded into dead-buttons — these elements work
      // fine, just via hover instead of click. False-positive guard: a
      // "DEAD BUTTON" claim on something that visibly works is exactly
      // the kind of finding that trains people to stop trusting the scan.
      result.addCheck('interactive-elements:hover-only', false, {
        severity: 'warning',
        message: `${stats.hoverOnlyButtons.length} button(s) only reveal their effect on hover — no response to a click, tap, or (implicitly) keyboard focus`,
        details: stats.hoverOnlyButtons.slice(0, 30),
        suggestion: 'Add a click/keyboard-equivalent trigger — hover-only interactions are unreachable for touch and keyboard users (WCAG 2.1.1).',
      });
    }

    if (stats.skippedDestructive.length > 0) {
      result.addCheck('interactive-elements:destructive-skipped', true, {
        severity: 'info',
        message: `${stats.skippedDestructive.length} destructive-looking button(s) (delete/cancel/logout/...) were NOT clicked — safety skip`,
        details: stats.skippedDestructive.slice(0, 30),
      });
    }

    result.addCheck('interactive-elements:summary', true, {
      severity: 'info',
      message: `${stats.pagesVisited} page(s) crawled from ${baseUrl}` +
        (stats.unreachablePages.length > 0 ? ` (${stats.unreachablePages.length} unreachable)` : '') +
        `: ${stats.linksChecked} links checked (${stats.brokenLinks.length} broken), ${stats.buttonsChecked} buttons found (${stats.skippedDestructive.length} safety-skipped, ${stats.deadButtons.length} dead, ${stats.hoverOnlyButtons.length} hover-only, ${stats.buttonErrors.length} errored)`,
    });
  }
}

module.exports = InteractiveElementsModule;
