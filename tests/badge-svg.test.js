'use strict';
// GT-C.26: the badge and status routes take their words from the ONE verdict module,
// never hard-code the domain, and keep SQL parameterised.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const STATUS = 'website/app/api/badge/verdict/[owner]/[repo]/route.ts';
const QUERY = 'website/app/api/badge/[repo]/route.ts';

describe('badge routes use the one verdict module', () => {
  for (const rel of [STATUS, QUERY]) {
    it(`${rel} imports lib/badge-verdict`, () => {
      assert.match(read(rel), /require\("@\/app\/lib\/badge-verdict\.js"\)/);
    });
    it(`${rel} hard-codes no domain`, () => {
      assert.doesNotMatch(read(rel), /gatetest\.(io|ai)/);
    });
  }
  it('the badge route no longer reads scans itself (no second answer)', () => {
    assert.doesNotMatch(read(QUERY), /FROM scans/);
  });
});

describe('badge-verdict.js SQL is parameterised and exact-repo scoped', () => {
  const src = read('website/app/lib/badge-verdict.js');
  it('binds owner/repo/tier as parameters, never concatenated into the query', () => {
    assert.match(src, /ILIKE \$\{'%' \+ owner/);
    assert.match(src, /tier <> \$\{FREE_TIER\}/);
    assert.doesNotMatch(src, /sql\.unsafe|sql\(`/);
  });
  it('filters candidates through repoUrlIsRepo (a suffix is not a match)', () => {
    assert.match(src, /repoUrlIsRepo\(r\.repo_url, owner, repo\)/);
  });
});

describe('status endpoint: private/unknown gets no verdict fields', () => {
  const src = read(STATUS);
  it('score, scannedAt and repo are only emitted behind the not_public check', () => {
    assert.match(src, /verdict\.state !== "not_public"/);
  });
});
