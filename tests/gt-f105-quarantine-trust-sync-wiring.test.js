'use strict';
/**
 * GT-F.105 wiring proof: `src/core/flaky-ledger.js` delegates canonical trust
 * resolution and expiry validation to `src/core/quarantine-trust-sync.js`.
 * Control pairs prove local trusted runs still downgrade active flakes while
 * hosted, untrusted, fork/public repo, ambiguous, and expired runs fail closed.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const flaky = require('../src/core/flaky-ledger');
const persistentMemory = require('../src/core/persistent-memory');
const { runWithTrust } = require('../src/core/trust-context');
const { QUARANTINE_TRUST_REASONS, HONESTY_STATUS } = require('../src/core/quarantine-trust-sync');
const UnitTestsModule = require('../src/modules/unit-tests');

const DAY = 86400_000;
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);

function makeRepoWithSeededFlake(sinceMs = NOW - DAY) {
  const root = makeTempDir('gt-f105-wire-');
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests', 'suite.test.js'), [
    "const { test } = require('node:test');",
    "const assert = require('node:assert');",
    "test('flip me', () => { assert.strictEqual(1, 2); });",
    "test('steady', () => {});",
    '',
  ].join('\n'));
  const key = flaky.testKey(['flip me']);
  persistentMemory.save(root, Object.assign(persistentMemory.load(root), {
    flakyLedger: {
      version: 1,
      runs: 6,
      lastRun: { at: new Date(sinceMs).toISOString(), tests: 2, commit: null, flaky: 1 },
      tests: { [key]: { h: 'p f p f p', since: sinceMs, lastSeen: sinceMs } },
    },
  }));
  return root;
}

function withConsent(extraEnv, fn) {
  const keys = ['GATETEST_NO_TELEMETRY', 'GATETEST_TELEMETRY', 'GATETEST_NO_ARTIFACTS', 'GATETEST_NO_QUARANTINE', 'GATETEST_TRUST'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  process.env.GATETEST_TELEMETRY = '1';
  Object.assign(process.env, extraEnv || {});
  const restore = () => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
  return Promise.resolve().then(fn).finally(restore);
}

async function runUnitTests(root, configExtra = {}, nowMs = NOW) {
  const mod = new UnitTestsModule();
  mod._nowMs = nowMs;
  const result = { checks: [], addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); } };
  await mod.run(result, { projectRoot: root, getModuleConfig: () => ({}), ...configExtra });
  return {
    run: result.checks.find((c) => c.name === 'unit-tests:run'),
    quarantined: result.checks.filter((c) => c.name === 'unit-tests:quarantined-flaky'),
    ledger: result.checks.find((c) => c.name === 'unit-tests:flake-ledger'),
  };
}

describe('GT-F.105: flaky-ledger canonical trust sync wiring', () => {
  it('positive control: local trusted run honors active flaky quarantine and downgrades to warning', () => withConsent({}, async () => {
    const decision = flaky.resolveLedgerTrust(null, {});
    assert.equal(decision.trusted, true);
    assert.equal(decision.status, HONESTY_STATUS.PASSED);
    assert.equal(decision.reason, QUARANTINE_TRUST_REASONS.SCAN_TRUSTED);

    const cfg = flaky.resolveFlakyConfig(null, {});
    assert.equal(cfg.quarantine, true);
    assert.equal(cfg.trustDecision.trusted, true);

    const root = makeRepoWithSeededFlake(NOW - 2 * DAY);
    const out = await runUnitTests(root);
    assert.equal(out.run.passed, true, JSON.stringify(out.run));
    assert.equal(out.quarantined.length, 1);
    assert.equal(out.quarantined[0].severity, 'warning');
  }));

  it('negative control 1: hosted: true in config fails closed even when GATETEST_TRUST=trusted', () => withConsent({ GATETEST_TRUST: 'trusted' }, async () => {
    for (const hostCfg of [{ hosted: true }, { isHosted: true }, { _runnerOptions: { hosted: true } }]) {
      const decision = flaky.resolveLedgerTrust(hostCfg, { GATETEST_TRUST: 'trusted' });
      assert.equal(decision.trusted, false);
      assert.equal(decision.reason, QUARANTINE_TRUST_REASONS.HOSTED_MODE_UNTRUSTED);

      const cfg = flaky.resolveFlakyConfig(hostCfg, { GATETEST_TRUST: 'trusted' });
      assert.equal(cfg.quarantine, false);

      const gate = flaky.ledgerGate(makeTempDir('gt-f105-g-'), { GATETEST_TRUST: 'trusted' }, { config: hostCfg });
      assert.equal(gate.enabled, false);
      assert.match(gate.reason, /hosted_mode_untrusted/);
    }
    const root = makeRepoWithSeededFlake();
    const before = fs.readFileSync(path.join(root, '.gatetest', 'memory.json'), 'utf8');
    const out = await runUnitTests(root, { hosted: true });
    assert.equal(out.run.passed, false);
    assert.equal(out.run.severity, 'error');
    assert.equal(out.quarantined.length, 0);
    assert.equal(out.ledger.flake.state, 'off');
    assert.equal(out.ledger.flake.measured, false);
    assert.match(out.ledger.message, /hosted_mode_untrusted/);
    assert.equal(fs.readFileSync(path.join(root, '.gatetest', 'memory.json'), 'utf8'), before, 'ledger must not be modified');
  }));

  it('negative control 2: config.trust untrusted or { trusted: false } (and runWithTrust) fails closed', () => withConsent({}, async () => {
    for (const trustVal of ['untrusted', { trusted: false }]) {
      const cfg = flaky.resolveFlakyConfig({ trust: trustVal }, {});
      assert.equal(cfg.quarantine, false);
      assert.equal(cfg.trustDecision.trusted, false);
      assert.equal(cfg.trustDecision.reason, QUARANTINE_TRUST_REASONS.SCAN_TRUST_UNTRUSTED);

      const root = makeRepoWithSeededFlake();
      const out = await runUnitTests(root, { trust: trustVal });
      assert.equal(out.run.passed, false);
      assert.equal(out.quarantined.length, 0);
      assert.equal(out.ledger.flake.state, 'off');
      assert.equal(out.ledger.flake.measured, false);
      assert.match(out.ledger.message, /scan_trust_untrusted/);
    }
    const scoped = runWithTrust('untrusted', () => flaky.resolveLedgerTrust(null, {}));
    assert.equal(scoped.trusted, false);
    assert.equal(scoped.reason, QUARANTINE_TRUST_REASONS.SCAN_TRUST_UNTRUSTED);
  }));

  it('negative control 3: repoTrustLevel fork / public / untrusted fails closed', () => withConsent({}, async () => {
    for (const repoTrustLevel of ['fork', 'public', 'untrusted']) {
      const decision = flaky.resolveLedgerTrust({ repoTrustLevel }, {});
      assert.equal(decision.trusted, false);
      assert.equal(decision.reason, QUARANTINE_TRUST_REASONS.REPO_TRUST_UNTRUSTED);
      assert.equal(flaky.resolveFlakyConfig({ repoTrustLevel }, {}).quarantine, false);

      const root = makeRepoWithSeededFlake();
      const out = await runUnitTests(root, { repoTrustLevel });
      assert.equal(out.run.passed, false);
      assert.equal(out.quarantined.length, 0);
      assert.equal(out.ledger.flake.state, 'off');
      assert.equal(out.ledger.flake.measured, false);
      assert.match(out.ledger.message, /repo_trust_untrusted/);
    }
  }));

  it('negative control 4: ambiguous GATETEST_TRUST, config.trust, or isHosted fails closed', () => withConsent({}, async () => {
    const badCases = [
      { cfg: null, env: { GATETEST_TRUST: 'maybe' } },
      { cfg: { trust: 'invalid' }, env: {} },
      { cfg: { isHosted: 'yes' }, env: {} },
    ];
    for (const { cfg, env } of badCases) {
      const decision = flaky.resolveLedgerTrust(cfg, env);
      assert.equal(decision.trusted, false);
      assert.equal(decision.reason, QUARANTINE_TRUST_REASONS.TRUST_UNDETERMINED);
      assert.equal(flaky.resolveFlakyConfig(cfg, env).quarantine, false);
    }
    const rootEnv = makeRepoWithSeededFlake();
    await withConsent({ GATETEST_TRUST: 'maybe' }, async () => {
      const out = await runUnitTests(rootEnv);
      assert.equal(out.run.passed, false);
      assert.equal(out.quarantined.length, 0);
      assert.equal(out.ledger.flake.state, 'off');
      assert.match(out.ledger.message, /trust_undetermined/);
    });
    const rootCfg = makeRepoWithSeededFlake();
    const outCfg = await runUnitTests(rootCfg, { trust: 'invalid' });
    assert.equal(outCfg.run.passed, false);
    assert.equal(outCfg.quarantined.length, 0);
    assert.equal(outCfg.ledger.flake.state, 'off');
    assert.match(outCfg.ledger.message, /trust_undetermined/);
  }));

  it('negative control 5: expired quarantine entry (>14 days) blocks even when trusted', () => withConsent({}, async () => {
    const root = makeRepoWithSeededFlake(NOW - 15 * DAY);
    const out = await runUnitTests(root, {}, NOW);
    assert.equal(out.run.passed, false);
    assert.equal(out.run.severity, 'error');
    assert.equal(out.quarantined.length, 0);
    assert.match(out.run.message, /quarantine expired/);
  }));

  it('audit regressions: malformed prior trustDecision, non-short-circuit sources, classify/readFlakeSummary trust', () => withConsent({}, async () => {
    // 1. Any non-true trustDecision fails closed with a non-empty canonical reason
    for (const bad of [{ trusted: false }, { trusted: false, reason: '  ' }, { trusted: 'yes' }, null, 'bogus']) {
      const d = flaky.resolveLedgerTrust({ trustDecision: bad }, {});
      assert.equal(d.trusted, false);
      assert.equal(d.reason, QUARANTINE_TRUST_REASONS.TRUST_UNDETERMINED);
    }
    const trimmed = flaky.resolveLedgerTrust({ trustDecision: { trusted: false, reason: ' custom_reason ' } }, {});
    assert.equal(trimmed.trusted, false);
    assert.equal(trimmed.reason, 'custom_reason');

    // 2. Non-short-circuiting source collection across config + scan + _runnerOptions
    assert.equal(
      flaky.resolveLedgerTrust({ trust: 'trusted' }, {}, { config: { hosted: true } }).reason,
      QUARANTINE_TRUST_REASONS.HOSTED_MODE_UNTRUSTED,
    );
    assert.equal(
      flaky.resolveLedgerTrust({ trust: 'trusted' }, {}, { _runnerOptions: { repoTrustLevel: 'fork' } }).reason,
      QUARANTINE_TRUST_REASONS.REPO_TRUST_UNTRUSTED,
    );
    assert.equal(
      flaky.resolveLedgerTrust({ trust: 'trusted' }, {}, { config: { _runnerOptions: { hosted: true } } }).reason,
      QUARANTINE_TRUST_REASONS.HOSTED_MODE_UNTRUSTED,
    );

    // 3. classify() and readFlakeSummary() always consult resolveLedgerTrust (env + scopedTrust + cfg)
    const plainCfg = { flips: 2, window: 10, quarantineDays: 14, quarantine: true };
    const entry = { h: 'p f p f p', since: NOW - DAY };
    assert.equal(flaky.classify(entry, plainCfg, NOW).quarantined, true);
    assert.equal(flaky.classify(entry, { ...plainCfg, hosted: true }, NOW).quarantined, false);
    assert.equal(runWithTrust('untrusted', () => flaky.classify(entry, plainCfg, NOW).quarantined), false);

    const root = makeRepoWithSeededFlake(NOW - DAY);
    assert.equal(flaky.readFlakeSummary(root, plainCfg, NOW).measured, true);
    const hostedSum = flaky.readFlakeSummary(root, { ...plainCfg, hosted: true }, NOW);
    assert.equal(hostedSum.measured, false);
    assert.equal(hostedSum.reason, QUARANTINE_TRUST_REASONS.HOSTED_MODE_UNTRUSTED);
    const scopedSum = runWithTrust('untrusted', () => flaky.readFlakeSummary(root, plainCfg, NOW));
    assert.equal(scopedSum.measured, false);
    assert.equal(scopedSum.reason, QUARANTINE_TRUST_REASONS.SCAN_TRUST_UNTRUSTED);
  }));
});
