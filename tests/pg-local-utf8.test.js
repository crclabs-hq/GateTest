'use strict';

// The throwaway PostgreSQL every *-pg heavy test runs on is created in UTF8,
// whatever the runner's locale. Under LANG=C initdb otherwise picks SQL_ASCII,
// where length() counts bytes: the heavy neon-to-local test then read 645000
// (15 bytes x 43000) for 'lorem ipsum é ' x 43000, which is 602000 characters
// (repair issue #22365, heavy shard 3 of 3 on main).

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { initdbArgs } = require('./helpers/pg-local');

describe('pg-local creates its cluster in UTF8', () => {
  it('passes -E UTF8 to initdb, so the encoding never comes from the runner locale', () => {
    const args = initdbArgs('/tmp/gt-pg-x/data');
    const at = args.indexOf('-E');
    assert.ok(at >= 0, `initdb args carry no -E: ${args.join(' ')}`);
    assert.strictEqual(args[at + 1], 'UTF8');
  });

  it('keeps the data directory, trust auth and the gt superuser it always had', () => {
    const args = initdbArgs('/tmp/gt-pg-x/data');
    assert.deepStrictEqual(args.slice(0, 6), ['-D', '/tmp/gt-pg-x/data', '-A', 'trust', '-U', 'gt']);
    assert.ok(args.includes('--no-sync'));
  });
});
