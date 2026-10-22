'use strict';
/**
 * scripts/ops/owner-docs-fresh.js — the Stop hook's "were the owner docs
 * checked today" probe. Control pairs: both dates today stays quiet; either
 * date older names that file and its date; a missing file or a non-date field
 * is NOT CHECKED, never fresh (doctrine #1 — a probe that cannot read its
 * input must not report silence).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'ops', 'owner-docs-fresh.js');
const { staleness, readDocs } = require(SCRIPT);

const TODAY = '2026-10-21';

function docs(ledgerAsOf, queueUpdated) {
  return [
    { rel: 'docs/handoff/LEDGER.json', field: 'asOf', data: { asOf: ledgerAsOf } },
    { rel: 'docs/ops/blocking-on-craig.json', field: 'updated', data: { updated: queueUpdated } },
  ];
}

describe('owner-docs-fresh — control pairs', () => {
  it('NEGATIVE: both checked today is fresh (timestamp and plain date forms)', () => {
    assert.deepEqual(staleness(docs('2026-10-21T03:10:00Z', '2026-10-21'), TODAY), { stale: [], notChecked: [] });
  });

  it('POSITIVE: a ledger from an earlier day is stale and names file and date', () => {
    const r = staleness(docs('2026-10-12T00:12:00Z', TODAY), TODAY);
    assert.deepEqual(r.notChecked, []);
    assert.equal(r.stale.length, 1);
    assert.match(r.stale[0], /LEDGER\.json: "asOf" is 2026-10-12, today is 2026-10-21/);
  });

  it('POSITIVE: an owner queue from an earlier day is stale', () => {
    const r = staleness(docs('2026-10-21T00:00:00Z', '2026-10-02'), TODAY);
    assert.match(r.stale.join('\n'), /blocking-on-craig\.json: "updated" is 2026-10-02/);
  });

  it('POSITIVE: unreadable file or non-date field is not checked, never fresh', () => {
    const missing = docs(TODAY, TODAY);
    missing[0] = { ...missing[0], data: null, error: 'ENOENT' };
    assert.match(staleness(missing, TODAY).notChecked.join('\n'), /LEDGER\.json: ENOENT/);
    const bad = staleness(docs('yesterday', TODAY), TODAY);
    assert.equal(bad.stale.length, 0);
    assert.match(bad.notChecked.join('\n'), /"asOf" is not a date/);
  });

  it('the committed files parse, and the CLI answers fresh or stale against their own dates', () => {
    const read = readDocs();
    for (const d of read) assert.ok(d.data, `${d.rel} parses`);
    const day = read[1].data.updated;
    const r = spawnSync(process.execPath, [SCRIPT, '--today', day], { encoding: 'utf8' });
    assert.ok([0, 1].includes(r.status), `exit ${r.status}: ${r.stdout}${r.stderr}`);
    const bad = spawnSync(process.execPath, [SCRIPT, '--today', 'soon'], { encoding: 'utf8' });
    assert.equal(bad.status, 2);
  });
});
