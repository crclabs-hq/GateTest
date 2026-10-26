// mobileRendering: text cut off at the right edge with NO sideways scroll
// (a container's overflow hides it). Tallrig /about at 375px, 2026-10-03:
// "vendors" clipped, scrollWidth == viewport, so the scroll-only check passed.
// Run in a real browser. Without one the tests skip with the reason — or FAIL
// under GATETEST_REQUIRE_BROWSER=1, as CI runs them (tests/helpers/browser.js).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { findClippedText } = require('../src/core/clipped-text');
const { useProcessTempDir } = require('./helpers/tmp-dir');
const { loadPlaywright, browserUnavailable } = require('./helpers/browser');

const { playwright, reason: loadError } = loadPlaywright();

let browser;
let page;
let unavailable = loadError;

// A launch that fails or times out (a loaded CI runner, run 451) leaves
// Playwright's playwright-artifacts-* / playwright_chromiumdev_profile-* dirs
// with no browser to close — so the launch happens in a temp dir this file owns.
before(async () => {
  if (!playwright) return;
  useProcessTempDir('gt-clipped-pw-');
  try {
    browser = await playwright.chromium.launch();
  } catch (err) {
    browser = null;
    unavailable = `chromium.launch failed: ${String(err && err.message).split('\n')[0]}`;
    return;
  }
  page = await browser.newPage({ viewport: { width: 375, height: 800 } });
});
after(async () => { if (browser) await browser.close(); });

async function clipped(bodyHtml) {
  if (!browser) return null;
  await page.setContent(`<!doctype html><html><head><style>html,body{margin:0;overflow-x:hidden}</style></head><body>${bodyHtml}</body></html>`);
  return page.evaluate(findClippedText, 375);
}

describe('clipped text at 375px', () => {
  it('fires: a hero line that runs past the edge inside an overflow-hidden wrapper (Tallrig /about)', async (t) => {
    const r = await clipped('<div style="overflow:hidden"><p style="width:420px;font-size:20px">We believe developers should not have to assemble their stack from a dozen vendors</p></div>');
    if (r === null) return browserUnavailable(t, unavailable);
    assert.strictEqual(r.length, 1, JSON.stringify(r));
    assert.strictEqual(r[0].tag, 'p');
  });

  it('quiet: text that fits, a code block in a scroll container, an off-canvas menu, sr-only text, deliberate ellipsis', async (t) => {
    const r = await clipped([
      '<p>Short line that wraps fine within the viewport width.</p>',
      '<div style="overflow-x:auto"><pre style="width:900px;margin:0">npm install @gatetest/cli --save-dev && npx gatetest --suite full</pre></div>',
      '<nav style="position:fixed;top:0;left:375px;width:300px">Menu item one</nav>',
      '<span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)">Skip to content</span>',
      '<p style="width:420px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">A long title the author chose to truncate with an ellipsis</p>',
    ].join(''));
    if (r === null) return browserUnavailable(t, unavailable);
    assert.deepStrictEqual(r, []);
  });
});
