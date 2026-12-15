/**
 * Design System Compliance Module — audits a LIVE rendered page for the
 * kind of drift that erodes a design system over time: near-duplicate
 * colors that should be one token, font sizes that don't sit on a type
 * scale, spacing values that don't sit on a grid, and border-radius
 * values that have multiplied past what any real design system
 * intentionally ships.
 *
 * This is deliberately NOT a "does this page match Figma" pixel check
 * (that's `visualRegression`'s job) and NOT a static source-code lint
 * (no CSS/Tailwind config parsing) — it reads the ACTUAL computed
 * styles Chromium renders, so it catches drift regardless of whether
 * it originated in a stylesheet, inline style, a CSS-in-JS library, or
 * a third-party widget the team doesn't control the source of.
 *
 * Findings are about CONSISTENCY, not aesthetics: this module has no
 * opinion on whether a site should use 8 colors or 20, only on whether
 * near-identical values that were probably meant to be the same token
 * have drifted apart (`#1a1a1a` vs `#1c1c1c` vs `#191919` all showing
 * up as "the app's dark background" is a design-system bug even though
 * no single instance looks wrong in isolation).
 *
 * Requires: Playwright (already an approved GateTest dependency). Skips
 * gracefully when Chromium isn't available, same as its siblings.
 */

'use strict';

const BaseModule = require('./base-module');
const { botUserAgent } = require('../core/site-url');
const { guardBrowser } = require('../core/ssrf-guard');
const { launchBrowser, resolvePlaywright } = require('../core/browser-launcher');
const { stableGoto, installThirdPartyStubs, withPageTimeout, DEFAULT_PAGE_CALL_TIMEOUT_MS } = require('../core/playwright-stability');
const { accessBlock, startPageNotLoaded, pageTitle } = require('./live-access');
const { splitDiagnostics } = require('../core/diagnostic');

const DEFAULT_MAX_PAGES = 5;
const DEFAULT_MAX_ELEMENTS_PER_PAGE = 1500;
const DEFAULT_BASE_SPACING_UNIT = 4;
const DEFAULT_MAX_RECOMMENDED_COLORS = 20;
const DEFAULT_MAX_RECOMMENDED_FONT_SIZES = 10;
const DEFAULT_MAX_RECOMMENDED_FONT_FAMILIES = 3;
const DEFAULT_MAX_RECOMMENDED_RADII = 6;
// Colors within this Euclidean RGB distance of each other are flagged as
// likely-unintentional near-duplicates (should be one token). Chosen to
// catch "off by a shade" drift without flagging genuinely distinct hues
// that happen to share a channel value.
const COLOR_DUPLICATE_DISTANCE = 10;

// Third-party widgets that inject DIRECTLY into the main document (not a
// cross-origin iframe, which getComputedStyle can't reach anyway) carry
// their OWN fixed brand colors/fonts that have nothing to do with the
// site's design system — a chat bubble's brand-blue button, a cookie
// banner's own color scheme. Counting those toward "this site's palette
// is inconsistent" is a false positive: the site owner doesn't control
// that markup at all. Known-safe pattern, same spirit as consoleErrors'
// NOISY_ALLOWLIST.
const THIRD_PARTY_WIDGET_SELECTORS = [
  '#intercom-container', '.intercom-lightweight-app',
  '.crisp-client',
  '#drift-widget', '[id^="drift-frame"]',
  '#hubspot-messages-iframe-container',
  '#launcher', // Zendesk Widget default launcher id
  '[id^="onetrust-"]', '#ot-sdk-cookie-policy', // OneTrust cookie consent
  '#CybotCookiebotDialog', // Cookiebot
  '.goog-te-banner-frame', '#google_translate_element',
  'iframe', // cross-origin content anyway; explicit for same-origin widget iframes too
];

function parseRgb(value) {
  const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/.exec(String(value || '').trim());
  if (!m) return null;
  const alpha = m[4] === undefined ? 1 : parseFloat(m[4]);
  if (alpha === 0) return null; // fully transparent — not a real color choice
  return { r: parseInt(m[1], 10), g: parseInt(m[2], 10), b: parseInt(m[3], 10) };
}

function colorDistance(a, b) {
  return Math.sqrt((a.r - b.r) ** 2 + (a.g - b.g) ** 2 + (a.b - b.b) ** 2);
}

function parsePx(value) {
  const m = /^(-?[\d.]+)px$/.exec(String(value || '').trim());
  return m ? parseFloat(m[1]) : null;
}

class DesignSystemComplianceModule extends BaseModule {
  constructor() {
    super('designSystemCompliance', 'Design System Compliance — flags color/spacing/typography drift on the live rendered page');
  }

  async run(result, config) {
    const moduleCfg = config.getModuleConfig('designSystemCompliance') || {};
    const baseUrl =
      process.env.GATETEST_DESIGN_COMPLIANCE_URL ||
      moduleCfg.url ||
      config.get('explorer.url') ||
      config.get('liveCrawler.url') ||
      config.get('webUrl') ||
      config.get('wpUrl') ||
      config.get('targetUrl');

    if (!baseUrl) {
      this._notChecked(result, 'No target URL configured (no URL was given) — set GATETEST_DESIGN_COMPLIANCE_URL or modules.designSystemCompliance.url in .gatetest/config.json');
      return;
    }

    const playwright = resolvePlaywright();
    if (!playwright) {
      this._notChecked(result, 'Playwright not available in this environment — design-system-compliance checks skipped. npm install playwright && npx playwright install chromium');
      return;
    }

    let browser;
    try {
      browser = guardBrowser(await launchBrowser(playwright.chromium, { headless: true, timeout: 15000 }), this._isHosted(config));
    } catch (err) {
      this._notChecked(result, 'Browser launch failed — environment likely lacks chromium binaries.', err);
      return;
    }

    try {
      const stats = await this._crawl(browser, baseUrl, moduleCfg);
      this._report(result, stats, baseUrl, moduleCfg);
    } finally {
      try {
        await browser.close();
      } catch {
        /* error-ok — teardown of a browser we are discarding; the findings are already recorded */
      }
    }
  }

  async _crawl(browser, baseUrl, moduleCfg = {}) {
    const maxPages = moduleCfg.maxPages || DEFAULT_MAX_PAGES;
    const maxElementsPerPage = moduleCfg.maxElementsPerPage || DEFAULT_MAX_ELEMENTS_PER_PAGE;
    const rawTimeout = moduleCfg.timeout ?? moduleCfg.timeoutMs;
    const timeout = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? rawTimeout
      : 20000;
    const evalTimeoutMs = Math.min(timeout, DEFAULT_PAGE_CALL_TIMEOUT_MS);
    const retries = Number.isFinite(moduleCfg.retries) && moduleCfg.retries >= 1 ? Math.floor(moduleCfg.retries) : 2;
    const backoffMs = Number.isFinite(moduleCfg.backoffMs) && moduleCfg.backoffMs >= 0 ? moduleCfg.backoffMs : 250;
    const waitUntil = typeof moduleCfg.waitUntil === 'string' && moduleCfg.waitUntil ? moduleCfg.waitUntil : 'domcontentloaded';

    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      userAgent: botUserAgent('DesignSystemCompliance'),
    });
    const visited = new Set();
    const queue = [baseUrl];

    const colors = new Map(); // rgbString -> count
    const fontSizes = new Map();
    const fontFamilies = new Map();
    const radii = new Map();
    const spacingValues = new Map();
    const styleCollectionErrors = [];
    let pagesVisited = 0;
    let start = null;

    try {
      const page = await context.newPage();
      if (moduleCfg.stubThirdParty !== false) {
        await installThirdPartyStubs(page, { targetUrl: baseUrl });
      }

      while (queue.length > 0 && visited.size < maxPages) {
        const url = queue.shift();
        if (!url || visited.has(url)) continue;
        visited.add(url);

        let response = null;
        let navError = null;
        try {
          response = await stableGoto(page, url, {
            timeout,
            budgetMs: timeout,
            retries,
            backoffMs,
            waitUntil,
          });
        } catch (err) {
          response = null;
          navError = err && err.message ? err.message : String(err);
        }
        const title = response
          ? await withPageTimeout(() => pageTitle(page), evalTimeoutMs, 'design-system-compliance.page-title')
            .catch(() => '') // error-ok: title is only a hint for challenge-page detection
          : '';
        const blocked = response ? accessBlock({
          status: response.status(),
          headers: typeof response.headers === 'function' ? response.headers() : {},
          title,
        }) : null;
        if (!response || blocked || response.status() >= 400) {
          if (url === baseUrl) start = blocked ? { refused: blocked } : (response ? { status: response.status() } : { error: navError });
          continue;
        }

        let styles;
        try {
          styles = await this._collectStyles(page, maxElementsPerPage, evalTimeoutMs);
        } catch (err) {
          const message = err && err.message ? err.message : String(err);
          styleCollectionErrors.push({ url, error: message });
          if (url === baseUrl && pagesVisited === 0) {
            start = { error: message };
          }
          continue;
        }
        pagesVisited++;
        this._merge(colors, styles.colors);
        this._merge(fontSizes, styles.fontSizes);
        this._merge(fontFamilies, styles.fontFamilies);
        this._merge(radii, styles.radii);
        this._merge(spacingValues, styles.spacingValues);

        const links = await withPageTimeout(
          () => page.evaluate((base) =>
            Array.from(document.querySelectorAll('a[href]')).map((a) => a.href).filter((href) => href.startsWith(base) && !href.includes('#')), baseUrl,
          ),
          evalTimeoutMs,
          'design-system-compliance.links',
        ).catch(() => []); // error-ok: link discovery is best-effort; style audit on this page is already captured
        for (const link of links) {
          if (!visited.has(link) && !queue.includes(link)) queue.push(link);
        }
      }
    } finally {
      try {
        if (context && typeof context.close === 'function') await context.close();
      } catch {
        /* error-ok — teardown of a context we are discarding; stats are already collected */
      }
    }

    return { colors, fontSizes, fontFamilies, radii, spacingValues, pagesVisited, start, styleCollectionErrors };
  }

  _merge(target, source) {
    for (const [key, count] of Object.entries(source)) {
      target.set(key, (target.get(key) || 0) + count);
    }
  }

  async _collectStyles(page, maxElements, evalTimeoutMs = DEFAULT_PAGE_CALL_TIMEOUT_MS) {
    return withPageTimeout(
      () => page.evaluate(({ cap, widgetSelectors }) => {
      const colors = {};
      const fontSizes = {};
      const fontFamilies = {};
      const radii = {};
      const spacingValues = {};

      const bump = (map, key) => {
        if (!key) return;
        map[key] = (map[key] || 0) + 1;
      };

      // Elements matching (or nested inside) a known third-party widget
      // container are excluded up front — their styling isn't the site's
      // design system to begin with.
      const widgetRoots = widgetSelectors.flatMap((sel) => {
        try { return Array.from(document.querySelectorAll(sel)); } catch { return []; }
      });
      const isInsideWidget = (el) => widgetRoots.some((root) => root === el || root.contains(el));

      const els = Array.from(document.querySelectorAll('*')).slice(0, cap);
      for (const el of els) {
        if (isInsideWidget(el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const cs = window.getComputedStyle(el);

        bump(colors, cs.color);
        bump(colors, cs.backgroundColor);
        bump(fontSizes, cs.fontSize);
        bump(fontFamilies, (cs.fontFamily || '').split(',')[0].trim());
        bump(radii, cs.borderTopLeftRadius);

        for (const prop of ['marginTop', 'marginBottom', 'marginLeft', 'marginRight', 'paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight']) {
          bump(spacingValues, cs[prop]);
        }
      }

      return { colors, fontSizes, fontFamilies, radii, spacingValues };
    }, { cap: maxElements, widgetSelectors: THIRD_PARTY_WIDGET_SELECTORS }), evalTimeoutMs, 'design-system-compliance.collect-styles');
  }

  _findColorDuplicateClusters(colors) {
    const parsed = Array.from(colors.entries())
      .map(([key, count]) => ({ key, count, rgb: parseRgb(key) }))
      .filter((c) => c.rgb);

    const clusters = [];
    const used = new Set();
    for (let i = 0; i < parsed.length; i++) {
      if (used.has(parsed[i].key)) continue;
      const cluster = [parsed[i]];
      for (let j = i + 1; j < parsed.length; j++) {
        if (used.has(parsed[j].key)) continue;
        if (colorDistance(parsed[i].rgb, parsed[j].rgb) <= COLOR_DUPLICATE_DISTANCE) {
          cluster.push(parsed[j]);
          used.add(parsed[j].key);
        }
      }
      if (cluster.length > 1) {
        used.add(parsed[i].key);
        clusters.push(cluster.map((c) => ({ color: c.key, count: c.count })));
      }
    }
    return clusters;
  }

  _findOffGridSpacing(spacingValues, baseUnit) {
    const offenders = [];
    for (const [value, count] of spacingValues.entries()) {
      const px = parsePx(value);
      if (px === null || px === 0) continue;
      if (px % baseUnit !== 0) {
        offenders.push({ value, count });
      }
    }
    return offenders.sort((a, b) => b.count - a.count);
  }

  _report(result, stats, baseUrl, moduleCfg) {
    const baseUnit = typeof moduleCfg.baseSpacingUnit === 'number' ? moduleCfg.baseSpacingUnit : DEFAULT_BASE_SPACING_UNIT;
    const maxColors = moduleCfg.maxRecommendedColors || DEFAULT_MAX_RECOMMENDED_COLORS;
    const maxFontSizes = moduleCfg.maxRecommendedFontSizes || DEFAULT_MAX_RECOMMENDED_FONT_SIZES;
    const maxFontFamilies = moduleCfg.maxRecommendedFontFamilies || DEFAULT_MAX_RECOMMENDED_FONT_FAMILIES;
    const maxRadii = moduleCfg.maxRecommendedRadii || DEFAULT_MAX_RECOMMENDED_RADII;

    if (stats.pagesVisited === 0) {
      this._notChecked(result, `${baseUrl}: ${startPageNotLoaded(stats.start)} — the design system was not checked`, stats.start && stats.start.error);
      return;
    }

    const styleErrors = Array.isArray(stats.styleCollectionErrors) ? stats.styleCollectionErrors : [];
    if (styleErrors.length > 0) {
      result.addCheck('design-system-compliance:style-collection-errors', false, {
        severity: 'warning',
        message: `Style collection failed or timed out on ${styleErrors.length} page(s) crawled at ${baseUrl}`,
        ...splitDiagnostics(styleErrors.slice(0, 20)),
        suggestion: 'Inspect pages that stalled during computed-style evaluation or increase modules.designSystemCompliance.timeout.',
      });
    }

    const colorClusters = this._findColorDuplicateClusters(stats.colors);
    if (colorClusters.length > 0) {
      result.addCheck('design-system-compliance:near-duplicate-colors', false, {
        severity: 'warning',
        message: `${colorClusters.length} group(s) of near-duplicate colors found across ${stats.pagesVisited} page(s) — likely meant to be a single design token`,
        details: colorClusters.slice(0, 20),
        suggestion: 'Consolidate each cluster into one CSS variable / design token.',
      });
    }

    if (stats.colors.size > maxColors) {
      result.addCheck('design-system-compliance:color-count', false, {
        severity: 'warning',
        message: `${stats.colors.size} distinct color values in use across ${stats.pagesVisited} page(s), above the recommended ${maxColors}`,
        suggestion: 'A large, growing color palette usually means colors are being hand-picked per-component instead of drawn from a shared token set.',
      });
    }

    if (stats.fontSizes.size > maxFontSizes) {
      result.addCheck('design-system-compliance:font-size-count', false, {
        severity: 'warning',
        message: `${stats.fontSizes.size} distinct font-size values in use across ${stats.pagesVisited} page(s), above the recommended ${maxFontSizes} — sizes may not be drawn from a type scale`,
        details: Array.from(stats.fontSizes.keys()).sort(),
      });
    }

    if (stats.fontFamilies.size > maxFontFamilies) {
      result.addCheck('design-system-compliance:font-family-count', false, {
        severity: 'warning',
        message: `${stats.fontFamilies.size} distinct font-family values in use across ${stats.pagesVisited} page(s), above the recommended ${maxFontFamilies}`,
        details: Array.from(stats.fontFamilies.keys()),
      });
    }

    if (stats.radii.size > maxRadii) {
      result.addCheck('design-system-compliance:border-radius-count', false, {
        severity: 'info',
        message: `${stats.radii.size} distinct border-radius values in use across ${stats.pagesVisited} page(s), above the recommended ${maxRadii}`,
        details: Array.from(stats.radii.keys()).sort(),
      });
    }

    const offGrid = this._findOffGridSpacing(stats.spacingValues, baseUnit);
    if (offGrid.length > 0) {
      result.addCheck('design-system-compliance:off-grid-spacing', false, {
        severity: 'info',
        message: `${offGrid.length} distinct margin/padding value(s) across ${stats.pagesVisited} page(s) are not multiples of the ${baseUnit}px spacing unit`,
        details: offGrid.slice(0, 30),
        suggestion: `Snap spacing values to the ${baseUnit}px grid, or configure modules.designSystemCompliance.baseSpacingUnit if this site intentionally uses a different unit.`,
      });
    }

    result.addCheck('design-system-compliance:summary', true, {
      severity: 'info',
      message: `${stats.pagesVisited} page(s) crawled at ${baseUrl}: ${stats.colors.size} colors, ${stats.fontSizes.size} font sizes, ${stats.fontFamilies.size} font families, ${stats.radii.size} border-radii, ${offGrid.length} off-grid spacing value(s)`,
    });
  }
}

module.exports = DesignSystemComplianceModule;
