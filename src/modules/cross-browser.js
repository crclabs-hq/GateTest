/**
 * Cross-Browser Module — runs the same page load across Chromium,
 * Firefox, and WebKit and diffs the results. Every other Playwright-
 * backed module in this spec (runtimeErrors, interactiveElements,
 * performanceBudget, ...) only ever launches Chromium — this is the
 * one module whose entire job is checking whether the OTHER two real
 * rendering engines behave the same way.
 *
 * Per engine: navigation success/status, uncaught page errors, console
 * errors, and a viewport screenshot. Chromium is the reference engine
 * (most-used, most-tested by every other module); Firefox and WebKit
 * are diffed AGAINST it:
 *
 *   - An engine that fails to load a page Chromium loads fine is an
 *     error-severity finding — a real "broken in Safari/Firefox" bug.
 *   - A page error / console error that fires in one engine but not
 *     the others is an error-severity finding — an engine-specific JS
 *     bug (a Chromium-only API used without a check, for example).
 *   - A screenshot pixel-diff against Chromium above a (deliberately
 *     generous — different engines render fonts/anti-aliasing
 *     differently even on an IDENTICAL page) threshold is a warning,
 *     not an error: it flags "go look at this," it doesn't claim the
 *     page is broken.
 *
 * Known, honest limitation: Firefox/WebKit require their own Playwright
 * browser binaries (`npx playwright install firefox webkit`) AND, on
 * Linux, OS-level shared libraries Playwright's installer does not
 * provide (gtk4, flite, libavif, ...). An engine that can't launch is
 * reported as an info-level skip for THAT ENGINE ONLY — never a
 * blocking error, and never silently treated as "browser behaves fine."
 * This mirrors the graceful-skip pattern every sibling module already
 * uses when Chromium itself isn't available.
 *
 * Second known, honest limitation, found during this module's own
 * real-site proof against the platform homepage (then Vapron): "engine-specific error" comparison
 * is exact-text matching between engines, not fingerprint-normalized
 * (unlike `consoleErrors`' cross-PAGE dedup within a single engine).
 * Different browser vendors format the SAME underlying error in
 * completely different templates — Chromium's CSP violation message
 * and Firefox's CSP violation message for the identical blocked
 * stylesheet share no common substring — so no cheap text
 * normalization can safely unify them without risking false negatives
 * (silently treating two genuinely different bugs as "the same").
 * `engine-specific-errors` findings should be read as "this engine
 * reported something the reference engine didn't," which sometimes
 * means a real engine-only bug and sometimes means the same underlying
 * issue phrased differently — a human (or `consoleErrors`, which
 * already caught this exact CSP bug independently, single-engine, in
 * its own real-repo proof) should confirm which.
 *
 * Requires: Playwright (already an approved GateTest dependency) +
 * the pure-JS pixelmatch/pngjs diff engine already used by
 * `visualRegression` (reused via `core/visual-diff-engine.js`, not
 * duplicated).
 */

'use strict';

const { failureDetails } = require('../core/diagnostic');
const BaseModule = require('./base-module');
const { compareScreenshots } = require('../core/visual-diff-engine');
const { botUserAgent } = require('../core/site-url');
const { guardBrowser } = require('../core/ssrf-guard');
const { launchBrowser, resolvePlaywright } = require('../core/browser-launcher');
const { stableGoto, installThirdPartyStubs, withPageTimeout, DEFAULT_PAGE_CALL_TIMEOUT_MS } = require('../core/playwright-stability');
const { accessBlock, pageTitle } = require('./live-access');

const ENGINES = ['chromium', 'firefox', 'webkit'];
const REFERENCE_ENGINE = 'chromium';
const DEFAULT_DIFF_THRESHOLD_PERCENT = 25; // generous — cross-engine font/AA differences are expected
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

/** First line of an error string, capped so a finding's `message` carries
 *  real evidence without dumping a full multi-KB Playwright stack trace
 *  into a customer-facing report (`details` still keeps the full text). */
function firstLine(text) {
  const s = typeof text === 'string' ? text : String(text || '');
  return s.split(/\r?\n/)[0].slice(0, 300);
}

class CrossBrowserModule extends BaseModule {
  constructor() {
    super('crossBrowser', 'Cross-Browser — diffs page load, runtime errors, and rendering across Chromium/Firefox/WebKit');
  }

  async run(result, config) {
    const moduleCfg = config.getModuleConfig('crossBrowser') || {};
    const baseUrl =
      process.env.GATETEST_CROSS_BROWSER_URL ||
      moduleCfg.url ||
      config.get('explorer.url') ||
      config.get('liveCrawler.url') ||
      config.get('webUrl') ||
      config.get('wpUrl') ||
      config.get('targetUrl');

    if (!baseUrl) {
      // Issue #658 item 3: nothing to compare is "not checked", never a
      // silent pass and never a failure — Doctrine #1's three-state rule.
      this._notChecked(result, 'No target URL configured — set GATETEST_CROSS_BROWSER_URL or modules.crossBrowser.url in .gatetest/config.json');
      return;
    }

    const playwright = resolvePlaywright();
    if (!playwright) {
      this._notChecked(result, 'Playwright not available in this environment — cross-browser checks skipped. Install with: npm install playwright && npx playwright install chromium firefox webkit');
      return;
    }

    const engineResults = {};
    for (const engine of ENGINES) {
      engineResults[engine] = await this._captureEngine(playwright, engine, baseUrl, moduleCfg, this._isHosted(config));
    }

    this._report(result, engineResults, baseUrl, moduleCfg);
  }

  async _captureEngine(playwright, engine, url, moduleCfg = {}, hosted) {
    const rawTimeout = moduleCfg.timeout ?? moduleCfg.timeoutMs;
    const timeout = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? rawTimeout
      : 20000;
    const evalTimeoutMs = Math.min(timeout, DEFAULT_PAGE_CALL_TIMEOUT_MS);
    const retries = Number.isFinite(moduleCfg.retries) && moduleCfg.retries >= 1 ? Math.floor(moduleCfg.retries) : 2;
    const backoffMs = Number.isFinite(moduleCfg.backoffMs) && moduleCfg.backoffMs >= 0 ? moduleCfg.backoffMs : 250;
    const waitUntil = typeof moduleCfg.waitUntil === 'string' && moduleCfg.waitUntil ? moduleCfg.waitUntil : 'domcontentloaded';

    let browser;
    try {
      browser = guardBrowser(await launchBrowser(playwright[engine], { headless: true, timeout: 15000 }), hosted);
    } catch (err) {
      return { launched: false, skipReason: err && err.message ? err.message.split(/\r?\n/)[0] : String(err) };
    }

    // Issue #658 item 3: a finding claiming "fails in Firefox" needs the
    // engine version attached as evidence, alongside the error text — a
    // customer has no way to reproduce or verify a bare claim otherwise.
    let version = null;
    try {
      version = browser.version();
    } catch { /* error-ok — version() is best-effort evidence, never blocks the probe */ }

    let context = null;
    try {
      context = await browser.newContext({
        viewport: DEFAULT_VIEWPORT,
        userAgent: botUserAgent(`CrossBrowser/${engine}`),
      });
      const page = await context.newPage();
      if (moduleCfg.stubThirdParty !== false) {
        await installThirdPartyStubs(page, { targetUrl: url });
      }

      const pageErrors = [];
      const consoleErrors = [];
      page.on('pageerror', (err) => pageErrors.push(err && err.message ? err.message : String(err)));
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });

      let status = null;
      let refused = null;
      let navigationFailure = null;
      try {
        const resp = await stableGoto(page, url, {
          timeout,
          budgetMs: timeout,
          retries,
          backoffMs,
          waitUntil,
          onRetry: () => {
            pageErrors.length = 0;
            consoleErrors.length = 0;
          },
        });
        status = resp ? resp.status() : null;
        const headers = resp && typeof resp.headers === 'function' ? resp.headers() : {};
        const title = resp
          ? await withPageTimeout(() => pageTitle(page), evalTimeoutMs, `cross-browser.${engine}.page-title`)
            .catch(() => '') // error-ok: title is only a hint for challenge-page detection
          : '';
        refused = resp ? accessBlock({ status, headers, title }) : null;
      } catch (err) {
        navigationFailure = err && err.message ? err.message : String(err);
      }

      let screenshotBuffer = null;
      let screenshotTimedOut = false;
      if (!navigationFailure && !refused) {
        try {
          screenshotBuffer = await withPageTimeout(
            () => page.screenshot({ fullPage: false }),
            evalTimeoutMs,
            `cross-browser.${engine}.screenshot`,
          );
        } catch (err) {
          screenshotBuffer = null;
          if (err && err.code === 'PAGE_CALL_TIMEOUT') screenshotTimedOut = true;
        }
      }

      return { launched: true, version, navigationFailure, status, refused, pageErrors, consoleErrors, screenshotBuffer, screenshotTimedOut };
    } finally {
      try {
        if (context && typeof context.close === 'function') await context.close();
      } catch {
        /* error-ok — teardown of a context we are discarding; findings are already recorded */
      }
      try {
        if (browser && typeof browser.close === 'function') await browser.close();
      } catch {
        /* error-ok — teardown of a browser we are discarding; findings are already recorded */
      }
    }
  }

  _report(result, engineResults, baseUrl, moduleCfg) {
    const threshold = typeof moduleCfg.diffThresholdPercent === 'number' ? moduleCfg.diffThresholdPercent : DEFAULT_DIFF_THRESHOLD_PERCENT;

    const skipped = ENGINES.filter((e) => !engineResults[e].launched);
    if (skipped.length > 0) {
      result.addCheck('cross-browser:engines-skipped', true, {
        severity: 'info',
        ...failureDetails(`${skipped.length} engine(s) could not be launched and were skipped: ${skipped.join(', ')}`, skipped.map((e) => `${e}: ${engineResults[e].skipReason}`).join('; ')),
        suggestion: 'Install missing browser binaries/host dependencies to enable full cross-browser coverage: npx playwright install-deps && npx playwright install firefox webkit',
      });
    }

    const launched = ENGINES.filter((e) => engineResults[e].launched);
    if (launched.length === 0) {
      // Issue #658 item 3: no engine binary was actually available — this
      // is not-checked, never a failure (and never a silent pass either).
      this._notChecked(result, 'No browser engine could be launched — cross-browser comparison skipped entirely.', ENGINES.map((e) => `${e}: ${engineResults[e].skipReason}`).join('; '));
      return;
    }

    const reference = engineResults[REFERENCE_ENGINE];
    if (!reference.launched) {
      this._notChecked(result, `Reference engine (${REFERENCE_ENGINE}) could not be launched — comparison requires it.`, reference.skipReason);
      return;
    }
    if (reference.refused) {
      this._notChecked(result, `${baseUrl}: ${reference.refused} — cross-browser comparison was not performed`);
      return;
    }
    if (reference.navigationFailure) {
      this._notChecked(result, `Reference engine (${REFERENCE_ENGINE}) could not load ${baseUrl} — cross-browser comparison was not performed.`, reference.navigationFailure);
      return;
    }

    const refusedSecondary = launched.filter((e) => e !== REFERENCE_ENGINE && engineResults[e].refused);
    const testedEngines = launched.filter((e) => !engineResults[e].refused);
    if (refusedSecondary.length > 0 && testedEngines.length < 2) {
      const reasons = refusedSecondary.map((e) => `${e}: ${engineResults[e].refused}`).join('; ');
      this._notChecked(result, `${baseUrl}: secondary engine(s) refused (${reasons}) — no cross-browser comparison was performed`);
      return;
    }
    if (refusedSecondary.length > 0) {
      result.addCheck('cross-browser:engines-refused', false, {
        severity: 'warning',
        message: `${refusedSecondary.length} secondary engine(s) refused at ${baseUrl} (${refusedSecondary.map((e) => `${e}: ${engineResults[e].refused}`).join('; ')})`,
        details: refusedSecondary.map((e) => ({ engine: e, reason: engineResults[e].refused })),
      });
    }

    // Navigation-failure diffs: an engine that fails where Chromium succeeded.
    // Only ever drawn from `testedEngines` — an engine whose binary never started
    // or was refused by bot protection can't reach here.
    const brokenEngines = testedEngines.filter((e) => e !== REFERENCE_ENGINE && engineResults[e].navigationFailure);
    if (brokenEngines.length > 0) {
      // Issue #658 item 3: attach the runtime error text and engine version
      // to the finding itself (`message`, what the customer-facing report
      // actually renders) — not just `details`, which the web-scan finding
      // translators never surface. "Fails in Firefox" with no evidence a
      // customer can verify is not an actionable finding.
      const evidence = brokenEngines
        .map((e) => `${e} v${engineResults[e].version || 'unknown'}: ${firstLine(engineResults[e].navigationFailure)}`)
        .join('; ');
      result.addCheck('cross-browser:navigation-broken', false, {
        severity: 'error',
        ...failureDetails(`${baseUrl} fails to load in ${brokenEngines.map((e) => `${e} v${engineResults[e].version || 'unknown'}`).join(', ')} but loads fine in ${REFERENCE_ENGINE} (v${reference.version || 'unknown'}).`, evidence),
        details: brokenEngines.map((e) => ({ engine: e, engineVersion: engineResults[e].version || null })),
      });
    }

    // Engine-specific runtime errors: fired in one engine, not in Chromium.
    const engineSpecificErrors = [];
    for (const engine of testedEngines) {
      if (engine === REFERENCE_ENGINE) continue;
      const er = engineResults[engine];
      if (er.navigationFailure) continue;
      const referenceMessages = new Set([...(reference.pageErrors || []), ...(reference.consoleErrors || [])]);
      const unique = [...(er.pageErrors || []), ...(er.consoleErrors || [])].filter((msg) => !referenceMessages.has(msg));
      if (unique.length > 0) {
        engineSpecificErrors.push({ engine, engineVersion: er.version || null, errors: unique.slice(0, 10) });
      }
    }
    if (engineSpecificErrors.length > 0) {
      // Same rule: the actual error text and engine version go in `message`.
      const evidence = engineSpecificErrors
        .map((e) => `${e.engine} v${e.engineVersion || 'unknown'}: ${firstLine(e.errors[0])}${e.errors.length > 1 ? ` (+${e.errors.length - 1} more)` : ''}`)
        .join('; ');
      result.addCheck('cross-browser:engine-specific-errors', false, {
        severity: 'error',
        message: `Runtime/console errors unique to a non-reference engine (not seen in ${REFERENCE_ENGINE}) at ${baseUrl}. Evidence: ${evidence}`,
        details: engineSpecificErrors,
        suggestion: 'Check for engine-specific APIs (Chromium-only features used without a feature check) or CSS the other engine parses differently.',
      });
    }

    const timedOutScreenshots = testedEngines.filter((e) => engineResults[e].screenshotTimedOut);
    const comparableEngines = testedEngines.filter((e) => e !== REFERENCE_ENGINE && !engineResults[e].navigationFailure && !engineResults[e].screenshotTimedOut);
    if (timedOutScreenshots.length > 0) {
      const evidence = timedOutScreenshots.map((e) => `${e} v${engineResults[e].version || 'unknown'}`).join(', ');
      result.addCheck('cross-browser:screenshot-timeout', false, {
        severity: 'warning',
        message: `Screenshot capture timed out on ${timedOutScreenshots.length} engine(s) (${evidence}) at ${baseUrl} — visual diff skipped for timed-out engine(s)`,
        details: timedOutScreenshots.map((e) => ({ engine: e, engineVersion: engineResults[e].version || null })),
        suggestion: 'Investigate slow paint/animation or increase modules.crossBrowser.timeout.',
      });
      if (reference.screenshotTimedOut || comparableEngines.length === 0) {
        this._notChecked(result, `${baseUrl}: screenshot capture timed out on ${timedOutScreenshots.join(', ')} — visual comparison was not performed`);
        return;
      }
    }

    // Rendering diffs: pixel-diff each non-reference engine's screenshot vs Chromium's.
    const renderDiffs = [];
    for (const engine of comparableEngines) {
      const er = engineResults[engine];
      if (!er.screenshotBuffer || !reference.screenshotBuffer) continue;
      let diff;
      try {
        diff = compareScreenshots(reference.screenshotBuffer, er.screenshotBuffer);
      } catch {
        continue;
      }
      if (diff.diffPercent > threshold) {
        renderDiffs.push({ engine, engineVersion: er.version || null, diffPercent: Number(diff.diffPercent.toFixed(2)), dimensionMismatch: diff.dimensionMismatch });
      }
    }
    if (renderDiffs.length > 0) {
      const evidence = renderDiffs
        .map((d) => `${d.engine} v${d.engineVersion || 'unknown'}: ${d.diffPercent}% pixel diff${d.dimensionMismatch ? ' (dimension mismatch)' : ''}`)
        .join('; ');
      result.addCheck('cross-browser:rendering-diff', false, {
        severity: 'warning',
        message: `${renderDiffs.length} engine(s) render ${baseUrl} visibly differently from ${REFERENCE_ENGINE} (v${reference.version || 'unknown'}, above ${threshold}% pixel diff). Evidence: ${evidence}`,
        details: renderDiffs,
        suggestion: 'Some diff between engines is expected (font rendering/anti-aliasing) — review the flagged engine(s) for actual layout breakage, not just visual noise.',
      });
    }

    const fullyTested = testedEngines.filter((e) => !engineResults[e].screenshotTimedOut);
    const timeoutNote = timedOutScreenshots.length > 0 ? `, ${timedOutScreenshots.length} screenshot timeout(s)` : '';
    result.addCheck('cross-browser:summary', true, {
      severity: 'info',
      message: `${baseUrl}: ${fullyTested.length}/${ENGINES.length} engine(s) tested (${fullyTested.join(', ')}), ${brokenEngines.length} navigation break(s), ${engineSpecificErrors.length} engine-specific error set(s), ${renderDiffs.length} rendering diff(s) above threshold${timeoutNote}`,
    });
  }
}

module.exports = CrossBrowserModule;
