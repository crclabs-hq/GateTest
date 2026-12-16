'use strict';

/**
 * GT-C.7 — Control-pair tests for specific plain-English scan finding titles
 * in `website/app/lib/scan-finding-translate.js`.
 *
 * Ensures real `accessibility:*`/`a11y:*`, `seo:*`, `links:*`, and
 * `performance:*`/`perf:*` checks surface specific customer-readable titles
 * (instead of generic "Accessibility issue" / "SEO issue" / "Performance issue"
 * / "Broken link or image" labels), strip per-page `:https://...` URL suffixes,
 * expand web acronyms cleanly, and NEVER leak raw paths or vendor/tool names.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { translateFinding } = require('../website/app/lib/scan-finding-translate.js');
const AccessibilityModule = require('../src/modules/accessibility.js');
const SeoModule = require('../src/modules/seo.js');
const { TestResult } = require('../src/core/runner.js');

const GENERIC_TITLES = new Set([
  'Accessibility issue',
  'SEO issue',
  'Performance issue',
  'Broken link or image',
]);

describe('GT-C.7 — positive controls: known engine checks map to specific customer titles', () => {
  const cases = [
    // Accessibility (actual src/modules/accessibility.js IDs + accessibility:* aliases)
    ['a11y:img-alt:https://example.com/', 'accessibility', 'Images missing alt text'],
    ['accessibility:missing-alt:https://example.com/about', 'accessibility', 'Images missing alt text'],
    ['a11y:html-lang:https://example.com/', 'accessibility', 'Page missing HTML lang attribute'],
    ['accessibility:missing-lang', 'accessibility', 'Page missing HTML lang attribute'],
    ['a11y:heading-hierarchy:https://example.com/pricing', 'accessibility', 'Skipped heading hierarchy'],
    ['accessibility:heading-order', 'accessibility', 'Skipped heading hierarchy'],
    ['a11y:input-label:https://example.com/contact', 'accessibility', 'Form inputs missing labels'],
    ['accessibility:missing-form-labels', 'accessibility', 'Form inputs missing labels'],
    ['accessibility:form-label:https://example.com/signup', 'accessibility', 'Form inputs missing labels'],
    ['a11y:invalid-role:https://example.com/', 'accessibility', 'Invalid ARIA role attribute'],
    ['a11y:landmark-main:https://example.com/', 'accessibility', 'Page missing main landmark'],
    ['a11y:tabindex-positive:index.html', 'accessibility', 'Positive tabindex disrupts keyboard order'],
    ['a11y:focus-outline:src/styles.css', 'accessibility', 'Focus outline removed on interactive elements'],
    ['a11y:reduced-motion-css:src/app.css', 'accessibility', 'Animations ignore reduced-motion preference'],
    ['a11y:reduced-motion-js:src/anim.js', 'accessibility', 'Animations ignore reduced-motion preference'],
    ['a11y:contrast-static:src/app.css:12', 'accessibility', 'Insufficient text colour contrast'],
    ['a11y:contrast-live:3', 'accessibility', 'Insufficient text colour contrast'],
    ['accessibility:color-contrast:https://example.com/', 'accessibility', 'Insufficient text colour contrast'],

    // SEO (actual src/modules/seo.js IDs, including two-segment og:* and twitter:*)
    ['seo:title:https://example.com/', 'seo', 'Page missing title tag'],
    ['seo:title-empty:https://example.com/blog', 'seo', 'Empty page title tag'],
    ['seo:title-length:https://example.com/', 'seo', 'Page title length out of range'],
    ['seo:description:https://example.com/', 'seo', 'Page missing meta description'],
    ['seo:description-length:https://example.com/', 'seo', 'Meta description length out of range'],
    ['seo:og:title:https://example.com/', 'seo', 'Missing Open Graph title tag'],
    ['seo:og:description:https://example.com/', 'seo', 'Missing Open Graph description tag'],
    ['seo:og:image:https://example.com/post', 'seo', 'Missing Open Graph image tag'],
    ['seo:og:url:https://example.com/', 'seo', 'Missing Open Graph URL tag'],
    ['seo:twitter:card:https://example.com/', 'seo', 'Missing Twitter Card type tag'],
    ['seo:twitter:title:https://example.com/', 'seo', 'Missing Twitter Card title tag'],
    ['seo:twitter:description:https://example.com/', 'seo', 'Missing Twitter Card description tag'],
    ['seo:canonical:https://example.com/', 'seo', 'Page missing canonical URL'],
    ['seo:structured-data:https://example.com/', 'seo', 'Page missing structured data (JSON-LD)'],
    ['seo:h1-missing:https://example.com/', 'seo', 'Page missing primary H1 heading'],
    ['seo:h1-multiple:https://example.com/', 'seo', 'Multiple H1 headings on page'],
    ['seo:sitemap', 'seo', 'No sitemap.xml found'],
    ['seo:robots-txt', 'seo', 'No robots.txt found'],

    // Links (actual src/modules/links.js IDs)
    ['links:live-broken-links', 'links', 'Broken links on site'],
    ['links:dead-links', 'links', 'Dead internal or external links'],
    ['links:javascript-href:https://example.com/nav', 'links', 'Links using unsafe javascript: URLs'],
    ['links:broken-links:https://example.com/', 'links', 'Broken links on page'],
    ['links:broken-images:https://example.com/', 'links', 'Broken images on page'],
    ['links:empty-href:https://example.com/', 'links', 'Links with empty href attribute'],
    ['links:insecure-http:https://example.com/', 'links', 'Insecure HTTP links on page'],

    // Performance (actual src/modules/performance.js, bundle-size-check.js, site-grade.js IDs)
    ['perf:render-blocking:https://example.com/', 'performance', 'Render-blocking scripts in head'],
    ['performance:render-blocking:https://example.com/', 'performance', 'Render-blocking scripts in head'],
    ['perf:large-images', 'performance', 'Oversized unoptimized images'],
    ['perf:modern-images', 'performance', 'Images not using modern formats'],
    ['perf:lazy-loading:index.html', 'performance', 'Below-the-fold images missing lazy loading'],
    ['perf:event-cleanup:src/app.js', 'performance', 'Event listeners missing cleanup'],
    ['perf:interval-cleanup:src/poll.js', 'performance', 'Timers missing clearInterval cleanup'],
    ['perf:bundle-js', 'performance', 'JavaScript bundle exceeds size budget'],
    ['perf:bundle-css', 'performance', 'CSS bundle exceeds size budget'],
    ['perf:bundle-size', 'performance', 'Bundle size exceeds size budget'],
    ['perf:slow-ttfb', 'performance', 'Slow server response time (TTFB)'],
    ['perf:heavy-document', 'performance', 'Oversized HTML document'],
    ['perf:no-compression', 'performance', 'HTML response sent without compression'],
    ['perf:lighthouse', 'performance', 'Performance audit score below budget'],
  ];

  for (const [name, expectedModule, expectedTitle] of cases) {
    it(`${name} -> "${expectedTitle}" (${expectedModule})`, () => {
      const finding = translateFinding({
        name,
        severity: 'warning',
        message: 'Raw detail preserved in body',
      });
      assert.ok(finding, `expected finding for ${name}`);
      assert.equal(finding.module, expectedModule);
      assert.equal(finding.title, expectedTitle);
      assert.equal(GENERIC_TITLES.has(finding.title), false, `title must not be generic: ${finding.title}`);
      assert.doesNotMatch(finding.title, /https?:\/\//i, 'URL suffix must never leak into title');
      assert.equal(finding.body, 'Raw detail preserved in body');
      assert.equal(finding.ruleKey, name);
    });
  }
});

describe('GT-C.7 — positive controls: unmapped slugs expand acronyms & strip URL suffixes', () => {
  const cases = [
    ['accessibility:missing-aria-label:https://example.com/checkout', 'accessibility', 'Missing ARIA label'],
    ['accessibility:bad-html-structure:https://example.com/', 'accessibility', 'Bad HTML structure'],
    ['accessibility:missing-alt-text:https://example.com/', 'accessibility', 'Missing alt text'],
    ['seo:invalid-json-ld:https://example.com/product', 'seo', 'Invalid JSON-LD'],
    ['seo:og:site-name:https://example.com/', 'seo', 'Open Graph site name'],
    ['seo:missing-open-graph-type:https://example.com/', 'seo', 'Missing Open Graph type'],
    ['seo:canonical-url-mismatch:https://example.com/', 'seo', 'Canonical URL mismatch'],
    ['seo:missing-h1-heading:https://example.com/', 'seo', 'Missing H1 heading'],
    ['seo:seo-robots-directive:https://example.com/', 'seo', 'SEO robots directive'],
    ['performance:slow-lcp:https://example.com/', 'performance', 'Slow LCP'],
    ['performance:high-cls:https://example.com/', 'performance', 'High CLS'],
    ['performance:high-ttfb:https://example.com/', 'performance', 'High TTFB'],
    ['links:insecure-https-downgrade:https://example.com/', 'links', 'Insecure HTTPS downgrade'],
  ];

  for (const [name, expectedModule, expectedTitle] of cases) {
    it(`${name} -> "${expectedTitle}"`, () => {
      const finding = translateFinding({ name, severity: 'error', message: 'Detailed evidence' });
      assert.ok(finding);
      assert.equal(finding.module, expectedModule);
      assert.equal(finding.title, expectedTitle);
      assert.doesNotMatch(finding.title, /https?:\/\//i);
    });
  }

  it('uses a clean concise first sentence from check.message when the rule has no specific slug', () => {
    const f1 = translateFinding({
      name: 'accessibility:',
      severity: 'warning',
      message: 'Modal dialog traps keyboard focus. Escape key does not close it.',
    });
    assert.equal(f1.title, 'Modal dialog traps keyboard focus');

    const f2 = translateFinding({
      name: 'broken-link:https://example.com/404',
      severity: 'error',
      message: 'Navigation link returned HTTP 404 — on 3 of 8 crawled pages',
    });
    assert.equal(f2.title, 'Navigation link returned HTTP 404');
  });
});

describe('GT-C.7 — negative controls: bare rules, unsafe paths, vendor names, and prototype keys', () => {
  it('bare/unqualified rule names with empty message fall back to category defaults', () => {
    const defaults = [
      ['accessibility:', 'accessibility', 'Accessibility issue'],
      ['seo:', 'seo', 'SEO issue'],
      ['performance:', 'performance', 'Performance issue'],
      ['links:', 'links', 'Broken link or image'],
      ['broken-link:https://example.com/404', 'links', 'Broken link or image'],
    ];
    for (const [name, mod, expected] of defaults) {
      const finding = translateFinding({ name, severity: 'warning', message: '' });
      assert.ok(finding);
      assert.equal(finding.module, mod);
      assert.equal(finding.title, expected);
    }
  });

  it('raw filesystem paths, Windows forward-slash paths, tilde paths, URI schemes, system error codes, env assignments, and stack frames never leak into titles', () => {
    const unsafeMessages = [
      '/var/lib/gatetest/work/index.html missing alt attribute',
      'Error in /Users/dev/project/app.tsx during audit',
      'C:\\Users\\dev\\site\\index.html failed check',
      'C:/Users/bob/app',
      'read ENOENT ~/.config/foo',
      'Config missing in ~/.ssh/config',
      'Connection failed: ECONNREFUSED',
      'DATABASE_URL=postgres://u:p@db.internal/x is not set',
      'API_SECRET=tok123 missing',
      'Cannot connect to redis://10.0.0.5:6379',
      'Unreadable file:///etc/passwd',
      '<https://example.com/dead>',
      'See [https://example.com/dead]',
      'a11y:img-alt:https://example.com/',
      'url:postgres://u:p@db/x',
      'file:C:/Users/bob/app',
      'path:~/secret',
      'Error:/etc/passwd',
      'Error in src/app/header.module.css',
      'packages/app/index.config.ts failed',
      'src/components/button.stories.tsx warning',
      'Missing src/.env file',
      'src/components/Form.tsx: input missing accessible label',
      'BROKEN LINK (404): https://example.com/dead',
      'Failed at Object.run (index.js:12)',
      'A'.repeat(95),
    ];
    for (const message of unsafeMessages) {
      const finding = translateFinding({ name: 'accessibility:', severity: 'error', message });
      assert.equal(finding.title, 'Accessibility issue', `unsafe message leaked into title: ${finding.title}`);
    }
  });

  it('adversarial 50,000-char slugs and dot/slash messages finish in < 50 ms (strictly linear) and never emit oversized titles', () => {
    const cases = [
      { name: 'accessibility:' + 'a-'.repeat(25000), message: '', fallback: 'Accessibility issue' },
      { name: 'seo:og:' + 'a'.repeat(50000), message: '', fallback: 'SEO issue' },
      { name: 'seo:' + 'og-'.repeat(29) + 'og', message: '', fallback: 'SEO issue' },
      { name: 'accessibility:', message: '.'.repeat(50000) + 'x', fallback: 'Accessibility issue' },
      { name: 'performance:', message: 'a/'.repeat(25000) + 'z', fallback: 'Performance issue' },
      { name: 'links:', message: 'a.b/'.repeat(12500) + 'tail', fallback: 'Broken link or image' },
      { name: 'accessibility:', message: 'a.'.repeat(25000) + '/', fallback: 'Accessibility issue' },
      { name: 'seo:', message: 'a/' + 'a.'.repeat(25000) + '9', fallback: 'SEO issue' },
    ];
    const start = performance.now();
    for (const c of cases) {
      const finding = translateFinding({ name: c.name, severity: 'error', message: c.message });
      assert.ok(finding);
      assert.equal(finding.title, c.fallback, `adversarial input produced unexpected title: ${finding.title.slice(0, 60)}`);
      assert.ok(finding.title.length <= 90, `title exceeded 90 chars: ${finding.title.length}`);
    }
    const elapsedMs = performance.now() - start;
    assert.ok(elapsedMs < 50, `adversarial inputs took ${elapsedMs.toFixed(2)} ms (expected < 50 ms)`);
  });

  it('vendor and browser-automation library names never leak from messages OR slugs', () => {
    const forbidden = /\b(playwright|puppeteer|claude|anthropic|openai|chatgpt|gemini|npx|node_modules)\b/i;
    const vendorInputs = [
      { name: 'accessibility:', message: 'Playwright failed to launch headless browser' },
      { name: 'accessibility:', message: 'Puppeteer timed out on page' },
      { name: 'seo:', message: 'Claude API error during SEO pass' },
      { name: 'seo:', message: 'Anthropic request failed' },
      { name: 'performance:', message: 'OpenAI model unavailable' },
      { name: 'performance:', message: 'Gemini quota exceeded' },
      { name: 'links:', message: 'Run npx install in node_modules' },
      { name: 'accessibility:playwright-unavailable', message: '' },
      { name: 'seo:claude-review:https://example.com/', message: '' },
      { name: 'performance:puppeteer-crash', message: '' },
    ];
    for (const input of vendorInputs) {
      const finding = translateFinding({ ...input, severity: 'warning' });
      assert.ok(finding);
      assert.doesNotMatch(finding.title, forbidden, `forbidden name leaked into title: ${finding.title}`);
    }
  });

  it('prototype-chain property names as slugs never crash or return functions', () => {
    for (const name of ['accessibility:toString', 'seo:constructor', 'links:valueOf', 'performance:__proto__']) {
      const finding = translateFinding({ name, severity: 'warning', message: '' });
      assert.ok(finding);
      assert.equal(typeof finding.title, 'string');
      assert.ok(finding.title.length > 0);
    }
  });

  it('info-severity checks remain filtered out (returns null)', () => {
    assert.equal(translateFinding({ name: 'a11y:live-summary', severity: 'info', message: 'ok' }), null);
    assert.equal(translateFinding({ name: 'seo:live-summary', severity: 'info', message: 'ok' }), null);
    assert.equal(translateFinding({ name: 'perf:bundle-size', severity: 'info', message: 'ok' }), null);
  });
});

describe('GT-C.7 — real-engine control pair: AccessibilityModule + SeoModule live checks translate to specific titles', () => {
  it('broken HTML page produces real engine findings whose translated titles are all specific and URL-free', () => {
    const brokenPage = {
      url: 'https://example.com/landing',
      status: 200,
      headers: { 'content-type': 'text/html' },
      html: '<!doctype html><html><head></head><body><img src="/hero.png"><form><input type="text"></form><h1>Hi</h1><h3>Skipped</h3></body></html>',
    };
    const a11yRes = new TestResult('accessibility');
    new AccessibilityModule()._runLive(brokenPage, a11yRes);
    const seoRes = new TestResult('seo');
    new SeoModule()._runLive(brokenPage, null, seoRes);

    const translated = [...a11yRes.checks, ...seoRes.checks]
      .filter((c) => !c.passed)
      .map((c) => translateFinding(c))
      .filter(Boolean);

    assert.ok(translated.length >= 4, `expected >= 4 real findings, got ${translated.length}`);
    for (const f of translated) {
      assert.equal(GENERIC_TITLES.has(f.title), false, `generic title returned for ${f.ruleKey}: ${f.title}`);
      assert.doesNotMatch(f.title, /https?:\/\//i, `URL leaked into title for ${f.ruleKey}: ${f.title}`);
    }
    const titles = new Set(translated.map((f) => f.title));
    assert.ok(titles.has('Images missing alt text'), `missing alt title in ${[...titles]}`);
    assert.ok(titles.has('Page missing HTML lang attribute'), `missing lang title in ${[...titles]}`);
    assert.ok(titles.has('Page missing title tag'), `missing title tag in ${[...titles]}`);
    assert.ok(titles.has('Page missing meta description'), `missing description title in ${[...titles]}`);
  });

  it('negative control: clean HTML page produces zero failed checks', () => {
    const cleanPage = {
      url: 'https://example.com/clean',
      status: 200,
      headers: { 'content-type': 'text/html' },
      html: [
        '<!doctype html><html lang="en"><head>',
        '<title>Clean Example Page For Testing Title Length</title>',
        '<meta name="description" content="A complete meta description with enough length to satisfy search engine snippet guidelines cleanly.">',
        '<meta property="og:title" content="Clean"><meta property="og:description" content="Clean">',
        '<meta property="og:image" content="https://example.com/og.png"><meta property="og:url" content="https://example.com/clean">',
        '<meta name="twitter:card" content="summary"><meta name="twitter:title" content="Clean"><meta name="twitter:description" content="Clean">',
        '<link rel="canonical" href="https://example.com/clean">',
        '<script type="application/ld+json">{"@context":"https://schema.org"}</script>',
        '</head><body><main><h1>Welcome</h1><h2>Section</h2><img src="/a.png" alt="Logo"><label for="q">Search</label><input id="q" type="text"></main></body></html>',
      ].join(''),
    };
    const a11yRes = new TestResult('accessibility');
    new AccessibilityModule()._runLive(cleanPage, a11yRes);
    const seoRes = new TestResult('seo');
    new SeoModule()._runLive(cleanPage, null, seoRes);

    const translated = [...a11yRes.checks, ...seoRes.checks]
      .filter((c) => !c.passed)
      .map((c) => translateFinding(c))
      .filter(Boolean);
    assert.deepEqual(translated, []);
  });
});
