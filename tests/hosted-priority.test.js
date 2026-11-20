const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { GateTestConfig } = require('../src/core/config');
const { GateTestRunner } = require('../src/core/runner');
const { HOSTED_PRIORITY, TIER_DEFECT, TIER_INVENTORY, tierOf, orderForHosted } = require('../src/core/hosted-priority');

const config = new GateTestConfig(path.resolve(__dirname, '..'));
const suites = config.config.suites;

describe('hosted module priority', () => {
  it('every module in every suite has an explicit tier', () => {
    const missing = new Set();
    for (const list of Object.values(suites)) for (const m of list) if (!HOSTED_PRIORITY[m]) missing.add(m);
    assert.deepStrictEqual([...missing], []);
  });

  it('no tier entry names a module no suite contains (stale map)', () => {
    const all = new Set(Object.values(suites).flat());
    assert.deepStrictEqual(Object.keys(HOSTED_PRIORITY).filter((m) => !all.has(m)), []);
  });

  it('hosted order puts tier 1 before the last tier, same members', () => {
    const full = config.getSuite('full');
    const ordered = orderForHosted(full);
    assert.deepStrictEqual([...ordered].sort(), [...full].sort());
    const lastDefect = Math.max(...ordered.map((m, i) => (tierOf(m) === TIER_DEFECT ? i : -1)));
    const firstInv = ordered.findIndex((m) => tierOf(m) === TIER_INVENTORY);
    assert.ok(lastDefect < firstInv);
    assert.strictEqual(tierOf('security'), TIER_DEFECT);
    for (const m of ['systemd', 'envIntegrity', 'zodSchemaPresence', 'webhookPayload']) assert.strictEqual(tierOf(m), TIER_INVENTORY);
  });

  it('is stable within a tier (suite order stands)', () => {
    const full = config.getSuite('full');
    const ordered = orderForHosted(full);
    for (const t of [1, 2, 3]) {
      assert.deepStrictEqual(ordered.filter((m) => tierOf(m) === t), full.filter((m) => tierOf(m) === t));
    }
  });

  it('CLI order is unchanged (control)', () => {
    const full = config.getSuite('full');
    assert.deepStrictEqual(full, suites.full);
    assert.notDeepStrictEqual(orderForHosted(full), full);
  });

  it('a budget cut under the hosted order defers inventory first and names them in order', async () => {
    const runner = new GateTestRunner(config, { silent: true });
    for (const n of ['systemd', 'security', 'envIntegrity', 'syntax']) {
      runner.register(n, { async run(r) { r.addCheck('x', true); } });
    }
    const ordered = orderForHosted(['systemd', 'security', 'envIntegrity', 'syntax']);
    let ran = 0;
    runner._budgetExhausted = () => ran >= 2;
    const orig = runner._runModule.bind(runner);
    runner._runModule = async (n) => { ran++; return orig(n); };
    await runner.run(ordered);
    assert.deepStrictEqual(runner.results.map((r) => r.module), ['security', 'syntax']);
    assert.deepStrictEqual(runner._budgetDeferredModules, ['systemd', 'envIntegrity']);
  });
});
