'use strict';

const { describe, it } = require('node:test');
const assert = require('assert').strict;
const { runNoCiTestRun } = require('../website/app/lib/no-ci-test-run-wiring');
const { buildMarkdownComment } = require('../website/app/lib/github-callback');
const { computePayloadDigest } = require('../src/core/microvm-job-contract');

const input = { repository: 'acme/widgets', sha: 'abc123', scanId: 'scan_c34_w01', tenantId: 'tenant-acme-01', env: { GATETEST_NO_CI_COMPUTE_TIER: 'small' } };
const snapshot = async () => ({ sha256: 'b'.repeat(64), uri: 's3://gatetest-snapshots/acme/snap-1.tar.zst' });
const readFile = () => JSON.stringify({ scripts: { test: 'node --test' } });
const result = (payload) => ({ backendUsed: 'firecracker-microvm', exitCode: 0, outputDigestSha256: computePayloadDigest(payload), resultPayload: payload });

function fakeBroker(res) {
  const calls = [];
  return { calls, dispatch: async (spec, ctx) => { calls.push({ spec, ctx }); return typeof res === 'function' ? res() : res; } };
}
function deps(over) {
  const ledger = [];
  let t = 0;
  return { ledger, listFiles: async () => ['package.json'], readFile, snapshot, now: () => (t += 75000), recordLedger: async (q) => { ledger.push(q); }, ...over };
}

describe('GT-C.34 wiring', () => {
  it('no CI: dispatches through the broker, ledgers duration and size, renders its own section', async () => {
    const broker = fakeBroker(result({ total: 5, passed: 5, failed: 0 }));
    const d = deps({ broker });
    const out = await runNoCiTestRun(input, d);
    assert.equal(broker.calls.length, 1);
    assert.equal(broker.calls[0].spec.isolationBackend, 'firecracker-microvm');
    assert.equal(broker.calls[0].spec.suite, 'test-run');
    assert.match(out.section, /PASSED\. `npm test`: 5\/5/);
    assert.equal(d.ledger.length, 1);
    assert.equal(d.ledger[0].values[3], 75);
    assert.ok(d.ledger[0].values[4] > 0);
  });
  it('control: repo with CI never dispatches and adds no section', async () => {
    const broker = fakeBroker(result({ total: 1, passed: 1, failed: 0 }));
    const d = deps({ broker, listFiles: async () => ['package.json', '.github/workflows/ci.yml'] });
    const out = await runNoCiTestRun(input, d);
    assert.equal(out.section, '');
    assert.equal(broker.calls.length, 0);
    assert.equal(d.ledger.length, 0);
  });
  it('compute tier not configured: NOT CHECKED with the reason, no dispatch', async () => {
    const broker = fakeBroker(result({ total: 1, passed: 1, failed: 0 }));
    const out = await runNoCiTestRun({ ...input, env: {} }, deps({ broker }));
    assert.match(out.section, /NOT CHECKED: no compute tier configured/);
    assert.equal(broker.calls.length, 0);
  });
  it('no broker, thrown dispatch, or downgraded backend never read as a pass', async () => {
    assert.match((await runNoCiTestRun(input, deps({}))).section, /NOT CHECKED: no microVM broker/);
    const thrown = await runNoCiTestRun(input, deps({ broker: fakeBroker(() => { throw new Error('vm gone'); }) }));
    assert.match(thrown.section, /NOT CHECKED: microVM dispatch failed: vm gone/);
    const down = await runNoCiTestRun(input, deps({ broker: fakeBroker({ ...result({ total: 1, passed: 1, failed: 0 }), backendUsed: 'docker' }) }));
    assert.doesNotMatch(down.section, /PASSED/);
  });
  it('failing tests are BLOCKED; a ledger write failure is said, not hidden', async () => {
    const d = deps({ broker: fakeBroker(result({ total: 3, passed: 2, failed: 1 })), recordLedger: async () => { throw new Error('db down'); } });
    const out = await runNoCiTestRun(input, d);
    assert.match(out.section, /BLOCKED/);
    assert.match(out.section, /Ledger: NOT CHECKED, ledger write failed: db down/);
  });
  it('missing file list is NOT CHECKED', async () => {
    assert.match((await runNoCiTestRun(input, {})).section, /NOT CHECKED: repository file list unavailable/);
    assert.match((await runNoCiTestRun(input, deps({ listFiles: async () => { throw new Error('404'); } }))).section, /NOT CHECKED/);
  });
});

describe('GT-C.34 PR comment line', () => {
  const scan = { totalIssues: 0, modules: [], status: 'completed' };
  it('the section lands in the comment as its own block; absent when not given', () => {
    const sec = '### Test run (no CI detected)\n\nNOT CHECKED: no compute tier configured for isolated test runs';
    const withSec = buildMarkdownComment('acme/widgets', 'abc123', scan, 'https://x.test', 'advisory', { noCiTestRunSection: sec });
    assert.ok(withSec.includes(sec));
    const without = buildMarkdownComment('acme/widgets', 'abc123', scan, 'https://x.test', 'advisory', {});
    assert.ok(!without.includes('Test run (no CI detected)'));
  });
});
