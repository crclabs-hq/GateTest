'use strict';
/**
 * Public index pages and navigation (2026-11-21 walkthrough): /legal and
 * /score were 404 while their children existed; MCP, Enterprise and Support
 * were linked from nowhere; /fixes, /triage and /pipeline-trace presented
 * internal or empty tools as public features; /enterprise promised what the
 * page did not state. Each case pairs the fix with its control.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'website', 'app');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('/legal index', () => {
  const { LEGAL_DOCUMENTS } = require('../website/app/legal/_index.js');
  const dirs = fs.readdirSync(path.join(APP, 'legal'), { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(APP, 'legal', d.name, 'page.tsx'))).map((d) => d.name).sort();
  it('has a page file', () => assert.ok(fs.existsSync(path.join(APP, 'legal', 'page.tsx'))));
  it('lists exactly the policy routes that exist (a new policy without an entry fails here)', () => {
    assert.deepStrictEqual(LEGAL_DOCUMENTS.map((d) => d.slug).sort(), dirs);
  });
  it('each summary is that page\'s own metadata description', () => {
    for (const d of LEGAL_DOCUMENTS) {
      const src = read(`website/app/legal/${d.slug}/page.tsx`).replace(/\s+/g, ' ');
      assert.ok(src.includes(d.summary.replace(/\s+/g, ' ')), `${d.slug} summary drifted from its page`);
    }
  });
});

describe('/score index', () => {
  const { parseRepo } = require('../website/app/score/parse-repo.js');
  it('has a page file', () => assert.ok(fs.existsSync(path.join(APP, 'score', 'page.tsx'))));
  it('routes owner/repo and URL shapes to /score/<owner>/<repo>', () => {
    assert.strictEqual(parseRepo('expressjs/express').path, '/score/expressjs/express');
    assert.strictEqual(parseRepo(' https://github.com/expressjs/express.git ').path, '/score/expressjs/express');
    assert.strictEqual(parseRepo('https://merjax.com/ccantynz/gatetest/pull/3?x=1#y').path, '/score/ccantynz/gatetest');
    assert.strictEqual(parseRepo('git@github.com:a-b/c_d.git').path, '/score/a-b/c_d');
  });
  it('control: junk is rejected, never sent to a page that cannot answer', () => {
    for (const bad of ['', '   ', 'express', 'a/b c', '../x', 'a/..', '<script>/x', null, undefined]) assert.strictEqual(parseRepo(bad), null, String(bad));
  });
});

describe('header navigation', () => {
  const nav = read('website/app/components/site-nav.ts');
  it('links MCP, Enterprise and Support, and Pricing stays behind the sales switch', () => {
    for (const href of ['/mcp', '/enterprise', '/support']) assert.match(nav, new RegExp(`href: "${href}"`), href);
    assert.match(nav, /label: "Pricing", href: "\/pricing", salesOnly: true/);
  });
  it('the three header doors this PR added exist as pages (every other destination, dynamic and pending routes included, is resolved by tests/mega-nav.test.js)', () => {
    for (const href of ['/mcp', '/enterprise', '/support']) {
      assert.ok(fs.existsSync(path.join(APP, ...href.split('/').filter(Boolean), 'page.tsx')), `${href} has no page`);
    }
  });
});

describe('/support uses the standard shell', () => {
  const src = read('website/app/support/page.tsx');
  it('PageHero + Section, not a hand-sized column', () => {
    assert.match(src, /<PageHero/);
    assert.match(src, /<Section>/);
    assert.ok(!/max-w-3xl/.test(src));
  });
});

describe('/fixes, /triage, /pipeline-trace say what they are', () => {
  it('/fixes: noindex, with its own og:url; an unreadable registry is not "no fixes"; no price while sales are paused', () => {
    const src = read('website/app/fixes/page.tsx');
    assert.match(src, /robots: \{ index: false/);
    assert.match(src, /openGraph: \{[\s\S]*url: siteUrl\("\/fixes"\)/);
    assert.match(src, /data-state=\{failed \? "not-checked" : "empty"\}/);
    assert.match(src, /FAILED_PAGE/);
    assert.ok(!/\$199|\$399/.test(src));
  });
  for (const d of ['triage', 'pipeline-trace']) {
    it(`/${d}: noindexed and absent from the sitemap, with its og:url`, () => {
      const layout = read(`website/app/${d}/layout.tsx`);
      assert.match(layout, /robots: \{ index: false/);
      assert.match(layout, new RegExp(`url: "/${d}"`));
      assert.ok(`/${d}` in require('../website/app/lib/seo/static-routes.js').SITEMAP_EXCLUDE);
    });
  }
});

describe('/enterprise states what the code supports', () => {
  const src = read('website/app/enterprise/page.tsx');
  it('names the three capabilities, each present in the engine', () => {
    assert.match(src, /gatetest --offline/);
    assert.match(src, /GATETEST_REPORT_SIGNING_KEY/);
    assert.match(src, /gatetest verify-report/);
    assert.match(src, /gatetest --compliance/);
    assert.match(read('bin/gatetest.js'), /--offline\s+Air-gapped mode/);
    assert.match(read('bin/gatetest.js'), /first === 'verify-report'/);
    assert.match(read('src/core/report-provenance.js'), /GATETEST_REPORT_SIGNING_KEY/);
    assert.match(read('bin/gatetest.js'), /--compliance\s+Write the compliance evidence pack/);
  });
  it('the contact is SUPPORT_EMAIL, not a typed address', () => {
    assert.match(src, /mailto:\$\{SUPPORT_EMAIL\}/);
    assert.ok(!/support@gatetest\.io/.test(src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')));
  });
});

describe('og:url comes from one helper for the pages this change owns', () => {
  for (const f of ['support', 'legal', 'score', 'status', 'changelog', 'precision', 'enterprise']) {
    it(`${f} uses contentMetadata`, () => assert.match(read(`website/app/${f}/page.tsx`), /contentMetadata\(/));
  }
});
