'use strict';

// scripts/real-world-precision.js — the corpus gate's cleanup must never
// override its verdict. On CI (2026-09-05) a Gradle daemon left behind by a
// timed-out test run kept writing into the clone directory; `rmSync` threw
// ENOTEMPTY and a gate that had PASSED on all sixteen repos exited 1.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { removeTmp, ratchetManifest } = require('../scripts/real-world-precision');

describe('real-world-precision — removeTmp', () => {
  it('removes a clone directory and reports success', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rw-rm-'));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
    assert.equal(removeTmp(dir), true);
    assert.equal(fs.existsSync(dir), false);
  });

  it('never throws when the directory cannot be removed — the verdict stands', () => {
    const original = fs.rmSync;
    const written = [];
    const originalWrite = process.stderr.write;
    fs.rmSync = () => { const e = new Error('ENOTEMPTY: directory not empty'); e.code = 'ENOTEMPTY'; throw e; };
    process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
    try {
      assert.equal(removeTmp('/tmp/gt-realworld-busy'), false);
    } finally {
      fs.rmSync = original;
      process.stderr.write = originalWrite;
    }
    assert.match(written.join(''), /the verdict above stands/);
  });
});

// The Fifty, move 06: ceilings ratchet on a schedule. The nightly runs the
// corpus with --ratchet; every ceiling above its measured count comes down to
// it, nothing goes up, floors are never touched.
describe('real-world-precision — ratchetManifest', () => {
  const manifest = () => ({ repos: [
    { name: 'express', maxBlocking: 3 },
    { name: 'hono', maxBlocking: 27 },
    { name: 'NodeGoat', minBlocking: 40 },
  ] });
  it('lowers a ceiling to the measured count and reports the change', () => {
    const m = manifest();
    const changes = ratchetManifest(m, [{ name: 'express', blocking: 0 }, { name: 'hono', blocking: 27 }, { name: 'NodeGoat', blocking: 57 }]);
    assert.deepEqual(changes, [{ name: 'express', from: 3, to: 0 }]);
    assert.equal(m.repos[0].maxBlocking, 0);
    assert.equal(m.repos[1].maxBlocking, 27);
  });
  it('NEVER raises a ceiling, never touches a floor, ignores repos it did not measure', () => {
    const m = manifest();
    const changes = ratchetManifest(m, [{ name: 'express', blocking: 9 }, { name: 'NodeGoat', blocking: 10 }]);
    assert.deepEqual(changes, []);
    assert.equal(m.repos[0].maxBlocking, 3);
    assert.equal(m.repos[1].maxBlocking, 27);
    assert.equal(m.repos[2].minBlocking, 40);
    assert.equal(m.repos[2].maxBlocking, undefined);
  });
  it('with a stamp, records why each LOWERED ceiling has its value — and only those', () => {
    const m = manifest();
    ratchetManifest(m, [{ name: 'express', blocking: 1 }, { name: 'hono', blocking: 27 }], '2026-10-25, run 6');
    assert.equal(m.repos[0].ceilingReason, '2026-10-25, run 6: ratcheted 3 -> 1, the measured blocking count (ceiling = count; never raised).');
    assert.equal(m.repos[1].ceilingReason, undefined, 'an unchanged ceiling keeps whatever reason it had');
    assert.equal(m.repos[2].ceilingReason, undefined, 'a floor is never stamped as a ceiling');
  });
});

// The 2026-10-25 ratchet: every ceiling in the shipped manifest says when and
// from which run it was set, the way NodeGoat's floorReason does.
describe('reliability-corpus/real-world.json — every ceiling is traceable', () => {
  const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'reliability-corpus', 'real-world.json'), 'utf8'));
  for (const r of shipped.repos.filter((x) => typeof x.maxBlocking === 'number')) {
    it(`${r.name}: ceilingReason names a date and a measurement`, () => {
      assert.equal(typeof r.ceilingReason, 'string', `${r.name} has a ceiling with no recorded reason`);
      assert.match(r.ceilingReason, /^\d{4}-\d{2}-\d{2}/, 'starts with the date it was set');
      assert.match(r.ceilingReason, new RegExp(`(?:->|→) ${r.maxBlocking}\\b`), 'names the value it was set to');
      assert.match(r.ceilingReason, /run|measured/i, 'names the measurement it came from');
    });
  }
});
