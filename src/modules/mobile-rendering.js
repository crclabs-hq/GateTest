/**
 * Mobile Rendering Module — layout/readability checks across 5 device
 * widths (390 iPhone / 414 Android / 768 tablet / 1024 small-laptop /
 * 1280 desktop). Absolute checks, not diffs — this catches "the layout
 * is currently broken at this width," where `visualRegression` only
 * catches "the layout CHANGED since the last baseline."
 *
 * `explorer` already does a lighter version of this (horizontal-overflow
 * + clipped-text) but only at 2 viewports (desktop/mobile) as one signal
 * among many in its full autonomous-exploration pass. This module is the
 * focused, spec-named counterpart: the full 5-viewport matrix, plus a
 * check `explorer` doesn't do — unreadably small text (computed
 * font-size below a legibility floor).
 *
 * Per the spec's own stated limitations:
 *   - Some admin/internal pages are intentionally desktop-only —
 *     `moduleCfg.exemptRoutes` (or a matching glob) skips the
 *     narrow-viewport checks for those routes entirely.
 *
 * Requires: Playwright (already an approved GateTest dependency). Skips
 * gracefully when Chromium isn't available, same as its siblings.
 */

'use strict';

const path = require('path');
const BaseModule = require('./base-module');
const { splitDiagnostics } = require('../core/diagnostic');
const { botUserAgent } = require('../core/site-url');
const { findClippedText } = require('../core/clipped-text');
const { guardBrowser } = require('../core/ssrf-guard');
const { launchBrowser } = require('../core/browser-launcher');
const { accessBlock, pageTitle } = require('./live-access');
const { withPageTimeout, DEFAULT_PAGE_CALL_TIMEOUT_MS } = require('../core/playwright-stability');

const DEFAULT_VIEWPORTS = [
  { name: 'iphone', width: 390, height: 844 },
  { name: 'android', width: 414, height: 896 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'laptop', width: 1024, height: 768 },
  { name: 'desktop', width: 1280, height: 900 },
];

const NARROW_VIEWPORT_NAMES = new Set(['iphone', 'android', 'tablet']);
const DEFAULT_MIN_FONT_PX = 10;
const DEFAULT_WAIT_MS = 500;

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

function isExempt(route, exemptRoutes) {
  if (!Array.isArray(exemptRoutes)) return false;
  return exemptRoutes.some((pattern) => {
    if (pattern instanceof RegExp) return pattern.test(route);
    return route === pattern || route.startsWith(pattern);
  });
}

class MobileRenderingModule extends BaseModule {
  constructor() {
    super('mobileRendering', 'Mobile Rendering — overflow + readability checks across 5 device widths');
  }

  async run(result, config) {
    const moduleCfg = config.getModuleConfig('mobileRendering') || {};
    const baseUrl =
      process.env.GATETEST_MOBILE_URL ||
      moduleCfg.url ||
      config.get('explorer.url') ||
      config.get('liveCrawler.url') ||
      config.get('webUrl') ||
      config.get('wpUrl') ||
      config.get('targetUrl');

    if (!baseUrl) {
      this._notChecked(result, 'No target URL configured (no URL was given) — set GATETEST_MOBILE_URL or modules.mobileRendering.url in .gatetest/config.json');
      return;
    }

    const playwright = resolvePlaywright();
    if (!playwright) {
      this._notChecked(result, 'Playwright not available in this environment — mobile rendering checks skipped. npm install playwright && npx playwright install chromium');
      return;
    }

    const routes = Array.isArray(moduleCfg.routes) && moduleCfg.routes.length ? moduleCfg.routes : ['/'];
    const viewports = Array.isArray(moduleCfg.viewports) && moduleCfg.viewports.length ? moduleCfg.viewports : DEFAULT_VIEWPORTS;
    const exemptRoutes = moduleCfg.exemptRoutes || [];
    const minFontPx = typeof moduleCfg.minFontPx === 'number' ? moduleCfg.minFontPx : DEFAULT_MIN_FONT_PX;
    const waitMs = typeof moduleCfg.waitMs === 'number' ? moduleCfg.waitMs : DEFAULT_WAIT_MS;
    const timeout = moduleCfg.timeout || 20000;

    let browser;
    try {
      browser = guardBrowser(await launchBrowser(playwright.chromium, { headless: true, timeout: 15000 }), this._isHosted(config));
    } catch (err) {
      this._notChecked(result, 'Browser launch failed — environment likely lacks chromium binaries.', err);
      return;
    }

    const stats = { overflow: [], clipped: [], tinyText: [], exempted: [], pageErrors: [], refused: [], pagesChecked: 0 };

    try {
      for (const route of routes) {
        if (isExempt(route, exemptRoutes)) {
          stats.exempted.push(route);
          continue;
        }
        for (const viewport of viewports) {
          await this._checkOne({ browser, baseUrl, route, viewport, minFontPx, waitMs, timeout, stats });
        }
      }
    } finally {
      try {
        await browser.close();
      } catch {
        /* error-ok — teardown of a browser we are discarding; the findings are already recorded */
      }
    }

    this._report(result, stats, baseUrl);
  }

  async _checkOne({ browser, baseUrl, route, viewport, minFontPx, waitMs, timeout, stats }) {
    const evalTimeout = typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0
      ? Math.min(timeout, DEFAULT_PAGE_CALL_TIMEOUT_MS)
      : DEFAULT_PAGE_CALL_TIMEOUT_MS;
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      userAgent: botUserAgent('MobileRendering'),
    });
    const page = await context.newPage();

    try {
      const url = new URL(route, baseUrl).toString();
      let response;
      try {
        response = await page.goto(url, { waitUntil: 'networkidle', timeout });
      } catch {
        response = await page.goto(url, { waitUntil: 'load', timeout });
      }
      const blocked = response ? accessBlock({
        status: response.status(),
        headers: typeof response.headers === 'function' ? response.headers() : {},
        title: await pageTitle(page),
      }) : null;
      if (blocked) {
        stats.refused.push({ route, viewport: viewport.name, reason: blocked });
        return;
      }
      await page.waitForTimeout(waitMs);

      const findings = await withPageTimeout(
        () => page.evaluate((minFont) => {
        const out = { hasOverflow: false, overflowPx: 0, tinyTextSamples: [] };
        out.hasOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
        out.overflowPx = Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth);

        const seen = new Set();
        document.querySelectorAll('body *').forEach((el) => {
          if (out.tinyTextSamples.length >= 5) return;
          const text = el.textContent ? el.textContent.trim() : '';
          if (text.length < 3) return;
          // Only count elements whose OWN direct text matters (skip pure
          // containers whose visible text actually belongs to a child).
          const hasDirectText = Array.from(el.childNodes).some(
            (n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim().length >= 3,
          );
          if (!hasDirectText) return;
          const style = window.getComputedStyle(el);
          const fontSize = parseFloat(style.fontSize);
          if (Number.isNaN(fontSize) || fontSize >= minFont) return;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) return;
          const key = `${el.tagName}:${text.slice(0, 30)}`;
          if (seen.has(key)) return;
          seen.add(key);
          out.tinyTextSamples.push({ tag: el.tagName.toLowerCase(), fontSizePx: fontSize, text: text.slice(0, 40) });
        });

        return out;
      }, minFontPx),
        evalTimeout,
        'mobile-rendering:overflow-and-font',
      );

      if (findings.hasOverflow) {
        stats.overflow.push({ route, viewport: viewport.name, width: viewport.width, overflowPx: findings.overflowPx });
      } else {
        // No sideways scroll, but a container may be hiding the overflow —
        // text cut off with nothing to scroll to (core/clipped-text.js).
        const clipped = await withPageTimeout(
          () => page.evaluate(findClippedText, viewport.width),
          evalTimeout,
          'mobile-rendering:clipped-text',
        );
        if (clipped.length > 0) stats.clipped.push({ route, viewport: viewport.name, width: viewport.width, samples: clipped });
      }
      stats.pagesChecked++;
      if (findings.tinyTextSamples.length > 0) {
        stats.tinyText.push({ route, viewport: viewport.name, width: viewport.width, samples: findings.tinyTextSamples });
      }
    } catch (err) {
      stats.pageErrors.push({ route, viewport: viewport.name, width: viewport.width, error: err.message || String(err) });
    } finally {
      await page.close().catch(() => {}); // error-ok: best-effort viewport probe; page state may shift mid-render
      await context.close().catch(() => {}); // error-ok: best-effort viewport probe; page state may shift mid-render
    }
  }

  _report(result, stats, baseUrl) {
    if (stats.pagesChecked === 0 && stats.refused.length > 0 && stats.pageErrors.length === 0) {
      this._notChecked(result, `${baseUrl} refused the scan (${stats.refused[0].reason}) — mobile rendering was not checked`);
      return;
    }
    const narrowOverflow = stats.overflow.filter((o) => NARROW_VIEWPORT_NAMES.has(o.viewport));

    if (stats.overflow.length > 0) {
      result.addCheck('mobile-rendering:overflow', false, {
        severity: narrowOverflow.length > 0 ? 'error' : 'warning',
        message: `${stats.overflow.length} page/viewport combination(s) have horizontal overflow${narrowOverflow.length > 0 ? ` (${narrowOverflow.length} on phone/tablet widths)` : ''}`,
        details: stats.overflow.slice(0, 30),
        suggestion: 'Fix the CSS causing content wider than the viewport (fixed widths, unwrapped tables, unconstrained images)',
      });
    } else {
      result.addCheck('mobile-rendering:overflow', true, {
        severity: 'info',
        message: `${stats.pagesChecked} page/viewport combination(s) checked — no horizontal overflow`,
      });
    }

    if (stats.clipped.length > 0) {
      const narrowClipped = stats.clipped.filter((c) => NARROW_VIEWPORT_NAMES.has(c.viewport));
      result.addCheck('mobile-rendering:clipped-text', false, {
        severity: narrowClipped.length > 0 ? 'error' : 'warning',
        message: `${stats.clipped.length} page/viewport combination(s) cut text off at the right edge with no way to scroll to it${narrowClipped.length > 0 ? ` (${narrowClipped.length} on phone/tablet widths)` : ''}`,
        details: stats.clipped.slice(0, 30),
        suggestion: 'Let the text wrap (max-width: 100%, overflow-wrap: anywhere) or shrink the element that pushes it past the viewport; a container\'s overflow: hidden is hiding the overflow, not fixing it',
      });
    }

    if (stats.tinyText.length > 0) {
      result.addCheck('mobile-rendering:tiny-text', false, {
        severity: 'warning',
        message: `${stats.tinyText.length} page/viewport combination(s) have text below the legibility floor`,
        details: stats.tinyText.slice(0, 30),
        suggestion: 'Increase font-size for body text at narrow viewports — WCAG 1.4.4 recommends a legible minimum',
      });
    }

    if (stats.pageErrors.length > 0) {
      result.addCheck('mobile-rendering:page-errors', false, {
        severity: 'warning',
        message: `${stats.pageErrors.length} page/viewport combination(s) failed to load`,
        ...splitDiagnostics(stats.pageErrors.slice(0, 30)),
      });
    }

    if (stats.exempted.length > 0) {
      result.addCheck('mobile-rendering:exempted', true, {
        severity: 'info',
        message: `${stats.exempted.length} route(s) exempted from mobile checks (modules.mobileRendering.exemptRoutes)`,
        details: stats.exempted,
      });
    }

    result.addCheck('mobile-rendering:summary', true, {
      severity: 'info',
      message: `${stats.pagesChecked} page/viewport combination(s) checked at ${baseUrl}: ${stats.overflow.length} overflow, ${stats.tinyText.length} tiny-text, ${stats.pageErrors.length} load-error, ${stats.exempted.length} exempted`,
    });
  }
}

module.exports = MobileRenderingModule;
// Exposed for unit tests
module.exports.isExempt = isExempt;
module.exports.DEFAULT_VIEWPORTS = DEFAULT_VIEWPORTS;
