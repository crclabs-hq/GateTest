'use strict';

const { describe, it } = require('node:test');
const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const { makeNoCiTestRun } = require('../website/app/lib/scan-worker-no-ci');
const { noCiSectionFor } = require('../website/app/lib/no-ci-test-run-wiring');
const { computePayloadDigest } = require('../src/core/microvm-job-contract');
const { signDigest } = require('../src/core/compute-dispatch');

const route = fs.readFileSync(path.join(__dirname, '..', 'website/app/api/scan/worker/tick/route.ts'), 'utf8');
const input = { repository: 'acme/widgets', sha: 'abc123', scanId: 's1', tenantId: 'acme' };
const tree = async () => ({ paths: ['package.json'], truncated: false });
const base = { resolveToken: async () => 'tok', walkTree: tree, getHost: () => 'github' };
const fetchPkg = async () => ({ ok: true, text: async () => JSON.stringify({ scripts: { test: 'node --test' } }) });

describe('GT-C.34 tick wiring', () => {
  it('the production route passes noCiTestRun built by the factory into runWorkerTick', () => {
    assert.match(route, /require\("@\/app\/lib\/scan-worker-no-ci"\)/);
    assert.match(route, /runWorkerTick\(\{[\s\S]*noCiTestRun:\s*makeNoCiTestRun\(/);
  });
  it('control: without the dependency the callback adds no section (feature absent)', async () => {
    const target = { pull_request_number: 3, repository: 'acme/widgets', sha: 'abc123' };
    assert.equal(await noCiSectionFor({ noCiTestRun: undefined, target, job: { id: 1 }, repository: 'acme/widgets', env: {} }), '');
  });
  it('with the dependency and no broker/tier: NOT CHECKED with a reason, never a pass', async () => {
    const run = makeNoCiTestRun({ ...base, env: {}, fetchImpl: fetchPkg });
    const target = { pull_request_number: 3, repository: 'acme/widgets', sha: 'abc123' };
    const sec = await noCiSectionFor({ noCiTestRun: run, target, job: { id: 1 }, repository: 'acme/widgets', env: {} });
    assert.match(sec, /NOT CHECKED: no compute tier configured/);
    assert.doesNotMatch(sec, /PASSED/);
  });
  it('tier set but no broker: NOT CHECKED naming the missing broker or snapshot', async () => {
    const run = makeNoCiTestRun({ ...base, env: { GATETEST_NO_CI_COMPUTE_TIER: 'small' }, fetchImpl: fetchPkg });
    const out = await run(input);
    assert.match(out.section, /NOT CHECKED/);
    assert.doesNotMatch(out.section, /PASSED/);
  });
  it('non-GitHub host and missing token both say NOT CHECKED', async () => {
    const env = { GATETEST_NO_CI_COMPUTE_TIER: 'small' };
    const a = await makeNoCiTestRun({ ...base, env, getHost: () => 'gluecron', fetchImpl: fetchPkg })(input); // retired-ok: stored host value (compatibility name)
    assert.match(a.section, /NOT CHECKED: file list unavailable/);
    const b = await makeNoCiTestRun({ ...base, env, resolveToken: async () => null, fetchImpl: fetchPkg })(input);
    assert.match(b.section, /NOT CHECKED: file list unavailable/);
  });
  it('control: a repo with CI yields no section', async () => {
    const run = makeNoCiTestRun({ ...base, env: {}, walkTree: async () => ({ paths: ['.github/workflows/ci.yml'], truncated: false }), fetchImpl: fetchPkg });
    assert.equal((await run(input)).section, '');
  });
  it('broker reply with a bad signature is rejected, never a pass', async () => {
    const payload = { total: 1, passed: 1, failed: 0 };
    const reply = { backendUsed: 'firecracker-microvm', exitCode: 0, outputDigestSha256: computePayloadDigest(payload), resultPayload: payload, signature: 'a'.repeat(64) };
    const env = { GATETEST_NO_CI_COMPUTE_TIER: 'small', GATETEST_COMPUTE_BROKER_URL: 'https://broker.example/run', GATETEST_COMPUTE_BROKER_TOKEN: 'secret' };
    const { makeBroker } = require('../website/app/lib/scan-worker-no-ci');
    const bad = makeBroker(env, async () => ({ ok: true, json: async () => reply }));
    await assert.rejects(() => bad.dispatch({}, { command: 'npm test' }), /signature/);
    const good = makeBroker(env, async () => ({ ok: true, json: async () => ({ ...reply, signature: signDigest('secret', reply.outputDigestSha256) }) }));
    assert.equal((await good.dispatch({}, {})).exitCode, 0);
    assert.equal(makeBroker({}, fetch), null);
  });
});
