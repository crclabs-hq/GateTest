'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { plural, bandCount } = require('../website/app/lib/plural');

describe('plural: one helper for every count', () => {
  it('one is singular, everything else plural (zero included)', () => {
    assert.equal(plural(1, 'finding'), '1 finding');
    assert.equal(plural(0, 'finding'), '0 findings');
    assert.equal(plural(2, 'check'), '2 checks');
    assert.equal(plural(2, 'query', 'queries'), '2 queries');
  });
  it('control: a non-number never prints "NaN findings"', () => {
    assert.equal(plural(NaN, 'finding'), '0 findings');
    assert.equal(plural(undefined, 'finding'), '0 findings');
  });
  it('band counts use the severity map words with correct plurals', () => {
    assert.equal(bandCount(1, 'warning'), '1 warning');
    assert.equal(bandCount(3, 'warning'), '3 warnings');
    assert.equal(bandCount(1, 'held'), '1 error, not blocking');
    assert.equal(bandCount(2, 'held'), '2 errors, not blocking');
    assert.equal(bandCount(4, 'blocking'), '4 blocking');
    assert.equal(bandCount(1, 'info'), '1 info');
  });
  it('the playground page and progress no longer build counts by hand', () => {
    const page = fs.readFileSync(path.join(__dirname, '..', 'website/app/playground/page.tsx'), 'utf8');
    assert.doesNotMatch(page, /finding\$\{[^}]*!== 1 \? "s"/);
    assert.doesNotMatch(page, /\{mod\.checks\} checks/);
    assert.match(page, /plural\(mod\.checks, "check"\)/);
  });
});
