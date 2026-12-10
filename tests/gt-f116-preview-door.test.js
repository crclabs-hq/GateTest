'use strict';

// GT-F.116 (ADR-010 stage 3): POST /api/scan/preview no longer scans in the request. Its route file
// imports no engine and no repo reader, enqueues through the door, and answers 202 with a poll URL.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadRoute } = require('./helpers/route-harness');
const { isGitRepoUrl, isMerjaxRepoUrl, isDoorRepoUrl } = require('../website/app/lib/git-repo-url');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
// What would put an engine run or a repo read back inside a request.
const ENGINE_IMPORT = /runEngineForTier|loadRepoFiles|loadGitlabRepoFiles|runScan\b|scan-executor|cli-engine-runner|engine-thread|scan-modules|gluecron-client|withoutServerCredential/;  // retired-ok: compatibility identifier
const hasEngineImport = (src) => src.split('\n').some((l) => /\b(import|require)\b/.test(l) && ENGINE_IMPORT.test(l));

describe('GT-F.116: the preview route holds no engine', () => {
  it('POSITIVE CONTROL: the detector fires on the old in-request shape', () => {
    assert.equal(hasEngineImport('import { runEngineForTier, hostedModulesForTier } from "@/app/lib/scan-engine-dispatch";'), true);
    assert.equal(hasEngineImport('import { loadRepoFiles } from "@/app/lib/gluecron-client";'), true);  // retired-ok: compatibility identifier
    assert.equal(hasEngineImport('const x = require("@/app/lib/scan-executor");'), true);
    assert.equal(hasEngineImport('import { handleScanRequestPost } from "@/app/lib/scan-request-handlers";'), false);
  });

  it('the route file imports no engine, repo reader or executor, and never calls one', () => {
    const src = read('website/app/api/scan/preview/route.ts');
    assert.equal(hasEngineImport(src), false);
    assert.doesNotMatch(src, /runEngineForTier\(|loadRepoFiles\(|runScan\(/);
    assert.match(src, /handleScanRequestPost\(/);
  });

  it('the poll route and the shaper hold no engine either', () => {
    for (const rel of ['website/app/api/scan/request/[id]/route.ts', 'website/app/api/scan/request/route.ts', 'website/app/lib/preview-result-shape.ts']) {
      assert.equal(hasEngineImport(read(rel)), false, rel);
    }
  });

  it('POST enqueues and answers 202 with the poll URL, scanning nothing', async () => {
    const calls = [];
    const { POST } = loadRoute('website/app/api/scan/preview/route.ts', {
      '@/app/lib/free-suite-limit': { createFreeSuiteGuard: () => async () => ({ allowed: true }), freeSuiteLimitWords: () => '', FREE_SUITE_RATE_LIMIT_MS: 0 },
      '@/app/lib/scan-request-handlers': { handleScanRequestPost: async (a) => { calls.push(a); return { status: 202, body: { ok: true, state: 'queued', id: 'req:preview:abc', pollUrl: '/api/scan/request/req:preview:abc' }, headers: { 'Cache-Control': 'no-store' } }; } },
      '@/app/lib/db': { getDb: () => () => null },
    });
    const res = await POST({ headers: { get: () => '203.0.113.5' }, json: async () => ({ repoUrl: 'https://merjax.com/o/r' }) });
    assert.equal(res.status, 202);
    const body = await res.json();
    assert.equal(body.pollUrl, '/api/scan/request/req:preview:abc');
    assert.equal(body.findings, undefined, 'no result in the enqueue answer');
    assert.deepEqual([calls[0].kind, calls[0].body.tier, calls[0].body.repoUrl], ['preview', 'quick', 'https://merjax.com/o/r']);
  });

  it('a door refusal keeps the preview error shape (error, code, hint)', async () => {
    const { POST } = loadRoute('website/app/api/scan/preview/route.ts', {
      '@/app/lib/free-suite-limit': { createFreeSuiteGuard: () => async () => ({ allowed: true }), freeSuiteLimitWords: () => '', FREE_SUITE_RATE_LIMIT_MS: 0 },
      '@/app/lib/scan-request-handlers': { handleScanRequestPost: async () => ({ status: 429, body: { ok: false, state: 'refused', code: 'too-many-in-flight' }, headers: { 'Retry-After': '10' } }) },
      '@/app/lib/db': { getDb: () => () => null },
    });
    const res = await POST({ headers: { get: () => '203.0.113.6' }, json: async () => ({ repoUrl: 'https://github.com/o/r' }) });
    assert.equal(res.status, 429);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.code, 'too-many-in-flight');
    assert.ok(body.error && body.hint);
  });
});

describe('GT-F.116: which urls the worker may fetch', () => {
  it('Merjax (both names) is a door url, not a plain git url; hosts are exact, never substrings', () => {
    for (const u of ['https://merjax.com/o/r', 'https://www.merjax.com/o/r', 'https://gluecron.com/o/r']) {  // retired-ok: compatibility identifier
      assert.equal(isMerjaxRepoUrl(u), true, u);
      assert.equal(isDoorRepoUrl(u), true, u);
      assert.equal(isGitRepoUrl(u), false, `${u}: the plain worker classifier is unchanged`);
    }
    for (const u of ['https://merjax.com.evil.example/o/r', 'https://evil.example/merjax.com/o/r', 'https://user@merjax.com/o/r', 'https://merjax.com:8443/o/r', 'https://merjax.com/o', 'ftp://merjax.com/o/r']) {
      assert.equal(isMerjaxRepoUrl(u), false, u);
      assert.equal(isDoorRepoUrl(u), false, u);
    }
    assert.equal(isDoorRepoUrl('https://github.com/o/r'), true, 'control: GitHub still admitted');
  });
});
