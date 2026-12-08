/**
 * Visual Regression Module — full-page screenshot diffing across deploys.
 *
 * Static analysis (TypeScript errors, lint, security) cannot see what a
 * page actually LOOKS like. A redesign that ships unreviewed, a CSS change
 * that breaks the mobile layout, a component that silently overrides
 * existing styles — none of that trips a syntax check. This module gives
 * GateTest eyes: it screenshots every configured route at desktop (1280px)
 * and mobile (390px) widths, diffs the pixels against a stored baseline,
 * and fails the gate when more than `threshold`% of pixels changed.
 *
 * Baselines are stored on disk (default `.gatetest/visual-baselines/`, or
 * an explicit `baselineDir` for callers who manage baselines outside the
 * scanned project — e.g. an external monitor snapshotting several
 * platforms into a shared directory tree). The first run for a route/
 * viewport pair always creates the baseline (info-level, never blocks).
 * Every run after that compares against it.
 *
 * Where it writes (move 17 review, 2026-10-16: this module wrote its
 * baseline and per-run current/diff PNGs into `<project>/.gatetest/
 * visual-baselines/` whatever `--report-dir` or `--no-artifacts` said):
 *   - default: as above, unchanged;
 *   - `--report-dir OUT`: a NEW baseline and every current/diff PNG go to
 *     `OUT/visual-baselines/`; a committed baseline in the project is still
 *     read first (it is an input, never moved);
 *   - `--no-artifacts`: nothing is written. A route with no baseline is
 *     reported NOT CHECKED, never a silent pass.
 *
 * On a failing diff, an optional Slack notification is sent: a bot-token
 * upload of a baseline|current|diff composite image when `slackBotToken`
 * + `slackChannel` are configured, or a text summary via
 * `slackWebhook` / `SLACK_WEBHOOK_URL` otherwise. Both are best-effort —
 * Slack delivery failures never fail the check itself (Forbidden #15:
 * errors are wrapped and logged, never bubbled to the user).
 *
 * Requires: Playwright (already an approved GateTest dependency — see
 * chaos.js / runtime-errors.js) + pixelmatch/pngjs (pure JS, no native
 * bindings). Gracefully degrades to an info-level skip when either is
 * unavailable or no target URL is configured.
 */

'use strict';

const fs = require('fs');
const { failureDetails } = require('../core/diagnostic');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const https = require('https');
const BaseModule = require('./base-module');
const { compareScreenshots, buildSideBySideComposite } = require('../core/visual-diff-engine');
// Playwright resolution + route slugging live in core/screenshot-capture.js
// (shared with the MCP server's eyes tools) — one implementation, no drift.
const { resolvePlaywright, slugifyRoute } = require('../core/screenshot-capture');
// Visual facts: on a failing diff, map the changed pixel regions back to
// the live DOM (selector + computed styles) so the report says WHAT to
// edit, not just THAT pixels changed.
const { extractDiffRegions, collectVisualFacts, renderFactsDigest } = require('../core/visual-facts');
const { botUserAgent } = require('../core/site-url');
const { resolveVisualStorage, artifactsDisabled } = require('../core/report-paths');
const { guardBrowser } = require('../core/ssrf-guard');
const { launchBrowser } = require('../core/browser-launcher');
const { guardedFetch } = require('../core/guarded-fetch');
const { accessBlock, pageTitle } = require('./live-access');
const { withPageTimeout, DEFAULT_PAGE_CALL_TIMEOUT_MS } = require('../core/playwright-stability');

const DEFAULT_VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'mobile', width: 390, height: 844 },
];

const DEFAULT_THRESHOLD_PERCENT = 5;

// Auto-mask: structural signals a CSS selector CAN match — no per-site
// config required. `maskSelectors` still exists for anything site-specific
// this list doesn't anticipate (e.g. a bespoke "trending now" widget with
// no semantic markup at all).
const DEFAULT_DYNAMIC_CONTENT_SELECTORS = [
  'time',
  '[datetime]',
  '[aria-live]',
  '[data-timestamp]',
  '[class*="timestamp" i]',
  '[class*="live-count" i]',
  '[class*="visitor-count" i]',
  '[class*="online-count" i]',
  '[class*="countdown" i]',
  '[id*="countdown" i]',
];

// Auto-mask: TEXT-CONTENT signals a CSS selector cannot match — relative
// timestamps ("2 minutes ago") and live clocks commonly render through a
// plain <span>/<div> with no distinguishing class or attribute. A false
// "the page changed" diff on every single scan just because a clock ticked
// over is the single most common visual-regression complaint — it trains
// people to ignore the report entirely (Craig's directive: "a false
// positive is worse than a missed issue").
//
// Deliberately does NOT match bare "9:00 AM" / "9:00-5:00" style text —
// that's business hours, meeting times, schedules: extremely common STATIC
// content that would be wrongly hidden (and a real change there — new
// hours — should still show up as a diff). Second-precision (HH:MM:SS) is
// kept because static content essentially never renders down to the
// second; that specifically signals a ticking live clock.
const DYNAMIC_TEXT_PATTERNS = [
  /\b\d+\s*(second|minute|hour|day|week|month|year)s?\s+ago\b/i,
  /\bjust\s+now\b/i,
  /\b\d{1,2}:\d{2}:\d{2}\s*(am|pm)?\b/i,
];
const DEFAULT_WAIT_MS = 1000;
const DEFAULT_PIXEL_THRESHOLD = 0.1;

function safePlatformName(baseUrl) {
  try {
    return new URL(baseUrl).hostname.replace(/^www\./, '');
  } catch {
    return 'unknown-platform';
  }
}

/** Post a Block-Kit text summary to a Slack Incoming Webhook. Best-effort. */
async function postSlackWebhookText(webhookUrl, text, egress = {}) {
  // The webhook comes from the scanned repo's config or the environment: an SSRF vector, so it
  // goes through the one guarded fetch (src/core/guarded-fetch.js) and never follows a redirect.
  try {
    const { response } = await guardedFetch(String(webhookUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(10_000),
    }, { ...egress, follow: false });
    return { ok: response.status >= 200 && response.status < 300 };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** Upload an image to a Slack channel via the bot-token files.upload API. Best-effort. */
function postSlackImageUpload({ token, channel, buffer, filename, title, initialComment }) {
  return new Promise((resolve) => {
    const boundary = `----gatetest${Date.now().toString(16)}`;
    const fields = { channels: channel, filename, title, initial_comment: initialComment };
    const parts = [];
    for (const [key, value] of Object.entries(fields)) {
      if (!value) continue;
      parts.push(
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`),
      );
    }
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`,
      ),
      buffer,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    );
    const body = Buffer.concat(parts);

    const req = https.request(
      {
        hostname: 'slack.com',
        path: '/api/files.upload',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': body.length,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString());
            resolve({ ok: !!parsed.ok, error: parsed.error });
          } catch (e) {
            resolve({ ok: false, error: e.message });
          }
        });
      },
    );
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.write(body);
    req.end();
  });
}

class VisualRegressionModule extends BaseModule {
  constructor() {
    super('visualRegression', 'Visual Regression Screenshot Diffing');
  }

  async run(result, config) {
    const moduleCfg = config.getModuleConfig('visualRegression') || {};
    const baseUrl = process.env.GATETEST_VISUAL_URL || moduleCfg.url || config.get('explorer.url')
      || config.get('liveCrawler.url') || config.get('webUrl') || config.get('wpUrl') || config.get('targetUrl');

    if (!baseUrl) {
      this._notChecked(result, 'No target URL configured (no URL was given) — set GATETEST_VISUAL_URL or modules.visualRegression.url in .gatetest/config.json');
      return;
    }

    const playwright = resolvePlaywright();
    if (!playwright) {
      this._notChecked(result, 'Playwright not available in this environment — visual regression checks skipped. npm install playwright && npx playwright install chromium');
      return;
    }

    const routes = Array.isArray(moduleCfg.routes) && moduleCfg.routes.length ? moduleCfg.routes : ['/'];
    const viewports =
      Array.isArray(moduleCfg.viewports) && moduleCfg.viewports.length ? moduleCfg.viewports : DEFAULT_VIEWPORTS;
    const threshold =
      typeof moduleCfg.threshold === 'number' ? moduleCfg.threshold : DEFAULT_THRESHOLD_PERCENT;
    const waitMs = typeof moduleCfg.waitMs === 'number' ? moduleCfg.waitMs : DEFAULT_WAIT_MS;
    const platform = moduleCfg.platform || safePlatformName(baseUrl);
    const { baselineDir, artifactDir, artifactsOff } = this._resolveStorage(config, moduleCfg);
    const maskSelectors = this._resolveMaskSelectors(moduleCfg);

    let browser;
    try {
      browser = guardBrowser(await launchBrowser(playwright.chromium, { headless: true, timeout: 15000 }), this._isHosted(config));
    } catch (err) {
      this._notChecked(result, 'Browser launch failed — environment likely lacks chromium binaries.', err);
      return;
    }

    try {
      for (const route of routes) {
        for (const viewport of viewports) {
          await this._checkRoute({
            browser,
            baseUrl,
            route,
            viewport,
            platform,
            baselineDir,
            artifactDir,
            artifactsOff,
            threshold,
            waitMs,
            maskSelectors,
            moduleCfg,
            result,
          });
        }
      }
    } finally {
      try {
        await browser.close();
      } catch {
        /* error-ok — teardown of a browser we are discarding; the findings are already recorded */
      }
    }
  }

  // Where baselines are read from and where this run may write (see the
  // header) — report-paths.js resolveVisualStorage, the one definition the
  // get_visual_diff MCP tool reads through as well.
  _resolveStorage(config, moduleCfg) {
    return { ...resolveVisualStorage(config.projectRoot, moduleCfg), artifactsOff: artifactsDisabled(config) };
  }

  // Merges the auto-detected dynamic-content selectors (default ON) with
  // whatever the caller configured in modules.visualRegression.maskSelectors.
  // Pulled out as its own method so the merge behavior is testable without
  // driving a full browser/run() cycle.
  _resolveMaskSelectors(moduleCfg) {
    const userMaskSelectors = Array.isArray(moduleCfg.maskSelectors) ? moduleCfg.maskSelectors : [];
    const autoMaskDynamicContent = moduleCfg.autoMaskDynamicContent !== false;
    return autoMaskDynamicContent
      ? [...DEFAULT_DYNAMIC_CONTENT_SELECTORS, ...userMaskSelectors]
      : userMaskSelectors;
  }

  async _captureScreenshot(browser, baseUrl, route, viewport, waitMs, maskSelectors, autoMaskDynamicContent = true, timeoutMs = DEFAULT_PAGE_CALL_TIMEOUT_MS) {
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      userAgent: botUserAgent('VisualRegression'),
    });
    const page = await context.newPage();
    try {
      const url = new URL(route, baseUrl).toString();
      let response;
      try {
        response = await page.goto(url, { waitUntil: 'networkidle', timeout: 20000 });
      } catch {
        response = await page.goto(url, { waitUntil: 'load', timeout: 20000 });
      }
      const blocked = response ? accessBlock({
        status: response.status(),
        headers: typeof response.headers === 'function' ? response.headers() : {},
        title: await pageTitle(page),
      }) : null;
      if (blocked) {
        const refused = new Error(blocked);
        refused.refused = true;
        throw refused;
      }
      if (maskSelectors.length) {
        const css = maskSelectors.map((sel) => `${sel}{visibility:hidden !important;}`).join('\n');
        await page.addStyleTag({ content: css }).catch(() => {}); // error-ok: best-effort screenshot/cleanup; comparison already recorded the result
      }
      if (autoMaskDynamicContent) {
        await this._maskDynamicTextContent(page, timeoutMs).catch(() => {}); // error-ok: best-effort screenshot/cleanup; comparison already recorded the result
      }
      await page.waitForTimeout(waitMs);
      const shotOpts = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? { fullPage: true, timeout: timeoutMs } : { fullPage: true };
      return await withPageTimeout(() => page.screenshot(shotOpts), timeoutMs, 'visualRegression:page.screenshot');
    } finally {
      await page.close().catch(() => {}); // error-ok: best-effort screenshot/cleanup; comparison already recorded the result
      await context.close().catch(() => {}); // error-ok: best-effort screenshot/cleanup; comparison already recorded the result
    }
  }

  // CSS selectors (DEFAULT_DYNAMIC_CONTENT_SELECTORS) catch structural
  // signals; this catches TEXT that reads like a relative timestamp or a
  // ticking clock with no distinguishing class/attribute at all — a raw
  // <span>2 minutes ago</span> a template dropped in with no markup hint.
  // Only LEAF elements (no element children) are tested so a single
  // matching word deep inside a large content block doesn't hide the
  // whole block.
  async _maskDynamicTextContent(page, timeoutMs = DEFAULT_PAGE_CALL_TIMEOUT_MS) {
    await withPageTimeout(() => page.evaluate((patternSources) => {
      const patterns = patternSources.map((p) => new RegExp(p, 'i'));
      const leaves = Array.from(document.querySelectorAll('body *')).filter(
        (el) => el.children.length === 0 && el.textContent && el.textContent.trim().length > 0
      );
      for (const el of leaves) {
        const text = el.textContent.trim();
        if (patterns.some((re) => re.test(text))) {
          el.style.visibility = 'hidden';
        }
      }
    }, DYNAMIC_TEXT_PATTERNS.map((re) => re.source)), timeoutMs, 'visualRegression:maskDynamicTextContent');
  }

  async _checkRoute({ browser, baseUrl, route, viewport, platform, baselineDir, artifactDir = baselineDir, artifactsOff = false, threshold, waitMs, maskSelectors, moduleCfg, result }) {
    const checkName = `visual-regression:${platform}:${viewport.name}:${route}`;
    const slug = slugifyRoute(route);
    const baselinePath = path.join(baselineDir, platform, viewport.name, `${slug}.png`);
    const relBaselinePath = repoRelative(process.cwd(), baselinePath);
    // Every file this run writes lives under here (the baseline's own dir
    // by default; under the --report-dir when one was named).
    const outDir = path.join(artifactDir, platform, viewport.name);
    const candidatePath = path.join(outDir, `${slug}.png`);
    const comparePath = [baselinePath, candidatePath].find((p) => fs.existsSync(p));

    const pageTimeoutMs = moduleCfg.timeoutMs !== undefined ? moduleCfg.timeoutMs
      : (moduleCfg.timeout !== undefined ? moduleCfg.timeout : DEFAULT_PAGE_CALL_TIMEOUT_MS);
    let currentBuffer;
    try {
      currentBuffer = await this._captureScreenshot(
        browser, baseUrl, route, viewport, waitMs, maskSelectors, moduleCfg.autoMaskDynamicContent !== false, pageTimeoutMs
      );
    } catch (err) {
      if (err && err.refused) {
        // Refused by bot protection: nothing was compared, and it says nothing about the page.
        // a refusal's text is the engine's own sentence (accessBlock), not an exception's
        this._notChecked(result, `Could not capture screenshot for ${route} (${viewport.name}): ${err.message}`);
        return;
      }
      result.addCheck(checkName, false, {
        severity: 'warning',
        ...failureDetails(`Could not capture screenshot for ${route} (${viewport.name}).`, err),
      });
      return;
    }

    if (!comparePath || moduleCfg.updateBaseline) {
      this._writeBaseline({ checkName, route, viewport, currentBuffer, baselinePath, candidatePath, relBaselinePath, artifactsOff, update: Boolean(moduleCfg.updateBaseline), result });
      return;
    }

    const baselineBuffer = fs.readFileSync(comparePath);
    let diff;
    try {
      diff = compareScreenshots(baselineBuffer, currentBuffer, { pixelThreshold: DEFAULT_PIXEL_THRESHOLD });
    } catch (err) {
      result.addCheck(checkName, false, {
        severity: 'warning',
        ...failureDetails(`Could not compare the screenshot for ${route} (${viewport.name}).`, err),
      });
      return;
    }

    // Per-run evidence PNGs are artifacts: they follow --report-dir and are
    // not written at all under --no-artifacts.
    let currentPath;
    let diffPath;
    if (!artifactsOff) {
      currentPath = path.join(outDir, 'current', `${slug}.png`);
      diffPath = path.join(outDir, 'diff', `${slug}.png`);
      fs.mkdirSync(path.dirname(currentPath), { recursive: true });
      fs.mkdirSync(path.dirname(diffPath), { recursive: true });
      fs.writeFileSync(currentPath, currentBuffer);
      fs.writeFileSync(diffPath, diff.diffPngBuffer);
    }

    const passed = diff.diffPercent <= threshold;
    const pct = diff.diffPercent.toFixed(2);

    // Visual facts — on a failing diff, cluster the changed pixels into
    // regions and hit-test them in the live page: which element, what
    // selector, what computed styles. Best-effort: a facts failure never
    // changes the check verdict (Forbidden #15). Opt out with
    // modules.visualRegression.collectFacts = false.
    let visualFacts = null;
    let factsDigest = '';
    if (!passed && moduleCfg.collectFacts !== false) {
      try {
        const regions = extractDiffRegions(diff.diffPngBuffer);
        if (regions.length > 0) {
          visualFacts = await this._collectFactsFromLivePage({ browser, baseUrl, route, viewport, regions, timeoutMs: pageTimeoutMs });
          factsDigest = renderFactsDigest(visualFacts);
        }
      } catch { /* error-ok — facts are additive — never block the diff report */ }
    }

    result.addCheck(checkName, passed, {
      severity: passed ? 'info' : 'error',
      message: passed
        ? `Visual diff ${pct}% within ${threshold}% threshold on ${route} (${viewport.name})`
        : `Visual regression: ${pct}% of pixels changed on ${route} (${viewport.name}) — exceeds ${threshold}% threshold${diff.dimensionMismatch ? ' (page dimensions also changed)' : ''}${factsDigest ? `\n${factsDigest}` : ''}`,
      file: relBaselinePath,
      diffPercent: diff.diffPercent,
      baselineFile: comparePath,
      currentFile: currentPath,
      diffFile: diffPath,
      visualFacts: visualFacts || undefined,
      suggestion: passed
        ? undefined
        : 'Review the diff image. If this change is an intentional redesign, re-run with modules.visualRegression.updateBaseline=true to accept the new baseline.',
    });

    if (!passed) {
      await this._notifySlack({ platform, route, viewport, diffPercent: diff.diffPercent, threshold, baselineBuffer, currentBuffer, diffBuffer: diff.diffPngBuffer, moduleCfg }).catch(() => {}); // error-ok: best-effort screenshot/cleanup; comparison already recorded the result
    }
  }

  // First run (or updateBaseline) for a route/viewport. The new baseline goes
  // to `candidatePath`: the committed location by default, the --report-dir
  // when one was named. Under --no-artifacts nothing is written and the
  // route is NOT CHECKED, because there was nothing to compare against.
  _writeBaseline({ checkName, route, viewport, currentBuffer, baselinePath, candidatePath, relBaselinePath, artifactsOff, update, result }) {
    if (artifactsOff) {
      result.addCheck(checkName, false, {
        severity: 'info',
        notChecked: true,
        message: update
          ? `Not checked: a baseline update was asked for on ${route} (${viewport.name}), but --no-artifacts is on, so nothing was written`
          : `Not checked: ${route} (${viewport.name}) has no baseline to compare against, and --no-artifacts is on, so none was written`,
        file: relBaselinePath,
        suggestion: `Commit a baseline at ${relBaselinePath}, or run once without --no-artifacts to create one.`,
      });
      return;
    }
    fs.mkdirSync(path.dirname(candidatePath), { recursive: true });
    fs.writeFileSync(candidatePath, currentBuffer);
    const elsewhere = candidatePath !== baselinePath;
    result.addCheck(checkName, true, {
      severity: 'info',
      message: `Baseline ${update ? 'updated' : 'created'} for ${route} (${viewport.name})${elsewhere ? ` in the report dir (${candidatePath}); copy it to ${relBaselinePath} to commit it` : ''}`,
      file: relBaselinePath,
      baselineFile: candidatePath,
    });
  }

  // Re-open the route in a fresh page and run the in-page harvester for
  // each diff region. Separate from _captureScreenshot because facts need
  // a LIVE page (elementFromPoint), not a buffer.
  async _collectFactsFromLivePage({ browser, baseUrl, route, viewport, regions, timeoutMs = DEFAULT_PAGE_CALL_TIMEOUT_MS }) {
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      userAgent: botUserAgent('VisualFacts'),
    });
    const page = await context.newPage();
    try {
      const url = new URL(route, baseUrl).toString();
      try {
        await page.goto(url, { waitUntil: 'networkidle', timeout: 20000 });
      } catch {
        await page.goto(url, { waitUntil: 'load', timeout: 20000 });
      }
      return await collectVisualFacts(page, regions, { timeoutMs });
    } finally {
      await page.close().catch(() => {}); // error-ok: best-effort screenshot/cleanup; comparison already recorded the result
      await context.close().catch(() => {}); // error-ok: best-effort screenshot/cleanup; comparison already recorded the result
    }
  }

  async _notifySlack({ platform, route, viewport, diffPercent, threshold, baselineBuffer, currentBuffer, diffBuffer, moduleCfg }) {
    const webhook = moduleCfg.slackWebhook || process.env.SLACK_WEBHOOK_URL;
    const botToken = moduleCfg.slackBotToken || process.env.SLACK_BOT_TOKEN;
    const channel = moduleCfg.slackChannel || process.env.SLACK_CHANNEL;
    if (!webhook && !botToken) return;

    const pct = diffPercent.toFixed(1);
    const summary = `:warning: Visual regression on *${platform}* — \`${route}\` (${viewport.name}): ${pct}% of pixels changed (threshold ${threshold}%).`;

    if (botToken && channel) {
      let composite;
      try {
        composite = buildSideBySideComposite(baselineBuffer, currentBuffer, diffBuffer);
      } catch {
        composite = null;
      }
      if (composite) {
        const upload = await postSlackImageUpload({
          token: botToken,
          channel,
          buffer: composite,
          filename: `${platform}-${slugifyRoute(route)}-${viewport.name}-diff.png`,
          title: `${platform} ${route} (${viewport.name}) — ${pct}% changed`,
          initialComment: summary,
        });
        if (upload.ok) return;
      }
    }

    if (webhook) {
      await postSlackWebhookText(webhook, summary, this._egress());
    }
  }
}

module.exports = VisualRegressionModule;
