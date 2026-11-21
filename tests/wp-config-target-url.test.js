'use strict';

// Root cause of "eleven wp modules report NOT CHECKED, no site URL was provided" on every hosted
// /wp scan (measured 2026-11-22): config.set('targetUrl') nested the URL in the config DATA while the
// runner hands a module Object.create(configInstance) and the wp modules read config.targetUrl /
// config.wpUrl as direct properties. The fix is one accessor pair on GateTestConfig. This runs the REAL
// config, the REAL hosted wiring (applyLiveScanConfig, as the route does) and the REAL runner's module
// config construction, and asserts every module in the wp suite sees the URL; and that no URL still
// reports not checked.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTest } = require('../src/index');
const { DEFAULT_CONFIG } = require('../src/core/config');
const { applyLiveScanConfig } = require('../website/app/lib/live-scan-config');

const URL_UNDER_TEST = 'https://wp.example.test';
const WP_MODULES = DEFAULT_CONFIG.suites.wp.filter((m) => /^wp[A-Z]/.test(m));

function hostedInstance() {
  const gt = new GateTest(makeTempDir('gt-wp-url-'), { silent: true, hosted: true, trust: 'untrusted' });
  gt.init();
  return gt;
}

/** Replace each module's run with a recorder of the URL the module's own config exposes. */
function recordUrls(gt, names) {
  const seen = {};
  for (const name of names) {
    const mod = gt.registry.get(name);
    assert.ok(mod, `${name} is registered`);
    mod.run = async (_result, config) => {
      seen[name] = (config && config.targetUrl) || (config && config.wpUrl) || null;
    };
  }
  return seen;
}

describe('hosted wp scan: every wp module sees the target URL through the real runner config', () => {
  it('the wp suite has the wp-specific modules this test is about', () => {
    assert.ok(WP_MODULES.length >= 9, WP_MODULES.join());
  });

  it('with the URL wired the way the route wires it, all wp modules receive it', async () => {
    const gt = hostedInstance();
    applyLiveScanConfig(gt, { targetUrl: URL_UNDER_TEST });
    gt.config.set('wpUrl', URL_UNDER_TEST);
    const seen = recordUrls(gt, WP_MODULES);
    await gt.runModules(WP_MODULES);
    for (const name of WP_MODULES) assert.equal(seen[name], URL_UNDER_TEST, `${name} saw ${seen[name]}`);
  });

  it('CONTROL: with no URL wired, the modules see none (and the real module still says not checked)', async () => {
    const gt = hostedInstance();
    const seen = recordUrls(gt, WP_MODULES);
    await gt.runModules(WP_MODULES);
    for (const name of WP_MODULES) assert.equal(seen[name], null, name);

    const real = hostedInstance();
    const run = await real.runModules(['wpVersionLeak']);
    const checks = JSON.stringify(run.results ? run.results[0].checks : run[0] && run[0].checks);
    assert.match(checks, /no-url/);
    assert.match(checks, /"notChecked":true/);
  });

  it('direct assignment still works (a bare `config.targetUrl = x` in a test or a caller), and get() agrees', () => {
    const gt = hostedInstance();
    gt.config.targetUrl = URL_UNDER_TEST;
    assert.equal(gt.config.get('targetUrl'), URL_UNDER_TEST);
    assert.equal(Object.create(gt.config).targetUrl, URL_UNDER_TEST, 'a module-style child config inherits it');
    gt.config.wpUrl = 'https://other.example.test';
    assert.equal(gt.config.get('wpUrl'), 'https://other.example.test');
  });
});
