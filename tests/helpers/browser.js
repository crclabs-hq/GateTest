'use strict';
/**
 * The one place a real-browser test decides between SKIP and FAIL when
 * Chromium cannot run (Doctrine #4: one definition).
 *
 * Why it exists: measured 2026-10-25, the Gluecron merge gate installed no
 * browser, so every real-browser test skipped there and nothing said why —
 * run 453 reported `# skipped 5`, the same tree with a browser `# skipped 2`.
 * Engine features shipped with their browser coverage silently unmeasured.
 *
 * The rule:
 *   - GATETEST_REQUIRE_BROWSER=1 (the CI workflows set it, after installing
 *     Chromium with scripts/ops/playwright-chromium.sh): a browser test that
 *     cannot launch FAILS, with the reason.
 *   - unset, empty or 0 (a laptop without Chromium): it SKIPS, with the
 *     reason, and scripts/run-tests.js lists every skip under its totals.
 *   - any other value is a typo that would silently mean "skip", so it
 *     throws.
 *
 * Usage:
 *   const { loadPlaywright, browserUnavailable } = require('./helpers/browser');
 *   const pw = loadPlaywright();
 *   if (!browser) return browserUnavailable(t, launchError);
 */

const path = require('node:path');

const REQUIRE_ENV = 'GATETEST_REQUIRE_BROWSER';

/** True when this run must exercise the real browser. */
function browserRequired(env = process.env) {
  const v = env[REQUIRE_ENV];
  if (v === undefined || v === '' || v === '0') return false;
  if (v === '1') return true;
  throw new Error(`${REQUIRE_ENV} must be 1 (browser tests must run) or 0/unset (they may skip), got ${JSON.stringify(v)}`);
}

/**
 * Playwright as the engine resolves it: the root's, else website/'s (the
 * root package has none; website/ carries @playwright/test). Returns
 * { playwright, reason } — playwright is null when neither resolves.
 */
function loadPlaywright() {
  try {
    return { playwright: require('playwright'), reason: null };
  } catch { /* error-ok — not installed at the root; website/ is tried next */ }
  try {
    const resolved = require.resolve('playwright', { paths: [path.join(__dirname, '..', '..', 'website')] });
    return { playwright: require(resolved), reason: null };
  } catch (err) {
    return { playwright: null, reason: `playwright is not resolvable from the root or website/ (${String(err && err.message).split('\n')[0]})` };
  }
}

/** The message a required browser fails with — exported for the tests. */
function requiredMessage(reason) {
  return `${REQUIRE_ENV}=1 but the real browser could not run: ${reason}. ` +
    'This run must exercise Chromium, not skip it — check the Chromium install step ' +
    '(bash scripts/ops/playwright-chromium.sh install && … probe) and PLAYWRIGHT_BROWSERS_PATH.';
}

/**
 * Call from inside a test when the browser is not available. Skips with the
 * reason, or throws when the browser is required.
 */
function browserUnavailable(t, reason, env = process.env) {
  const why = reason || 'no reason recorded';
  if (browserRequired(env)) throw new Error(requiredMessage(why));
  t.skip(`no browser: ${why}`);
}

module.exports = { REQUIRE_ENV, browserRequired, loadPlaywright, browserUnavailable, requiredMessage };
