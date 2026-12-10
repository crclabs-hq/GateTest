'use strict';

const { describe, it } = require('node:test');
const assert = require('assert').strict;
const m = require('../src/core/no-ci-test-run');
const { computePayloadDigest } = require('../src/core/microvm-job-contract');

const base = {
  scanId: 'scan_c34_001', tenantId: 'tenant-acme-01', snapshotSha256: 'a'.repeat(64),
  snapshotUri: 's3://gatetest-snapshots/tenant-acme-01/snap-001.tar.zst', computeTier: 'small',
  readFile: () => JSON.stringify({ scripts: { test: 'node --test' } }),
};

describe('GT-C.34 detectNoCi', () => {
  it('control: .github/workflows yml is CI', () => {
    assert.equal(m.detectNoCi(['package.json', '.github/workflows/ci.yml']).hasCi, true);
  });
  it('every CI system is recognised', () => {
    for (const f of ['.gitlab-ci.yml', '.circleci/config.yml', 'Jenkinsfile', 'azure-pipelines.yml', 'bitbucket-pipelines.yml', '.buildkite/pipeline.yml', '.gluecron/workflows/a.yml', '.merjax/workflows/a.yaml']) { // retired-ok: compatibility directory name
      assert.equal(m.detectNoCi([f]).hasCi, true, f);
    }
  });
  it('quiet: lookalike names are not CI (segments, not substrings)', () => {
    for (const f of ['docs/.github/workflows/x.yml', 'my.github/workflows/ci.yml', '.github/workflows/readme.md', 'src/Jenkinsfile.md', '.circleci-notes/a.yml', 'x.gitlab-ci.yml']) {
      assert.equal(m.detectNoCi([f]).hasCi, false, f);
    }
  });
  it('unreadable file list is not a verdict', () => {
    assert.equal(m.detectNoCi(null).ok, false);
  });
});

describe('GT-C.34 request', () => {
  it('repo with CI is skipped, no job', () => {
    const r = m.buildNoCiTestRunRequest({ ...base, files: ['package.json', '.github/workflows/ci.yml'] });
    assert.equal(r.status, 'SKIPPED');
    assert.equal(r.job, null);
  });
  it('no CI + test script yields a contract job', () => {
    const r = m.buildNoCiTestRunRequest({ ...base, files: ['package.json'] });
    assert.equal(r.status, 'QUEUED');
    assert.equal(r.job.command, 'npm test');
    assert.equal(r.job.spec.isolationBackend, 'firecracker-microvm');
    assert.equal(r.job.spec.zeroEgress, true);
    assert.equal(r.job.spec.suite, 'test-run');
  });
  it('missing compute tier is NOT CHECKED, never a pass', () => {
    for (const computeTier of [undefined, 'huge', '']) {
      const r = m.buildNoCiTestRunRequest({ ...base, computeTier, files: ['package.json'] });
      assert.equal(r.status, 'NOT CHECKED');
      assert.equal(r.ok, false);
    }
  });
  it('default npm test stub and no manifest are NOT CHECKED', () => {
    const stub = m.buildNoCiTestRunRequest({ ...base, files: ['package.json'], readFile: () => '{"scripts":{"test":"echo \\"Error: no test specified\\""}}' });
    assert.equal(stub.status, 'NOT CHECKED');
    assert.equal(m.buildNoCiTestRunRequest({ ...base, files: ['README.md'] }).status, 'NOT CHECKED');
  });
  it('contract violations surface as NOT CHECKED', () => {
    assert.equal(m.buildNoCiTestRunRequest({ ...base, scanId: '!', files: ['go.mod'] }).status, 'NOT CHECKED');
  });
  it('other ecosystems pick a command', () => {
    assert.equal(m.pickTestCommand(['go.mod']), 'go test ./...');
    assert.equal(m.pickTestCommand(['Cargo.toml']), 'cargo test');
    assert.equal(m.pickTestCommand(['pyproject.toml']), 'python -m pytest -q');
    assert.equal(m.pickTestCommand(['sub/go.mod']), null);
  });
});

describe('GT-C.34 metering', () => {
  const mk = (durationSeconds) => m.buildMeterRecord({ scanId: 's1', tenantId: 't1', tier: 'small', durationSeconds, payloadBytes: 2048 });
  it('bills per started minute', () => {
    assert.equal(mk(1).record.billedMinutes, 1);
    assert.equal(mk(60).record.billedMinutes, 1);
    assert.equal(mk(61).record.billedMinutes, 2);
    assert.equal(mk(0).record.billedMinutes, 1);
    assert.equal(mk(61).record.payloadBytes, 2048);
  });
  it('unmeasured duration is NOT CHECKED', () => {
    assert.equal(m.buildMeterRecord({ scanId: 's', tenantId: 't', payloadBytes: 1 }).status, 'NOT CHECKED');
    assert.equal(mk(-5).ok, false);
  });
  it('ledger insert is parameterised', () => {
    const q = m.buildLedgerInsert(mk(61).record);
    assert.equal(q.values.length, 6);
    assert.ok(!/s1|t1/.test(q.text));
  });
});

describe('GT-C.34 renderer', () => {
  const req = m.buildNoCiTestRunRequest({ ...base, files: ['package.json'] });
  const meter = m.buildMeterRecord({ scanId: 's1', tenantId: 't1', durationSeconds: 75, payloadBytes: 10 });
  const dispatch = (payload) => ({ backendUsed: 'firecracker-microvm', exitCode: 0, outputDigestSha256: computePayloadDigest(payload), resultPayload: payload });
  it('passed run shows counts and billing', () => {
    const s = m.renderTestRunSection(req, dispatch({ total: 5, passed: 5, failed: 0 }), meter);
    assert.match(s, /PASSED\. `npm test`: 5\/5/);
    assert.match(s, /billed 2 min/);
  });
  it('failed tests block, zero tests is NOT CHECKED', () => {
    assert.match(m.renderTestRunSection(req, dispatch({ total: 5, passed: 4, failed: 1 }), meter), /^### .*\n\nBLOCKED/);
    assert.match(m.renderTestRunSection(req, dispatch({ total: 0, passed: 0, failed: 0 }), meter), /NOT CHECKED/);
  });
  it('no tier, no result, downgrade: NOT CHECKED, never pass', () => {
    const noTier = m.buildNoCiTestRunRequest({ ...base, computeTier: undefined, files: ['package.json'] });
    assert.match(m.renderTestRunSection(noTier, null, null), /NOT CHECKED: no compute tier/);
    assert.match(m.renderTestRunSection(req, null, null), /NOT CHECKED/);
    const bad = { ...dispatch({ total: 1, passed: 1, failed: 0 }), backendUsed: 'docker' };
    assert.doesNotMatch(m.renderTestRunSection(req, bad, meter), /PASSED/);
  });
  it('skipped repo renders nothing', () => {
    assert.equal(m.renderTestRunSection(m.buildNoCiTestRunRequest({ ...base, files: ['.circleci/config.yml'] }), null, null), '');
  });
});
