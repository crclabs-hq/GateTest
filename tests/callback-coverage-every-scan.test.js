// Verdict coverage v2: `coverage` on every callback with a scan result, `error` (not `pending`)
// for a final could-not-judge read. (pullRequestNumber is owned by gluecron-callback-pr-number-scope.test.js.)
// Shape pinned by docs/contracts/verdict-coverage.v2.json.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const lib = (f) => require(path.resolve(__dirname, '..', 'website', 'app', 'lib', f));
const { buildGluecronPayload } = lib('gluecron-callback.js');
const fx = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'contracts', 'verdict-coverage.v2.json'), 'utf8'));
const SHA = 'a'.repeat(40);
const build = (scanResult, extra = {}) => buildGluecronPayload({ repository: 'o/r', sha: SHA, scanResult, ...extra });
const example = (name) => fx.examples.find((e) => e.name === name);

describe('verdict-coverage.v2 contract examples', () => {
  for (const ex of fx.examples) {
    it(`builder output equals the "${ex.name}" example`, () => {
      const p = build(ex.scanResult, ex.pullRequestNumber ? { pullRequestNumber: ex.pullRequestNumber } : {});
      assert.strictEqual(p.status, ex.expect.status);
      assert.deepStrictEqual(p.coverage, ex.expect.coverage);
      assert.strictEqual(p.pullRequestNumber, ex.expect.pullRequestNumber);
    });
  }
});

describe('coverage scope and attribution (control pairs)', () => {
  it('a diff scan is scope diff; the same result without the diff meta is scope full', () => {
    const ex = example('diff');
    assert.strictEqual(build(ex.scanResult).coverage.scope, 'diff');
    const { diffScope, ...meta } = ex.scanResult.engineMeta;
    assert.strictEqual(build({ ...ex.scanResult, engineMeta: meta }).coverage.scope, 'full');
  });
  it('fallback-full with the base loaded is full/base with its reason; without a fallback there is no reason key', () => {
    const c = build(example('full+base').scanResult).coverage;
    assert.deepStrictEqual([c.scope, c.attribution, c.fallbackReason], ['full', 'base', 'one_hop_too_large']);
    assert.ok(!('fallbackReason' in build({ ...example('full+base').scanResult, engineMeta: {} }).coverage));
  });
  it('base unreadable is base_unreadable; no base is none', () => {
    assert.strictEqual(build(example('base_unreadable').scanResult).coverage.attribution, 'base_unreadable');
    const { baseRef, changedFiles, ...noBase } = example('base_unreadable').scanResult;
    assert.strictEqual(build(noBase).coverage.attribution, 'none');
  });
  it('an error result carries no coverage', () => {
    assert.ok(!('coverage' in build({ error: 'boom' })));
    assert.ok(!('coverage' in build(null)));
  });
});

describe('changedAllRead on a capped full read (Merjax #9330 passes a capped full/base read only with true)', () => {
  const capped = (extra) => build({ status: 'complete', totalIssues: 0, modules: [{}], duration: 5, baseRef: 'b'.repeat(40), changedFiles: 3, filesAnalysed: 4000, filesInRepo: 8274, ...extra }).coverage;
  it('true and false are carried as given', () => {
    assert.strictEqual(capped({ changedAllRead: true }).changedAllRead, true);
    assert.strictEqual(capped({ changedAllRead: false }).changedAllRead, false);
  });
  it('control: unknown (null or absent) is omitted, never sent as true', () => {
    assert.ok(!('changedAllRead' in capped({ changedAllRead: null })));
    assert.ok(!('changedAllRead' in capped({})));
  });
});

describe('status for a partial read', () => {
  const partial = example('partial-to-error').scanResult;
  it('a final deadline-partial read is error, never pending', () => {
    assert.strictEqual(build(partial).status, 'error');
  });
  it('control: the interim callback while the re-read is queued stays pending', () => {
    assert.strictEqual(build(partial, { readRetrying: true }).status, 'pending');
  });
});
