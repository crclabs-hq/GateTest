'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { makeDb, loadStore, okMigrated, notCheckedMigrated } = require('./control-stores-fakedb');

const estate = loadStore('estate');
const deps = { ensureMigrated: okMigrated };
const f = (name, line = 1) => ({ fingerprint: `gatetest/${name}@o/r::${name}::src/a.js`, ruleId: name, file: 'src/a.js', line, severity: 'error' });
const base = { platform: 'github', repo: 'o/r', sha: 'abc1234' };

describe('estate store: upsertFindings', () => {
  it('a finding absent from the next complete run becomes not_reproduced; a present one stays open', async () => {
    const { sql, t } = makeDb();
    await estate.upsertFindings(sql, { ...base, runId: 1, complete: true, findings: [f('a'), f('b')] }, deps);
    const second = await estate.upsertFindings(sql, { ...base, runId: 2, complete: true, findings: [f('a')] }, deps);
    assert.equal(second.notReproduced, 1);
    assert.equal(t.findings.get(f('a').fingerprint).state, 'open');
    assert.equal(t.findings.get(f('b').fingerprint).state, 'not_reproduced');
  });

  it('control: an INCOMPLETE run clears nothing and says not_checked', async () => {
    const { sql, t } = makeDb();
    await estate.upsertFindings(sql, { ...base, runId: 1, complete: true, findings: [f('a'), f('b')] }, deps);
    const r = await estate.upsertFindings(sql, { ...base, runId: 2, complete: false, findings: [f('a')] }, deps);
    assert.equal(r.notReproduced, 'not_checked');
    assert.equal(t.findings.get(f('b').fingerprint).state, 'open');
  });

  it('control: another repo\'s findings are untouched by a complete run', async () => {
    const { sql, t } = makeDb();
    await estate.upsertFindings(sql, { ...base, repo: 'o/other', runId: 1, complete: true, findings: [f('x')] }, deps);
    await estate.upsertFindings(sql, { ...base, runId: 2, complete: true, findings: [f('a')] }, deps);
    assert.equal(t.findings.get(f('x').fingerprint).state, 'open');
  });

  it('dedupes on the same fingerprint: last_seen moves, no second row; first_seen stays', async () => {
    const { sql, t } = makeDb();
    await estate.upsertFindings(sql, { ...base, runId: 1, complete: true, findings: [f('a'), f('a')] }, { ...deps, now: new Date('2026-10-01T00:00:00Z') });
    await estate.upsertFindings(sql, { ...base, runId: 2, complete: true, findings: [f('a', 9)] }, { ...deps, now: new Date('2026-10-02T00:00:00Z') });
    assert.equal(t.findings.size, 1);
    const row = t.findings.get(f('a').fingerprint);
    assert.equal(row.first_seen, '2026-10-01T00:00:00.000Z');
    assert.equal(row.last_seen, '2026-10-02T00:00:00.000Z');
    assert.equal(row.line, 9);
  });

  it('a not_reproduced finding that reappears is reopened; a disputed one stays disputed', async () => {
    const { sql, t } = makeDb();
    await estate.upsertFindings(sql, { ...base, runId: 1, complete: true, findings: [f('a'), f('d')] }, deps);
    t.findings.get(f('d').fingerprint).state = 'disputed';
    await estate.upsertFindings(sql, { ...base, runId: 2, complete: true, findings: [] }, deps);
    assert.equal(t.findings.get(f('a').fingerprint).state, 'not_reproduced');
    assert.equal(t.findings.get(f('d').fingerprint).state, 'disputed');
    await estate.upsertFindings(sql, { ...base, runId: 3, complete: true, findings: [f('a'), f('d')] }, deps);
    assert.equal(t.findings.get(f('a').fingerprint).state, 'open');
    assert.equal(t.findings.get(f('d').fingerprint).state, 'disputed');
  });
});

describe('estate store: recordRun, listFindings and failure', () => {
  it('recordRun returns the run id', async () => {
    const { sql, t } = makeDb();
    const r = await estate.recordRun(sql, { source: 'fleet', platform: 'github', repo: 'o/r', state: 'ok', complete: true }, deps);
    assert.deepEqual(r.persistence, { state: 'ok' });
    assert.equal(r.runId, 1);
    assert.equal(t.runs.length, 1);
  });

  it('listFindings paginates and filters by state', async () => {
    const { sql } = makeDb();
    const many = Array.from({ length: 5 }, (_, i) => f(`r${i}`));
    await estate.upsertFindings(sql, { ...base, runId: 1, complete: true, findings: many }, deps);
    const p1 = await estate.listFindings(sql, { limit: 2 }, deps);
    assert.equal(p1.findings.length, 2);
    assert.equal(p1.hasMore, true);
    const p3 = await estate.listFindings(sql, { limit: 2, offset: p1.nextOffset + 2 }, deps);
    assert.equal(p3.findings.length, 1);
    assert.equal(p3.hasMore, false);
    assert.equal((await estate.listFindings(sql, { state: 'fixed' }, deps)).findings.length, 0);
  });

  it('DB down: writers do not throw and report not_checked', async () => {
    const { sql } = makeDb({ down: true });
    const run = await estate.recordRun(sql, { source: 'fleet', platform: 'github', repo: 'o/r', state: 'ok', complete: true }, deps);
    const up = await estate.upsertFindings(sql, { ...base, runId: null, complete: true, findings: [f('a')] }, deps);
    assert.equal(run.persistence.state, 'not_checked');
    assert.equal(up.persistence.state, 'not_checked');
    assert.equal(up.notReproduced, 'not_checked');
  });

  it('migration runner not_checked: nothing is queried', async () => {
    const { sql, t } = makeDb();
    const r = await estate.recordRun(sql, { source: 'fleet', platform: 'github', repo: 'o/r', state: 'ok', complete: true }, { ensureMigrated: notCheckedMigrated });
    assert.equal(r.persistence.state, 'not_checked');
    assert.equal(t.runs.length, 0);
  });
});
