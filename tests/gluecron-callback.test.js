// ============================================================================
// GLUECRON CALLBACK TEST — Finding 3 (async scan-result callback)
// ============================================================================
// Verifies the GateTest → Gluecron scan-result callback matches the wire
// contract at /home/user/Gluecron.com/GATETEST_HOOK.md exactly:
//   - POST to GLUECRON_CALLBACK_URL
//   - Authorization: Bearer <GLUECRON_CALLBACK_SECRET>
//   - Content-Type: application/json
//   - Body shape: { repository, sha, ref, status, summary, details, durationMs }
// And that callback failure NEVER throws — the sync /api/scan/run response
// must not break if Gluecron is unreachable.
// ============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const {
  buildGluecronPayload,
  sendGluecronCallback,
} = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'gluecron-callback.js'));

const TEST_URL = 'https://gluecron.example.test/api/hooks/gatetest';
const TEST_SECRET = 'test-bearer-token-0123456789abcdef';

function sampleScanResult({ error, issues = 0, modules = 3, duration = 4200 } = {}) {
  const mods = [];
  for (let i = 0; i < modules; i++) {
    mods.push({
      name: `module_${i}`,
      status: i === 0 && issues > 0 ? 'failed' : 'passed',
      checks: 10,
      issues: i === 0 ? issues : 0,
      duration: 100,
    });
  }
  return {
    modules: mods,
    totalIssues: issues,
    duration,
    authSource: 'github-app',
    ...(error ? { error } : {}),
  };
}

describe('buildGluecronPayload', () => {
  it('builds a "passed" payload when scan has zero issues and no error', () => {
    const payload = buildGluecronPayload({
      repository: 'alice/webapp',
      sha: '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b',
      scanResult: sampleScanResult({ issues: 0 }),
    });
    assert.strictEqual(payload.repository, 'alice/webapp');
    assert.strictEqual(payload.sha, '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b');
    assert.strictEqual(payload.ref, 'refs/heads/main', 'default ref');
    assert.strictEqual(payload.status, 'passed');
    assert.ok(typeof payload.summary === 'string' && payload.summary.length > 0);
    assert.ok(payload.details && typeof payload.details === 'object');
    assert.strictEqual(payload.durationMs, 4200);
  });

  it('builds a "failed" payload when totalIssues > 0', () => {
    const payload = buildGluecronPayload({
      repository: 'alice/webapp',
      sha: 'a'.repeat(40),
      scanResult: sampleScanResult({ issues: 7 }),
    });
    assert.strictEqual(payload.status, 'failed');
    assert.match(payload.summary, /7/);
  });

  it('builds an "error" payload when the scan reports an error', () => {
    const payload = buildGluecronPayload({
      repository: 'alice/webapp',
      sha: 'b'.repeat(40),
      scanResult: sampleScanResult({ error: 'Cannot access repo: 404' }),
    });
    assert.strictEqual(payload.status, 'error');
    assert.match(payload.summary, /could not complete on this scan/);
    assert.doesNotMatch(payload.summary, /Cannot access|404/, 'the engine text is not printed');
  });

  it('honours an explicit ref', () => {
    const payload = buildGluecronPayload({
      repository: 'alice/webapp',
      sha: 'c'.repeat(40),
      ref: 'refs/heads/feature-branch',
      scanResult: sampleScanResult(),
    });
    assert.strictEqual(payload.ref, 'refs/heads/feature-branch');
  });
});

describe('sendGluecronCallback — POST contract', () => {
  it('POSTs to GLUECRON_CALLBACK_URL with Bearer auth and JSON body', async () => {
    const calls = [];
    const fakeFetch = async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200 };
    };

    const result = await sendGluecronCallback({
      repository: 'alice/webapp',
      sha: 'd'.repeat(40),
      ref: 'refs/heads/main',
      scanResult: sampleScanResult({ issues: 0 }),
      fetchImpl: fakeFetch,
      env: {
        GLUECRON_CALLBACK_URL: TEST_URL,
        GLUECRON_CALLBACK_SECRET: TEST_SECRET,
      },
    });

    assert.strictEqual(result.sent, true);
    assert.strictEqual(calls.length, 1);

    const [call] = calls;
    assert.strictEqual(call.url, TEST_URL, 'POST URL matches GLUECRON_CALLBACK_URL');
    assert.strictEqual(call.init.method, 'POST');
    assert.strictEqual(
      call.init.headers.Authorization,
      `Bearer ${TEST_SECRET}`,
      'Authorization: Bearer <GLUECRON_CALLBACK_SECRET>',
    );
    assert.strictEqual(call.init.headers['Content-Type'], 'application/json');

    const body = JSON.parse(call.init.body);
    // Wire-spec field set (see GATETEST_HOOK.md)
    for (const field of ['repository', 'sha', 'ref', 'status', 'summary', 'details', 'durationMs']) {
      assert.ok(field in body, `body missing required field: ${field}`);
    }
    assert.strictEqual(body.repository, 'alice/webapp');
    assert.strictEqual(body.sha.length, 40);
    assert.strictEqual(body.ref, 'refs/heads/main');
    assert.ok(['passed', 'failed', 'error'].includes(body.status));
    assert.strictEqual(typeof body.summary, 'string');
    assert.strictEqual(typeof body.details, 'object');
    assert.strictEqual(typeof body.durationMs, 'number');
  });

  it('skips the POST (no fetch call) when env vars are missing', async () => {
    let called = 0;
    const fakeFetch = async () => {
      called += 1;
      return { ok: true, status: 200 };
    };

    const result = await sendGluecronCallback({
      repository: 'alice/webapp',
      sha: 'e'.repeat(40),
      scanResult: sampleScanResult(),
      fetchImpl: fakeFetch,
      env: {}, // neither URL nor SECRET set
    });

    assert.strictEqual(result.sent, false);
    assert.strictEqual(result.reason, 'missing-config');
    assert.strictEqual(called, 0, 'fetch must not be called when config is missing');
  });
});

describe('sendGluecronCallback — error swallowing', () => {
  it('does NOT throw when fetch rejects', async () => {
    const boomFetch = async () => {
      throw new Error('ECONNREFUSED — Gluecron unreachable');
    };

    // If this throws, the scan-run route would crash. The contract says it
    // must resolve to a { sent: false } object without bubbling the error up.
    const result = await sendGluecronCallback({
      repository: 'alice/webapp',
      sha: 'f'.repeat(40),
      scanResult: sampleScanResult(),
      fetchImpl: boomFetch,
      env: {
        GLUECRON_CALLBACK_URL: TEST_URL,
        GLUECRON_CALLBACK_SECRET: TEST_SECRET,
      },
    });

    assert.strictEqual(result.sent, false);
    assert.strictEqual(result.reason, 'fetch-error');
  });

  it('does NOT throw when fetch returns a non-OK response', async () => {
    const badFetch = async () => ({ ok: false, status: 500 });

    const result = await sendGluecronCallback({
      repository: 'alice/webapp',
      sha: '1'.repeat(40),
      scanResult: sampleScanResult(),
      fetchImpl: badFetch,
      env: {
        GLUECRON_CALLBACK_URL: TEST_URL,
        GLUECRON_CALLBACK_SECRET: TEST_SECRET,
      },
    });

    assert.strictEqual(result.sent, false);
    assert.strictEqual(result.reason, 'non-ok');
    assert.strictEqual(result.status, 500);
  });

  it('works with a mocked globalThis.fetch (no fetchImpl override)', async () => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 204 };
    };
    try {
      const result = await sendGluecronCallback({
        repository: 'alice/webapp',
        sha: '2'.repeat(40),
        scanResult: sampleScanResult(),
        env: {
          GLUECRON_CALLBACK_URL: TEST_URL,
          GLUECRON_CALLBACK_SECRET: TEST_SECRET,
        },
      });
      assert.strictEqual(result.sent, true);
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].url, TEST_URL);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

// -----------------------------------------------------------------------------
// Both env spellings must work. The deleted gluecron-callback.ts read
// GLUECRON_URL + GATETEST_CALLBACK_SECRET; this file read GLUECRON_CALLBACK_URL
// + GLUECRON_CALLBACK_SECRET; /api/scan/run gated on the latter and then called
// the former. Whichever pair an operator set, half the code stayed silent.
// -----------------------------------------------------------------------------
describe('sendGluecronCallback — env spellings', () => {
  const { resolveCallbackTarget } = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'gluecron-callback.js'));
  const result = { status: 'complete', totalIssues: 0, modules: [] };

  it('GLUECRON_URL + GATETEST_CALLBACK_SECRET (the .ts pair) posts to /api/hooks/gatetest', async () => {
    const calls = [];
    const r = await sendGluecronCallback({
      repository: 'o/r', sha: 'a'.repeat(40), scanResult: result,
      env: { GLUECRON_URL: 'https://gluecron.example.com/', GATETEST_CALLBACK_SECRET: 's3' },
      fetchImpl: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 }; },
    });
    assert.strictEqual(r.sent, true);
    assert.strictEqual(calls[0].url, 'https://gluecron.example.com/api/hooks/gatetest');
    assert.strictEqual(calls[0].init.headers.Authorization, 'Bearer s3');
  });

  it('GATETEST_HMAC_SECRET alone signs the body with X-GateTest-Signature', async () => {
    const crypto = require('crypto');
    const calls = [];
    const r = await sendGluecronCallback({
      repository: 'o/r', sha: 'a'.repeat(40), scanResult: result,
      env: { GLUECRON_CALLBACK_URL: 'https://g/api/hooks/gatetest', GATETEST_HMAC_SECRET: 'k' },
      fetchImpl: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 }; },
    });
    assert.strictEqual(r.sent, true);
    const expected = 'sha256=' + crypto.createHmac('sha256', 'k').update(calls[0].init.body).digest('hex');
    assert.strictEqual(calls[0].init.headers['X-GateTest-Signature'], expected);
    assert.strictEqual(calls[0].init.headers.Authorization, undefined);
  });

  it('a URL with no credential, or a credential with no URL, is missing-config', () => {
    assert.strictEqual(resolveCallbackTarget({ GLUECRON_URL: 'https://g' }), null);
    assert.strictEqual(resolveCallbackTarget({ GLUECRON_CALLBACK_SECRET: 'x' }), null);
    assert.strictEqual(resolveCallbackTarget({ GLUECRON_URL: 'not a url', GLUECRON_CALLBACK_SECRET: 'x' }), null);
  });
});

describe('buildGluecronPayload — a budget-cut scan is never "N modules passed"', () => {
  const cutResult = (status, ran, intended) => ({
    status: 'complete', totalIssues: 0, duration: 100, engine: 'cli',
    modules: Array.from({ length: ran }, (_, i) => ({ name: `m${i}`, status: 'passed', checks: 1, issues: 0, duration: 1 })),
    findings: [], findingSummary: { total: 0, blocking: 0, softErrors: 0 },
    engineMeta: { gateStatus: status, deferred: [], budget: { seconds: 240, intended, ran, deferredCount: intended - ran, deferred: [] } },
  });
  const sha = 'a'.repeat(40);

  it('PARTIAL: status is "error" (the receiver has no not-checked value; "error" is could-not-judge, and we never fail a push for our own time-out) and the summary says partial', () => {
    const p = buildGluecronPayload({ repository: 'o/r', sha, scanResult: cutResult('PARTIAL', 35, 42) });
    assert.strictEqual(p.status, 'error');
    assert.match(p.summary, /Partial: 35 of 42 modules ran and none blocked; 7 never started before the 240s budget ran out — this is not a pass\./);
    assert.doesNotMatch(p.summary, /modules? passed/);
  });

  it('NOT_CHECKED: the summary says nothing was inspected', () => {
    const p = buildGluecronPayload({ repository: 'o/r', sha, scanResult: cutResult('NOT_CHECKED', 0, 42) });
    assert.strictEqual(p.status, 'error');
    assert.match(p.summary, /Not checked: the 240s budget ran out before any of 42 modules started/);
    assert.doesNotMatch(p.summary, /0 modules passed/);
  });

  it('CONTROL: a PASSED run keeps the exact old summary', () => {
    const r = cutResult('PASSED', 3, 3);
    r.engineMeta = { gateStatus: 'PASSED', deferred: [] };
    const p = buildGluecronPayload({ repository: 'o/r', sha, scanResult: r });
    assert.strictEqual(p.status, 'passed');
    assert.strictEqual(p.summary, '3 modules passed, 0 issues');
  });
});
