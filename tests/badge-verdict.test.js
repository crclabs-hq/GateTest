'use strict';
// GT-C.26: the public badge / status verdict, four honest states plus not-public.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const bv = require('../website/app/lib/badge-verdict.js');

const NOW = Date.parse('2026-12-10T12:00:00Z');
const DAY = 86400000;
const iso = (ago) => new Date(NOW - ago).toISOString();
const mod = (o) => ({ name: 'm', status: 'passed', checks: 3, issues: 0, duration: 1, ...o });
const row = (o) => ({ score: 100, results: [mod({}), mod({})], completed_at: iso(DAY), ...o });

describe('verdictOfRow: the four states', () => {
  it('latest complete scan with nothing found is passed', () => {
    const v = bv.verdictOfRow(row({}), NOW);
    assert.strictEqual(v.state, 'passed');
    assert.strictEqual(v.text, 'passed');
  });
  it('a failed module is blocked', () => {
    const v = bv.verdictOfRow(row({ score: 80, results: [mod({ status: 'failed', issues: 4 })] }), NOW);
    assert.strictEqual(v.state, 'blocked');
  });
  it('findings with no failed module are advisory, never passed', () => {
    const v = bv.verdictOfRow(row({ score: 90, results: [mod({ issues: 2 })] }), NOW);
    assert.strictEqual(v.state, 'advisory');
  });
  it('every state has distinct label text, not only colour', () => {
    const texts = Object.values(bv.STATES).map((s) => s.text);
    assert.strictEqual(new Set(texts).size, texts.length);
    assert.ok(texts.includes('NOT CHECKED'));
  });
});

describe('verdictOfRow: NOT CHECKED controls (never a pass)', () => {
  it('no scan is not checked', () => {
    assert.strictEqual(bv.verdictOfRow(null, NOW).state, 'not_checked');
  });
  it('a null score (cut / report-only scan) is not checked', () => {
    assert.strictEqual(bv.verdictOfRow(row({ score: null }), NOW).state, 'not_checked');
  });
  it('empty results (nothing ran) is not checked even with a stored 100', () => {
    assert.strictEqual(bv.verdictOfRow(row({ results: [] }), NOW).state, 'not_checked');
  });
  it('a crashed module makes the scan incomplete: not checked', () => {
    const v = bv.verdictOfRow(row({ results: [mod({}), mod({ crashed: true })] }), NOW);
    assert.strictEqual(v.state, 'not_checked');
  });
  it('unreadable results is not checked', () => {
    assert.strictEqual(bv.verdictOfRow(row({ results: null }), NOW).state, 'not_checked');
  });
  it('a passed verdict older than the window is not checked; just inside it stays passed', () => {
    assert.strictEqual(bv.verdictOfRow(row({ completed_at: iso((bv.BADGE_STALE_DAYS + 1) * DAY) }), NOW).state, 'not_checked');
    assert.strictEqual(bv.verdictOfRow(row({ completed_at: iso((bv.BADGE_STALE_DAYS - 1) * DAY) }), NOW).state, 'passed');
  });
  it('an unparseable scan time is not checked', () => {
    assert.strictEqual(bv.verdictOfRow(row({ completed_at: 'garbage' }), NOW).state, 'not_checked');
  });
});

// A fake tagged-template sql: first query is scan_history visibility (via isPublicRepo's reader),
// so these tests drive loadBadgeVerdict through an injected store instead.
describe('loadBadgeVerdict: visibility gate', () => {
  it('an invalid owner/repo name gets no verdict', async () => {
    const v = await bv.loadBadgeVerdict(() => { throw new Error('must not query'); }, 'a b', 'c', NOW);
    assert.strictEqual(v.state, 'not_public');
    assert.strictEqual(v.score, undefined);
  });
  it('a store that throws (unknown visibility) gets no verdict and no score', async () => {
    const v = await bv.loadBadgeVerdict(() => { throw new Error('db down'); }, 'o', 'r', NOW);
    assert.strictEqual(v.state, 'not_public');
    assert.strictEqual(v.text, 'not public');
    assert.strictEqual(v.score, undefined);
    assert.strictEqual(v.issues, undefined);
  });
  it('notPublicVerdict carries no score, findings or scan time', () => {
    const v = bv.notPublicVerdict();
    for (const k of ['score', 'issues', 'modules', 'failedModules', 'scannedAt']) assert.strictEqual(v[k], undefined);
  });
});
