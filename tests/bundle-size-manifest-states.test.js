'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const BundleSize = require('../src/modules/bundle-size');
const { crashedModulesOf } = require('../website/app/lib/gate-verdict');

async function runIn(setup) {
  const tmp = makeTempDir('bundle-states-');
  setup(tmp);
  const checks = [];
  const result = { checks, addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); }, addFix() {} };
  await new BundleSize().run(result, { projectRoot: tmp });
  return checks;
}

describe('bundleSize manifest states', () => {
  it('absent manifest: not applicable, not "not checked"', async () => {
    const checks = await runIn(() => {});
    const c = checks.find((k) => k.name === 'bundle-size:no-build-output');
    assert.ok(c, 'positive control: the absent branch ran');
    assert.strictEqual(c.notApplicable, true);
    assert.notStrictEqual(c.notChecked, true);
  });

  it('corrupt next manifest: not checked, with the reason', async () => {
    const checks = await runIn((tmp) => {
      fs.mkdirSync(path.join(tmp, '.next')); fs.writeFileSync(path.join(tmp, '.next', 'BUILD_ID'), 'b');
      fs.writeFileSync(path.join(tmp, '.next', 'build-manifest.json'), '{ not json');
    });
    const c = checks.find((k) => k.name === 'bundle-size:manifest-unreadable');
    assert.ok(c, 'corrupt manifest must be reported');
    assert.strictEqual(c.notChecked, true);
    assert.notStrictEqual(c.notApplicable, true);
    assert.match(c.message, /build-manifest\.json/);
    assert.ok(!checks.some((k) => k.name === 'bundle-size:no-build-output'));
  });

  it('corrupt webpack stats: not checked', async () => {
    const checks = await runIn((tmp) => fs.writeFileSync(path.join(tmp, 'webpack-stats.json'), '<<<'));
    const c = checks.find((k) => k.name === 'bundle-size:manifest-unreadable');
    assert.ok(c && c.notChecked === true);
  });
});

describe('crash reasons are vendor-neutral', () => {
  it('a crash naming a vendor is neutral; a plain crash keeps its text', () => {
    const out = crashedModulesOf({ modules: [
      { name: 'aiReview', crashed: 'Anthropic API 401 invalid x-api-key' },
      { name: 'other', crashed: 'ENOENT: no such file' },
    ] });
    assert.ok(!/anthropic|401|api[ -]?key/i.test(out[0].reason), out[0].reason);
    assert.strictEqual(out[0].reason, 'not checked on this scan', 'a refused key is not "not configured": the reason is never guessed from its words');
    const { customerReason } = require('../website/app/lib/not-checked-copy');
    assert.strictEqual(customerReason(out[0].reason, 'aiReview', 'failed'), 'could not complete on this scan', 'what the customer reads for a crash');
    assert.strictEqual(out[1].reason, 'ENOENT: no such file');
  });
});
