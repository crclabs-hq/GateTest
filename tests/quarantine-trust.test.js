'use strict';
/**
 * GT-F.105: the flaky quarantine reads the SAME trust decision the softening
 * reads (runner `_trust`, from options.trust / GATETEST_TRUST / runWithTrust),
 * not only the GATETEST_TRUST variable; and the website-grade scan path runs
 * untrusted.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const flaky = require('../src/core/flaky-ledger');
const UnitTests = require('../src/modules/unit-tests');
const { GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');

const UNTRUSTED_REASON = /repository-committed softening is not applied \(untrusted scan\)/;
const ENV = {}; // no GATETEST_TRUST: only the scan's own decision can say untrusted

function root() {
  const r = makeTempDir('gt-f105-');
  fs.writeFileSync(path.join(r, 'package.json'), '{"name":"f105","version":"1.0.0"}\n');
  return r;
}

describe('ledgerGate takes the scan trust decision', () => {
  it('untrusted scan: not honoured with no env set', () => {
    const g = flaky.ledgerGate(root(), ENV, { untrusted: true });
    assert.equal(g.enabled, false);
    assert.match(g.reason, UNTRUSTED_REASON);
  });
  it('control: trusted scan, same env, is unchanged', () => {
    assert.doesNotMatch(String(flaky.ledgerGate(root(), ENV, { untrusted: false }).reason), /untrusted scan/);
    assert.doesNotMatch(String(flaky.ledgerGate(root(), ENV).reason), /untrusted scan/);
  });
});

describe('the runner hands its trust to the module', () => {
  function seen(options) {
    const r = new GateTestRunner(new GateTestConfig(root()), { silent: true, ...options });
    const mod = { name: 'stub', description: 'x', async run(result) { result.addCheck('stub', true); } };
    r.register('stub', mod);
    return r._runModule('stub').then(() => mod.untrusted);
  }
  it('options.trust untrusted reaches the module', async () => {
    assert.equal(await seen({ trust: 'untrusted' }), true);
  });
  it('control: a trusted scan leaves it false', async () => {
    assert.equal(await seen({}), false);
  });
});

describe('unit-tests quarantine follows the module trust', () => {
  it('untrusted: ledger off with the reason', () => {
    const m = new UnitTests();
    m.untrusted = true;
    const l = m._flakyLedger(root(), new GateTestConfig(root()), '');
    assert.equal(l.state, 'off');
    assert.match(l.reason, UNTRUSTED_REASON);
  });
  it('control: trusted never gets that reason', () => {
    const m = new UnitTests();
    m.untrusted = false;
    const l = m._flakyLedger(root(), new GateTestConfig(root()), '');
    assert.doesNotMatch(String(l.reason), /untrusted scan/);
  });
});

describe('the website grade scan paths run untrusted', () => {
  const dir = path.join(__dirname, '..', 'website', 'app', 'api', 'web', 'scan');
  for (const rel of ['route.ts', path.join('stream', 'route.ts')]) {
    it(`${rel} builds its engine with trust: "untrusted"`, () => {
      const src = fs.readFileSync(path.join(dir, rel), 'utf8');
      const ctor = src.slice(src.indexOf('new GateTest(workspace'));
      assert.match(ctor.slice(0, 700), /trust:\s*"untrusted"/);
    });
  }
  it('control: the probe finds the option absent from a constructor without it', () => {
    const fake = 'new GateTest(workspace, {\n silent: true, hosted: true,\n budgetMs: 1 })';
    assert.doesNotMatch(fake.slice(fake.indexOf('new GateTest(workspace'), 700), /trust:\s*"untrusted"/);
  });
});
