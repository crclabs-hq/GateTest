'use strict';

// The placeholder commit digest for API-submitted scans: one definition, 40 hex,
// deterministic, and not SHA-1 (Gluecron's merge-time scan flags weak-crypto).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { placeholderSha } = require('../website/app/lib/placeholder-sha');

const ROOT = path.resolve(__dirname, '..');

describe('placeholderSha', () => {
  it('is 40 lowercase hex and deterministic', () => {
    const a = placeholderSha('https://github.com/o/r@main');
    assert.match(a, /^[0-9a-f]{40}$/);
    assert.equal(a, placeholderSha('https://github.com/o/r@main'));
  });
  it('control: different input, different digest; and it is not SHA-1', () => {
    const input = 'https://github.com/o/r';
    assert.notEqual(placeholderSha(input), placeholderSha(`${input}@dev`));
    assert.notEqual(placeholderSha(input), crypto.createHash('sha1').update(input).digest('hex'));
  });
  it('both v1 scan routes use it and no v1 route hashes with SHA-1', () => {
    for (const rel of ['website/app/api/v1/scans/route.ts', 'website/app/api/v1/gates/forensic-scan/route.ts']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /placeholderSha\(/, rel);
      assert.doesNotMatch(src, /createHash\(\s*["']sha1["']/, rel);
    }
  });
});
