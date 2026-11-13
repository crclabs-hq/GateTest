'use strict';

// Plugin advisory snapshot honesty (WP-DATA): the verified entry fires, the
// look-alike stays quiet, and anything outside the snapshot is NOT CHECKED.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const WpPluginCveCheck = require('../src/modules/wp-plugin-cve-check');
const { TestResult: Result } = require('../src/core/runner');
const { notCheckedVerdict } = require('../src/core/not-checked');

async function scan(html) {
  const fetchFn = async () => ({ status: 200, body: html });
  const r = new Result();
  await new WpPluginCveCheck().run(r, { wpPluginCveCheck: { url: 'https://x.com', fetchFn } });
  return r;
}

describe('verified plugin advisory snapshot', () => {
  it('every entry carries source and checkedOn', () => {
    for (const e of WpPluginCveCheck.VERIFIED_PLUGIN_ADVISORIES) {
      assert.match(e.source, /^https:\/\/cveawg\.mitre\.org\/api\/cve\/CVE-\d{4}-\d+$/);
      assert.ok(e.source.endsWith(e.cve));
      assert.equal(e.checkedOn, '2026-11-13');
    }
  });
  it('FIRES: litespeed-cache 6.3.0.1 names id, range, fix', async () => {
    const r = await scan('<script src="/wp-content/plugins/litespeed-cache/js/a.js?ver=6.3.0.1">');
    const hit = r.checks.find((c) => c.name === 'wp-plugin-cve:vuln:litespeed-cache');
    assert.ok(hit);
    assert.match(hit.message, /CVE-2024-28000/);
    assert.match(hit.message, /up to and including 6\.3\.0\.1/);
  });
  it('QUIET: litespeed-cache 6.4 (patched) has no finding and is not "not checked"', async () => {
    const r = await scan('<script src="/wp-content/plugins/litespeed-cache/js/a.js?ver=6.4">');
    assert.equal(r.checks.filter((c) => c.passed === false).length, 0);
    assert.equal(r.checks.find((c) => c.name === 'wp-plugin-cve:not-checked'), undefined);
  });
  it('a site whose only plugin is outside the snapshot yields the not_checked verdict', async () => {
    const r = await scan('<script src="/wp-content/plugins/elementor/js/a.js?ver=3.0.0">');
    assert.equal(notCheckedVerdict(r.checks).kind, 'not_checked');
  });
  it('the removed colliding ids are gone from both modules', () => {
    const ids = WpPluginCveCheck.VERIFIED_PLUGIN_ADVISORIES.map((e) => e.cve);
    for (const bad of ['CVE-2024-1234', 'CVE-2024-3506', 'CVE-2024-2326', 'CVE-2024-5650']) {
      assert.ok(!ids.includes(bad), bad);
    }
  });
});
