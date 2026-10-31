'use strict';

// GT-F.26: how many planted logic bugs the quick gate catches is MEASURED by
// scripts/quick-gate-mutation.js and pinned here. The recorded numbers are
// generated; this test only checks they are consistent with the script's own
// inputs and that `caught` never falls below the recorded floor.
// Positive control: the same harness must flag a planted syntax error, so a
// recorded 0 means "not caught", not "the harness cannot see anything".

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const qgm = require('../scripts/quick-gate-mutation');
const rec = JSON.parse(fs.readFileSync(qgm.OUT, 'utf8'));

describe('quick-gate mutation record', () => {
  it('was generated from the current fixture and bug list', () => {
    assert.equal(rec.inputsSha, qgm.inputsSha(), 'fixture or bugs changed: run node scripts/quick-gate-mutation.js --write');
    assert.deepEqual(rec.bugs.map((b) => b.id), qgm.BUGS.map((b) => b.id));
  });

  it('has counts that agree with its own per-bug rows', () => {
    assert.equal(rec.planted, rec.bugs.length);
    assert.equal(rec.caught, rec.bugs.filter((b) => b.caught).length);
    assert.deepEqual(rec.notCovered, rec.bugs.filter((b) => !b.caught).map((b) => b.id));
    assert.match(rec.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(rec.commit, /^[0-9a-f]{40}$/);
  });

  it('only ratchets up: caught is at or above the recorded floor', () => {
    assert.ok(rec.caught >= rec.floor, `caught ${rec.caught} fell below floor ${rec.floor}`);
  });
});

describe('the harness can see a change (positive control)', () => {
  it('flags a planted syntax error the clean fixture does not have', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qgm-test-'));
    try {
      qgm.writeTree(dir, qgm.FIXTURE);
      const clean = new Set(qgm.scan(dir));
      qgm.writeTree(dir, { 'lib.js': qgm.FIXTURE['lib.js'].replace('return sum;', 'return sum +;') });
      assert.ok(qgm.scan(dir).some((k) => !clean.has(k)), 'a syntax error must add a finding');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
