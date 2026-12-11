'use strict';

const { describe, it } = require('node:test');
const assert = require('assert').strict;
const http = require('http');
const { computePayloadDigest, REQUIRED_ISOLATION_BACKEND } = require('../src/core/microvm-job-contract');
const {
  URL_ENV, TOKEN_ENV, signDigest, resolveBrokerConfig, dispatchToComputeBroker, withComputeDispatch,
} = require('../src/core/compute-dispatch');
const viaWebsite = require('../website/app/lib/compute-dispatch.js');

const TOKEN = 'broker-token-for-tests-0123456789';
const JOB = {
  scanId: 'scan_2026_001', tenantId: 'tenant-acme-01', snapshotSha256: 'a'.repeat(64),
  snapshotUri: 's3://gatetest-snapshots/tenant-acme-01/snap-001.tar.zst', suite: 'quick', tier: 'small',
};

function goodReply(over = {}) {
  const resultPayload = { gateStatus: 'PASSED', errors: 0 };
  const outputDigestSha256 = computePayloadDigest(resultPayload);
  return {
    backendUsed: REQUIRED_ISOLATION_BACKEND, exitCode: 0, killedByOom: false, timedOut: false,
    resultPayload, outputDigestSha256, signature: signDigest(TOKEN, outputDigestSha256), ...over,
  };
}

async function withBroker(handler, fn) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
      handler(req, res);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const env = { [URL_ENV]: `http://127.0.0.1:${server.address().port}/v1/jobs`, [TOKEN_ENV]: TOKEN };
  try { return await fn(env, seen); } finally { await new Promise((r) => server.close(r)); }
}
const reply = (obj, code = 200) => (req, res) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

describe('compute-dispatch against a local fake broker', () => {
  it('re-exports the one core definition to the website', () => {
    assert.equal(viaWebsite.dispatchToComputeBroker, dispatchToComputeBroker);
  });

  it('control: verified dispatch sends the contract spec with bearer auth and returns the payload', async () => {
    await withBroker(reply(goodReply()), async (env, seen) => {
      const out = await dispatchToComputeBroker(JOB, { env });
      assert.equal(out.status, 'VERIFIED');
      assert.equal(out.fallbackToLocal, false);
      assert.deepEqual(out.result, { gateStatus: 'PASSED', errors: 0 });
      assert.equal(seen[0].auth, `Bearer ${TOKEN}`);
      assert.equal(seen[0].body.spec.isolationBackend, REQUIRED_ISOLATION_BACKEND);
      assert.equal(seen[0].body.spec.zeroEgress, true);
    });
  });

  it('forged or missing signature is NOT CHECKED with local fallback', async () => {
    for (const signature of ['f'.repeat(64), undefined, 'zz']) {
      await withBroker(reply(goodReply({ signature })), async (env) => {
        const out = await dispatchToComputeBroker(JOB, { env });
        assert.equal(out.status, 'NOT CHECKED');
        assert.equal(out.fallbackToLocal, true);
        assert.equal(out.result, null);
      });
    }
  });

  it('tampered payload (digest mismatch) is NOT CHECKED', async () => {
    await withBroker(reply(goodReply({ resultPayload: { gateStatus: 'PASSED', errors: 99 } })), async (env) => {
      const out = await dispatchToComputeBroker(JOB, { env });
      assert.equal(out.status, 'NOT CHECKED');
      assert.equal(out.result, null);
    });
  });

  it('silent downgrade is BLOCKED with no local fallback', async () => {
    await withBroker(reply(goodReply({ backendUsed: 'docker' })), async (env) => {
      const out = await dispatchToComputeBroker(JOB, { env });
      assert.equal(out.status, 'BLOCKED');
      assert.equal(out.fallbackToLocal, false);
      assert.equal(out.result, null);
    });
  });

  it('HTTP error and unreachable broker are NOT CHECKED', async () => {
    await withBroker(reply({}, 500), async (env) => {
      assert.equal((await dispatchToComputeBroker(JOB, { env })).status, 'NOT CHECKED');
    });
    const dead = { [URL_ENV]: 'http://127.0.0.1:1/v1/jobs', [TOKEN_ENV]: TOKEN };
    const out = await dispatchToComputeBroker(JOB, { env: dead, timeoutMs: 2000 });
    assert.equal(out.status, 'NOT CHECKED');
    assert.equal(out.fallbackToLocal, true);
  });

  it('unset broker is NOT CHECKED and never calls the network', async () => {
    let called = false;
    const out = await dispatchToComputeBroker(JOB, { env: {}, fetchImpl: () => { called = true; } });
    assert.equal(out.status, 'NOT CHECKED');
    assert.equal(called, false);
  });

  it('rejects insecure or credentialed broker URLs; a contract-invalid job never leaves the process', async () => {
    assert.equal(resolveBrokerConfig({ [URL_ENV]: 'http://broker.example.com', [TOKEN_ENV]: TOKEN }).configured, false);
    assert.equal(resolveBrokerConfig({ [URL_ENV]: 'https://u:p@broker.example.com', [TOKEN_ENV]: TOKEN }).configured, false);
    assert.equal(resolveBrokerConfig({ [URL_ENV]: 'https://broker.example.com', [TOKEN_ENV]: TOKEN }).configured, true);
    let called = false;
    const env = { [URL_ENV]: 'https://broker.example.com', [TOKEN_ENV]: TOKEN };
    const out = await dispatchToComputeBroker({ ...JOB, env: { API_KEY: 'x' } }, { env, fetchImpl: () => { called = true; } });
    assert.equal(out.status, 'NOT CHECKED');
    assert.equal(called, false);
  });
});

describe('withComputeDispatch worker hook', () => {
  const local = async () => ({ modules: [], from: 'local' });

  it('control: unset broker runs locally and labels NOT CHECKED', async () => {
    const run = withComputeDispatch(local, { env: {} });
    const r = await run('https://x/y', 'quick');
    assert.equal(r.from, 'local');
    assert.equal(r.computeIsolation.status, 'NOT CHECKED');
  });

  it('configured but no snapshot falls back locally, labelled', async () => {
    await withBroker(reply(goodReply()), async (env, seen) => {
      const r = await withComputeDispatch(local, { env })('https://x/y', 'quick', {});
      assert.equal(r.from, 'local');
      assert.equal(r.computeIsolation.status, 'NOT CHECKED');
      assert.equal(seen.length, 0);
    });
  });

  it('verified dispatch replaces the local run', async () => {
    await withBroker(reply(goodReply()), async (env) => {
      const r = await withComputeDispatch(local, { env, resolveSnapshot: async () => JOB })('https://x/y', 'quick', {});
      assert.equal(r.gateStatus, 'PASSED');
      assert.equal(r.computeIsolation.status, 'VERIFIED');
    });
  });

  it('downgrade yields a NOT CHECKED scan result and never runs locally', async () => {
    await withBroker(reply(goodReply({ backendUsed: 'process' })), async (env) => {
      let ran = false;
      const run = withComputeDispatch(async () => { ran = true; return {}; }, { env, resolveSnapshot: async () => JOB });
      const r = await run('https://x/y', 'quick', {});
      assert.equal(ran, false);
      assert.equal(r.notChecked, true);
      assert.equal(r.computeIsolation.status, 'BLOCKED');
    });
  });
});

describe('GT-3.2 worker wiring', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'website/app/api/scan/worker/tick/route.ts'), 'utf8');
  it('the tick route hands the worker the dispatch-wrapped runScan (positive control)', () => {
    assert.match(src, /runScan:\s*withComputeDispatch\(runScan\)/);
  });
  it('the bare runScan is no longer handed to runWorkerTick (control)', () => {
    assert.doesNotMatch(src, /^\s*runScan,\s*$/m);
  });
});
