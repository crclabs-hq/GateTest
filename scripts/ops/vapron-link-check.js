const path = require('path');
const { chromium } = require(path.join(__dirname, '../../website/node_modules/playwright'));
// The platform site comes from ONE definition (rename in progress).
const { PLATFORM_SITE_URL, PLATFORM_HOST } = require(path.join(__dirname, '../../website/app/lib/platform-config'));
const { withCallTimeout } = require('../lib/playwright-call-timeout');

const NAV_TIMEOUT_MS = 30000;
const LINK_NAV_TIMEOUT_MS = 15000;
const EVAL_TIMEOUT_MS = 15000;

(async () => {
  const browser = await chromium.launch();
  const issues = { critical: [], warning: [], info: [] };
  let links = [];
  let buttons = [];
  let navLinks = [];

  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(EVAL_TIMEOUT_MS);

    console.log(`Checking ${PLATFORM_HOST} for broken buttons and links...\n`);

    await page.goto(PLATFORM_SITE_URL, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });

    // ── Links ──────────────────────────────────────────────────────────────────
    links = await withCallTimeout(
      page.locator('a').evaluateAll(els => els.map(el => ({
        text: el.innerText?.trim().slice(0, 60) || '[no text]',
        href: el.getAttribute('href'),
        visible: el.offsetParent !== null,
      }))),
      EVAL_TIMEOUT_MS,
      'evaluateAll links',
    );

    for (const link of links) {
      if (!link.href || link.href === '#' || link.href === '') {
        issues.critical.push(`LINK missing href: "${link.text}"`);
      } else if (link.href.startsWith('javascript:')) {
        issues.warning.push(`LINK uses javascript: href: "${link.text}"`);
      } else if (link.href === `${PLATFORM_SITE_URL}/#` || link.href.endsWith('/#')) {
        issues.warning.push(`LINK href is placeholder "#": "${link.text}"`);
      }
    }

    // ── Buttons ────────────────────────────────────────────────────────────────
    buttons = await withCallTimeout(
      page.locator('button, [role="button"], input[type="submit"], input[type="button"]').evaluateAll(els => els.map(el => ({
        text: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 60),
        disabled: el.disabled || el.getAttribute('aria-disabled') === 'true',
        hasClick: el.onclick !== null || el.getAttribute('data-action') !== null,
        type: el.tagName.toLowerCase(),
        visible: el.offsetParent !== null,
      }))),
      EVAL_TIMEOUT_MS,
      'evaluateAll buttons',
    );

    for (const btn of buttons) {
      if (!btn.text) {
        issues.critical.push(`BUTTON has no text/label (${btn.type})`);
      }
      if (btn.disabled && btn.visible) {
        issues.warning.push(`BUTTON is disabled: "${btn.text || '[no label]'}"`);
      }
    }

    // ── Nav links ──────────────────────────────────────────────────────────────
    navLinks = await withCallTimeout(
      page.locator('nav a, header a').evaluateAll(els => els.map(el => ({
        text: el.innerText?.trim(),
        href: el.getAttribute('href'),
      }))),
      EVAL_TIMEOUT_MS,
      'evaluateAll nav links',
    );

    for (const link of navLinks) {
      if (!link.href || link.href === '#') {
        issues.critical.push(`NAV link missing destination: "${link.text}"`);
      }
    }

    // ── Check additional pages ─────────────────────────────────────────────────
    const internalLinks = [...new Set(
      links
        .filter(l => l.href && (l.href.startsWith('/') || l.href.includes(PLATFORM_HOST)))
        .map(l => l.href.startsWith('/') ? `${PLATFORM_SITE_URL}${l.href}` : l.href)
        .filter(l => !l.includes('#'))
        .slice(0, 10)
    )];

    console.log(`Checking ${internalLinks.length} internal pages for broken links...\n`);

    for (const url of internalLinks) {
      try {
        const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: LINK_NAV_TIMEOUT_MS });
        const status = res?.status();
        if (status >= 400) {
          issues.critical.push(`DEAD LINK ${status}: ${url}`);
        } else {
          issues.info.push(`OK ${status}: ${url}`);
        }
      } catch (e) {
        issues.critical.push(`DEAD LINK (timeout/error): ${url}`);
      }
    }
  } finally {
    await browser.close();
  }

  // ── Report ─────────────────────────────────────────────────────────────────
  console.log(`=== ${PLATFORM_HOST.toUpperCase()} — BUTTON & LINK AUDIT ===\n`);

  if (issues.critical.length) {
    console.log(`CRITICAL (${issues.critical.length}):`);
    issues.critical.forEach(i => console.log(`  ✗ ${i}`));
  }
  if (issues.warning.length) {
    console.log(`\nWARNING (${issues.warning.length}):`);
    issues.warning.forEach(i => console.log(`  ~ ${i}`));
  }
  if (issues.info.length) {
    console.log(`\nINFO (${issues.info.length}):`);
    issues.info.forEach(i => console.log(`  ✓ ${i}`));
  }

  console.log(`\nTotal links: ${links.length} | Buttons: ${buttons.length} | Nav links: ${navLinks.length}`);
  console.log(`Issues: ${issues.critical.length} critical, ${issues.warning.length} warnings`);
})().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
