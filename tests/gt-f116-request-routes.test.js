'use strict';

// GT-F.116 (ADR-010 stage 3): /api/scan/preview door routes (POST /api/scan/request, GET /api/scan/request/:id) hold no
// scan execution; the worker honours a request row's free `quick` tier as a downgrade only.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const { requestTierOf, FREE_SUITE_KINDS } = require(path.join(root, 'website/app/lib/scan-enqueue-poll.js'));

const SCAN_EXECUTION = /runEngineForTier|loadRepoFiles|scan-modules|scan-executor|cli-engine-runner|withoutServerCredential/;
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('GT-F.116 request door routes hold no scan execution', () => {
  const doors = ['website/app/api/scan/request/route.ts', 'website/app/api/scan/request/[id]/route.ts'];
  for (const f of doors) {
    it(`${f} imports no scan execution`, () => {
      assert.doesNotMatch(stripComments(read(f)), SCAN_EXECUTION);
    });
  }
  it('control: an in-request route (the preview) imports the engine (the probe can see it)', () => {
    assert.match("import { runEngineForTier } from '@/app/lib/scan-engine-dispatch';", SCAN_EXECUTION);
  });
  it('the poll route exists and shapes preview rows only', () => {
    const src = read('website/app/api/scan/request/[id]/route.ts');
    assert.match(src, /req:preview:/);
    assert.match(src, /handleScanRequestGet/);
  });
  it('the anonymous door serves free-suite kinds only', () => {
    assert.deepEqual([...FREE_SUITE_KINDS].sort(), ['playground', 'preview']);
    assert.match(read('website/app/api/scan/request/route.ts'), /FREE_SUITE_KINDS\.includes\(kind\)/);
  });
});

describe('GT-F.116 requestTierOf: downgrade only', () => {
  it('a request row asking for quick runs quick', () => {
    assert.equal(requestTierOf({ requestKind: 'preview', tier: 'quick' }, 'deterministic'), 'quick');
  });
  it('control: a paid tier asked for by a request row never widens the run', () => {
    assert.equal(requestTierOf({ requestKind: 'preview', tier: 'forensic' }, 'deterministic'), 'deterministic');
  });
  it('control: quick without a request kind (a v1 API row) keeps the worker tier', () => {
    assert.equal(requestTierOf({ tier: 'quick' }, 'deterministic'), 'deterministic');
    assert.equal(requestTierOf(null, 'deterministic'), 'deterministic');
    assert.equal(requestTierOf({ requestKind: 'stripe', tier: 'quick' }, 'deterministic'), 'deterministic');
  });
});
