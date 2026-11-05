'use strict';
/**
 * The estate registry (ADR-012): it parses, validates, has no duplicate and no
 * box address. Control pairs: the committed registry is sound; each defect
 * (duplicate, IP address, bad repo, missing brand) is reported by name.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { estateRepos, findEstateRepo, validateRegistry } = require('../website/app/lib/estate-repos');

const WANTED = [
  'ccantynz/tallrig', 'ccantynz/Gluecron.com', 'ccantynz/alecrae.com', 'ccantynz/davenroe',
  'ccantynz/verom-ai-immigration-compliance', 'ccantynz/voxlen', 'ccantynz/Zoobicon', 'ccantynz/zoobicon.com',
  'ccantynz/marcoreid.com', 'ccantynz/marco-demo', 'ccantynz/jarvis-platform', 'ccantynz/gatetest',
];

describe('estate registry', () => {
  it('NEGATIVE: the committed registry is sound', () => {
    assert.deepEqual(validateRegistry({ repos: estateRepos() }), []);
  });
  it('lists every estate repo Craig named, each on gluecron', () => {
    const got = estateRepos();
    for (const r of WANTED) assert.ok(got.some((e) => e.repo === r && e.host === 'gluecron'), `missing ${r}`);
    assert.equal(got.length, WANTED.length);
  });
  it('carries the new brand names for the two renamed platforms', () => {
    assert.equal(findEstateRepo('gluecron', 'ccantynz/Gluecron.com').brand, 'Merjax');
    assert.equal(findEstateRepo('gluecron', 'ccantynz/alecrae.com').brand, 'Sazvy');
  });
  it('matches case-insensitively and treats unknown as not estate', () => {
    assert.ok(findEstateRepo('gluecron', 'CCANTYNZ/Tallrig'));
    assert.equal(findEstateRepo('gluecron', 'customer/app'), null);
    assert.equal(findEstateRepo('github', 'ccantynz/tallrig'), null);
  });
  it('POSITIVE: each defect is reported', () => {
    const ok = { host: 'gluecron', repo: 'a/b', brand: 'B' };
    assert.ok(validateRegistry({ repos: [ok, { ...ok, repo: 'A/B' }] }).some((p) => /duplicates/.test(p)));
    assert.ok(validateRegistry({ repos: [{ ...ok, site: 'https://10.0.0.1' }] }).some((p) => /IP address/.test(p)));
    assert.ok(validateRegistry({ repos: [{ ...ok, repo: 'nope' }] }).some((p) => /owner\/name/.test(p)));
    assert.ok(validateRegistry({ repos: [{ host: 'gluecron', repo: 'a/b' }] }).some((p) => /brand/.test(p)));
    assert.ok(validateRegistry({ repos: [] }).length > 0);
  });
});
