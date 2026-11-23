'use strict';

// A thrown engine error never reaches a customer on the four hosted scan routes
// (web + wp, JSON + stream): the response carries ONE generic sentence, and the raw error
// (path, host, token) goes to the server log only (scrubbed). Handler-level: the real route
// files run with a stub engine whose init() throws the very error a reviewer saw on /web.

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { makeTempDir } = require('./helpers/tmp-dir');

const { API_ERROR_COPY } = require('../website/app/lib/api-error');
const LEAK = "Cannot find module '/private/tmp/x/src/index.js' at db.internal.gatetest.local postgres://u:pw@10.0.1.1/gt Bearer sk_live_abcdefghijklmnop";
const FORBIDDEN = /(\/private\/|\/opt\/|db\.internal|postgres:|10\.0\.1\.1|Bearer|sk_live|Cannot find module)/;

let engineFile;
before(() => {
  engineFile = path.join(makeTempDir('gt-throwing-engine-'), 'engine.js');
  fs.writeFileSync(engineFile, [
    'class GateTest {',
    '  constructor() {}',
    `  init() { throw new Error(${JSON.stringify(LEAK)}); }`,
    '}',
    'module.exports = { GateTest };',
    '',
  ].join('\n'));
});

const mocks = () => ({
  'next/server': { NextResponse: { json: (body, init) => ({ status: (init && init.status) || 200, body }) } },
  '@/app/lib/full-report-auth': {
    resolveFullReportAccess: async () => false,
    checkFullReportAccessState: async () => ({ access: 'denied', reason: 'test: no paid session' }),
  },
  '@/app/lib/ssrf-guard': { resolveAndValidateUrl: async (u) => ({ ok: true, url: new URL(/^https?:/.test(u) ? u : `https://${u}`) }) },
  '@/app/lib/engine-build': { engineBuild: () => 'test-build' },
  '@/app/lib/engine-entry-resolver.js': { resolveEngineEntry: () => engineFile },
  '@/app/lib/reliability/url-prober': { probeUrl: async () => ({ findings: [], durationMs: 1, status: 200 }) },
  '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
  '@/app/lib/live-scan-deadline': { fetchLivePageUnderDeadline: async () => null },
  '@/app/lib/site-grade-probe': { probeTls: async () => ({ status: 'ok' }) },
  '@/app/lib/web-runtime-gate': { gateRuntimeScan: async () => ({ status: 'unavailable', reason: 'not-configured' }) },
});
const req = () => ({
  headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) },
  json: async () => ({ url: 'https://site.example' }),
});

async function withLogCaptured(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => lines.push(a.join(' '));
  try { return { value: await fn(), lines }; } finally { console.error = orig; }
}

describe('a thrown engine error: one generic sentence to the customer, the raw error to the log only', () => {
  it('POSITIVE CONTROL: the stub error really carries a path, a host, a credential URL and a token', () => {
    assert.match(LEAK, FORBIDDEN);
  });

  for (const rel of ['website/app/api/web/scan/route.ts', 'website/app/api/wp/scan/route.ts']) {
    it(`${rel}: HTTP 500 with the generic sentence`, async () => {
      const POST = loadTsRoute(rel.replace('website/', ''), mocks()).POST;
      const { value: res, lines } = await withLogCaptured(() => POST(req()));
      assert.equal(res.status, 500);
      assert.equal(typeof res.body.error, 'string');
      assert.doesNotMatch(res.body.error, FORBIDDEN);
      assert.ok(!/Scan failed:/.test(res.body.error), 'the raw message is not spliced in');
      assert.equal(res.body.error, API_ERROR_COPY.scan_failed);
      assert.ok(lines.some((l) => /cannot find module/i.test(l)), 'the raw error is in the server log (credentials redacted)');
    });
  }

  for (const rel of ['website/app/api/web/scan/stream/route.ts', 'website/app/api/wp/scan/stream/route.ts']) {
    it(`${rel}: the SSE error event carries the generic sentence`, async () => {
      const POST = loadTsRoute(rel.replace('website/', ''), mocks()).POST;
      const { value: text, lines } = await withLogCaptured(async () => (await POST(req())).text());
      const block = text.split('\n\n').find((b) => b.startsWith('event: error\n'));
      assert.ok(block, `no error event:\n${text.slice(0, 400)}`);
      const data = JSON.parse(block.slice(block.indexOf('data: ') + 6));
      assert.doesNotMatch(data.error, FORBIDDEN);
      assert.equal(data.error, API_ERROR_COPY.scan_failed);
      assert.doesNotMatch(text, FORBIDDEN, 'nothing else in the stream carries it');
      assert.ok(lines.some((l) => /cannot find module/i.test(l)));
    });
  }
});
