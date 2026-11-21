'use strict';

// A site that is not WordPress: every WordPress-only check says so plainly (NOT CHECKED), it never reports
// a pass ("no version leaks, Good") about a thing that is not there. A WordPress site keeps its results.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { buildWpScanResult, looksLikeWordPress, WP_ONLY_MODULES } = require('../website/app/wp/wp-scan-state');
const reason = require('../website/app/lib/not-checked-reason');

const pass = (module) => ({ module, checks: [{ name: `${module}:summary`, passed: true, severity: 'info', message: `${module}: no problems detected. Good.` }] });
const SUMMARY = { results: [...WP_ONLY_MODULES, 'wpExposedFiles'].map(pass) };
const NOT_WP = reason.SENTENCES.not_wordpress({});

describe('looksLikeWordPress', () => {
  it('WordPress fingerprints in the page are recognised', () => {
    assert.equal(looksLikeWordPress({ html: '<link rel="stylesheet" href="/wp-content/themes/x/style.css">' }), true);
    assert.equal(looksLikeWordPress({ html: '<meta name="generator" content="WordPress 6.5">' }), true);
    assert.equal(looksLikeWordPress({ html: '<html></html>', headers: new Headers({ link: '<https://x/wp-json/>; rel="https://api.w.org/"' }) }), true);
  });
  it('CONTROL: a plain page is not WordPress; no page is "cannot tell"', () => {
    assert.equal(looksLikeWordPress({ html: '<html><body>Example Domain</body></html>' }), false);
    assert.equal(looksLikeWordPress(null), null);
  });
});

describe('buildWpScanResult over a site that is not WordPress', () => {
  it('every WordPress-only module is NOT CHECKED with the plain sentence; the generic file probe still counts', () => {
    const r = buildWpScanResult({ summary: SUMMARY, fullReport: false, siteIsWordPress: false });
    assert.deepEqual(r.notChecked.map((n) => n.module).sort(), [...WP_ONLY_MODULES].sort());
    for (const n of r.notChecked) assert.equal(n.reason, NOT_WP, n.module);
    assert.equal(r.checkedModules, 1, 'only wpExposedFiles ran');
    assert.equal(r.verdict, 'partial');
  });

  it('CONTROL: on a WordPress site, or when it cannot be told, the same results stay as they were', () => {
    for (const siteIsWordPress of [true, null, undefined]) {
      const r = buildWpScanResult({ summary: SUMMARY, fullReport: false, siteIsWordPress });
      assert.equal(r.notChecked.length, 0, String(siteIsWordPress));
      assert.equal(r.checkedModules, WP_ONLY_MODULES.length + 1);
    }
  });
});
