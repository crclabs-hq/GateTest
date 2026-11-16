'use strict';
/**
 * Adoption-events retention (GT-D.1; Craig 2026-10-27, verbatim: "privacy OK,
 * 13 months retention").
 *
 * What a fake `sql` can prove lives here: the cutoff arithmetic, the shape of
 * the statements (parameterised, bounded, locked with SKIP LOCKED), that a
 * database error is reported and never swallowed, that the watches tick carries
 * the job without a new timer, and that the privacy page prints the number the
 * code enforces. What only a real server can prove (the boundary row, the
 * daily marker, two overlapping ticks) is in
 * tests/heavy/adoption-retention-real-postgres.test.js.
 */

const { describe, it, mock, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const retention = require('../website/app/lib/adoption-retention.js');
const events = require('../website/app/lib/adoption-events.js');
const job = require('../website/app/lib/adoption-retention-job.js');
const runs = require('../website/app/lib/maintenance-runs.js');
const facts = require('../website/app/legal/_facts.js');
const ledger = require('./helpers/schema-ledger');

// maintenance_runs is created by the migration runner (ADR-003); here the ledger says it has run.
beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());

/** A tagged-template `sql` that records every statement and answers from `script(text, values)`. */
function fakeSql(script) {
  const calls = [];
  const sql = async (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    calls.push({ text, values });
    return script ? script(text, values, calls) : [];
  };
  sql.calls = calls;
  return sql;
}

const FIXED_NOW = new Date('2026-10-27T12:00:00.000Z');
const quiet = () => mock.method(console, 'warn', () => {});

describe('one definition of the window', () => {
  it('is 13 months, exported from the leaf and re-exported by adoption-events', () => {
    assert.equal(retention.ADOPTION_RETENTION_MONTHS, 13);
    assert.equal(events.ADOPTION_RETENTION_MONTHS, retention.ADOPTION_RETENTION_MONTHS);
  });

  it('is typed once: no other file under website/app/lib or src/core assigns the number', () => {
    const typed = /ADOPTION_RETENTION_MONTHS\s*=\s*\d+/;
    const hits = [];
    for (const dir of ['website/app/lib', 'website/app/legal', 'website/app/api', 'src/core']) {
      const walk = (d) => {
        for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) {
          const rel = `${d}/${e.name}`;
          if (e.isDirectory()) walk(rel);
          else if (/\.(js|ts|tsx)$/.test(e.name) && typed.test(read(rel))) hits.push(rel);
        }
      };
      walk(dir);
    }
    assert.deepEqual(hits, ['website/app/lib/adoption-retention.js']);
  });

  it('the job reads its window from the leaf, not from a literal', () => {
    const src = read('website/app/lib/adoption-retention-job.js');
    assert.match(src, /require\('\.\/adoption-retention'\)/);
    assert.doesNotMatch(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''), /\b13\b/);
  });
});

describe('retentionCutoff', () => {
  const iso = (d, m) => retention.retentionCutoff(new Date(d), m).toISOString();

  it('is exactly 13 calendar months back in UTC', () => {
    assert.equal(iso('2026-10-27T12:00:00.000Z'), '2025-09-27T12:00:00.000Z');
    assert.equal(iso('2026-01-15T00:00:00.000Z'), '2024-12-15T00:00:00.000Z');
  });

  it('clamps a day the target month lacks (never lands later than it should)', () => {
    assert.equal(iso('2026-03-31T00:30:00.000Z'), '2025-02-28T00:30:00.000Z');
    assert.equal(iso('2025-03-31T00:00:00.000Z', 13), '2024-02-29T00:00:00.000Z');
  });

  it('a row 12 months old is inside the window and one 14 months old is outside it', () => {
    const now = new Date('2026-10-27T12:00:00.000Z');
    const cutoff = retention.retentionCutoff(now);
    assert.ok(retention.retentionCutoff(now, 12) > cutoff);
    assert.ok(retention.retentionCutoff(now, 14) < cutoff);
  });
});

describe('purgeAdoptionEvents: the statement', () => {
  const NOW = new Date('2026-10-27T12:00:00.000Z');

  it('is a parameterised, bounded, SKIP LOCKED delete: the cutoff and batch are values, never text', async () => {
    const sql = fakeSql((text) => (text.startsWith('WITH doomed') ? [{ n: 3 }] : []));
    const r = await job.purgeAdoptionEvents({ sql, now: NOW });
    assert.deepEqual([r.state, r.deleted, r.more], ['checked', 3, false]);
    const del = sql.calls.find((c) => c.text.startsWith('WITH doomed'));
    assert.match(del.text, /DELETE FROM adoption_events/);
    assert.match(del.text, /occurred_at < \?::timestamptz/);
    assert.match(del.text, /LIMIT \?::int/);
    assert.match(del.text, /FOR UPDATE SKIP LOCKED/);
    assert.deepEqual(del.values, ['2025-09-27T12:00:00.000Z', job.BATCH_ROWS]);
    assert.equal(r.cutoff, '2025-09-27T12:00:00.000Z');
  });

  it('stops at its per-run bound and says there is more', async () => {
    const sql = fakeSql((text) => (text.startsWith('WITH doomed') ? [{ n: 4 }] : []));
    const r = await job.purgeAdoptionEvents({ sql, now: NOW, batchRows: 4, maxBatches: 3 });
    assert.deepEqual([r.deleted, r.more], [12, true]);
    assert.equal(sql.calls.filter((c) => c.text.startsWith('WITH doomed')).length, 3);
  });

  it('stops at the first short batch', async () => {
    const answers = [{ n: 4 }, { n: 1 }];
    const sql = fakeSql((text) => (text.startsWith('WITH doomed') ? [answers.shift()] : []));
    const r = await job.purgeAdoptionEvents({ sql, now: NOW, batchRows: 4, maxBatches: 9 });
    assert.deepEqual([r.deleted, r.more], [5, false]);
  });
});

describe('failure is visible, never swallowed', () => {
  it('a database error in the purge is logged and returned as not_checked with its reason', async () => {
    const warn = quiet();
    try {
      const sql = fakeSql((text) => { if (text.startsWith('WITH doomed')) throw new Error('connection reset'); return []; });
      const r = await job.purgeAdoptionEvents({ sql, now: FIXED_NOW });
      assert.equal(r.state, 'not_checked');
      assert.match(r.reason, /purge-failed: connection reset/);
      assert.ok(warn.mock.calls.some((c) => /purge failed: connection reset/.test(String(c.arguments.join(' ')))), 'logged');
    } finally { warn.mock.restore(); }
  });

  it('no database is not_checked, not "0 deleted"', async () => {
    assert.deepEqual(await job.purgeAdoptionEvents({}), { state: 'not_checked', reason: 'no-database' });
    assert.deepEqual(await job.runAdoptionRetention({}), { ran: false, state: 'not_checked', reason: 'no-database' });
  });

  it('a failed purge is recorded as an error on the marker, and the run reports not_checked', async () => {
    const warn = quiet();
    try {
      const sql = fakeSql((text) => {
        if (text.startsWith('INSERT INTO maintenance_runs')) return [{ job: job.JOB }];
        if (text.startsWith('WITH doomed')) throw new Error('disk full');
        return [];
      });
      const r = await job.runAdoptionRetention({ sql, now: FIXED_NOW });
      assert.deepEqual([r.ran, r.state], [true, 'not_checked']);
      const fin = sql.calls.find((c) => c.text.startsWith('UPDATE maintenance_runs'));
      assert.ok(fin, 'the run was finished on the marker');
      assert.ok(fin.values.includes('error'), 'with status error, so it is retried by the hour gate');
    } finally { warn.mock.restore(); }
  });

  it('a marker that cannot be read stops the run as not_checked: nothing is deleted without a gate', async () => {
    const warn = quiet();
    try {
      const sql = fakeSql((text) => { if (text.startsWith('INSERT INTO maintenance_runs')) throw new Error('relation is locked'); return []; });
      const r = await job.runAdoptionRetention({ sql, now: FIXED_NOW });
      assert.deepEqual([r.ran, r.state], [false, 'not_checked']);
      assert.match(r.reason, /run-failed: relation is locked/);
      assert.equal(sql.calls.some((c) => c.text.startsWith('WITH doomed')), false, 'no delete ran');
    } finally { warn.mock.restore(); }
  });
});

describe('a schema the migrations have not reached (control)', () => {
  it('the run is not_checked with the schema reason, the marker is not asked and nothing is deleted', async () => {
    ledger.at(0);
    const warn = quiet();
    try {
      const sql = fakeSql(() => []);
      const r = await job.runAdoptionRetention({ sql, now: FIXED_NOW });
      assert.deepEqual([r.ran, r.state], [false, 'not_checked']);
      assert.match(r.reason, /schema at 0, needs 1/);
      assert.equal(sql.calls.length, 0, 'no statement of any kind reached the database');
    } finally { warn.mock.restore(); }
  });

  it('claimRun and finishRun refuse (schema_not_checked) rather than write into a table that may not exist', async () => {
    ledger.at(0);
    const sql = fakeSql(() => []);
    await assert.rejects(() => runs.claimRun(sql, 'j'), (e) => e.code === 'schema_not_checked');
    await assert.rejects(() => runs.finishRun(sql, 'j', { status: 'ok' }), (e) => e.code === 'schema_not_checked');
    assert.equal(sql.calls.length, 0);
  });
});

describe('the daily gate (statement shape; the behaviour is proven on real PostgreSQL)', () => {
  it('a claim that returns no row means not due: the purge is not run', async () => {
    const sql = fakeSql((text) => (text.startsWith('INSERT INTO maintenance_runs') ? [] : []));
    const r = await job.runAdoptionRetention({ sql, now: FIXED_NOW });
    assert.deepEqual([r.ran, r.state], [false, 'skipped']);
    assert.equal(sql.calls.some((c) => c.text.startsWith('WITH doomed')), false);
  });

  it('the claim is one atomic upsert whose cutoffs come from `now` as values', async () => {
    const sql = fakeSql(() => []);
    const now = new Date('2026-10-27T12:00:00.000Z');
    await runs.claimRun(sql, 'j', { now });
    const c = sql.calls[0];
    assert.match(c.text, /ON CONFLICT \(job\) DO UPDATE/);
    assert.match(c.text, /RETURNING job/);
    assert.deepEqual(c.values.slice(0, 1), ['j']);
    assert.ok(c.values.includes('2026-10-26T12:00:00.000Z'), 'ok-after cutoff is now minus one day');
    assert.ok(c.values.includes('2026-10-27T11:00:00.000Z'), 'retry cutoff is now minus one hour');
  });

  it('the marker is a table row; no module-level variable holds the last run', () => {
    for (const rel of ['website/app/lib/maintenance-runs.js', 'website/app/lib/adoption-retention-job.js']) {
      const src = read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      assert.doesNotMatch(src, /^let\s|^var\s|new Map\(|new Set\(/m, `${rel} keeps no state in memory`);
    }
  });
});

describe('it rides the watches tick: no new timer, cron or scheduler', () => {
  const tick = read('website/app/api/watches/tick/route.ts');

  it('the tick runs the job after the medic and puts its answer, not_checked included, in the response', () => {
    assert.match(tick, /require\("@\/app\/lib\/adoption-retention-job"\)/);
    assert.match(tick, /runAdoptionRetention\(\{ sql, now: new Date\(\) \}\)/);
    assert.match(tick, /state: "not_checked"/);
    assert.match(tick, /adoptionRetention,\n/);
    assert.ok(tick.indexOf('runAdoptionRetention({') > tick.indexOf('runMedicSweep({'));
  });

  it('every require path in the new code resolves', () => {
    assert.ok(fs.existsSync(path.join(ROOT, 'website/app/lib/adoption-retention-job.js')), '@/app/lib/ is website/app/lib');
    for (const rel of ['adoption-retention', 'adoption-events', 'maintenance-runs']) {
      assert.ok(fs.existsSync(path.join(ROOT, `website/app/lib/${rel}.js`)), rel);
    }
  });

  it('no timer or cron was added for it', () => {
    const files = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) {
        const rel = `${d}/${e.name}`;
        if (e.isDirectory()) walk(rel);
        else files.push(rel);
      }
    };
    walk('scripts/deploy/systemd');
    for (const f of files.filter((x) => /\.(timer|service)$/.test(x))) {
      assert.doesNotMatch(read(f), /adoption/i, `${f} must not carry the adoption purge`);
    }
    assert.ok(!fs.existsSync(path.join(ROOT, 'website/app/api/adoption')), 'no new route fires it');
  });
});

describe('the privacy copy says the number the code enforces', () => {
  const copy = read('website/app/legal/privacy/privacy-content-2.ts');
  const row = copy.split('\n').find((l) => l.includes('Adoption counts (installs, first scans and funnel steps per channel)'));

  it('the legal facts import the code constant (they do not retype it)', () => {
    assert.equal(facts.ADOPTION_RETENTION_MONTHS, retention.ADOPTION_RETENTION_MONTHS);
    const src = read('website/app/legal/_facts.js');
    assert.match(src, /const \{ ADOPTION_RETENTION_MONTHS \} = require\('\.\.\/lib\/adoption-retention'\)/);
    assert.doesNotMatch(src, /ADOPTION_RETENTION_MONTHS\s*=\s*\d/);
  });

  it('the Data Retention table has a row for the adoption counts, and it is built from the fact', () => {
    assert.ok(row, 'the row exists');
    assert.ok(row.includes('${F.ADOPTION_RETENTION_MONTHS} months'), 'the number is imported, not typed');
    assert.doesNotMatch(row, /\b13\b/, 'no typed 13 in the copy');
    const rendered = row.replace('${F.ADOPTION_RETENTION_MONTHS}', String(facts.ADOPTION_RETENTION_MONTHS));
    assert.match(rendered, /`13 months, then deleted automatically`/);
  });

  it('the row is inside the data-retention section, beside the telemetry row it is distinct from', () => {
    const section = copy.slice(copy.indexOf('id: "data-retention"'), copy.indexOf('id: "security"'));
    assert.ok(section.includes('Adoption counts (installs, first scans and funnel steps per channel)'));
    assert.ok(section.includes('["Telemetry", "Indefinitely'), 'the telemetry row is untouched');
  });

  it('the two paragraphs Craig approved are untouched', () => {
    const p1 = read('website/app/legal/privacy/privacy-content.ts');
    assert.match(p1, /\*\*Install count\.\*\*/);
    assert.match(p1, /\*\*Website funnel counts\.\*\*/);
    assert.doesNotMatch(p1, /13 months/, 'the paragraphs were not reworded to carry the window');
  });

  it('what the table says is kept is what the table holds: week start, event, channel, hash only', async () => {
    const baseline = read('website/migrations/schema/0001_baseline.sql');
    const create = baseline.match(/CREATE TABLE IF NOT EXISTS adoption_events \(([\s\S]*?)\n\)/)[0];
    const cols = [...create.matchAll(/^\s+(\w+) (?:BIGSERIAL|TIMESTAMPTZ|TEXT)/gm)].map((m) => m[1]);
    assert.doesNotMatch(read('website/app/lib/adoption-events.js'), /CREATE\s+TABLE/i);
    assert.deepEqual(cols, ['id', 'occurred_at', 'event', 'channel', 'subject']);
  });
});
