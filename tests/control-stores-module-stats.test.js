'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { makeDb, loadStore, okMigrated, percentileCont } = require('./control-stores-fakedb');

const ms = loadStore('module-stats');
const deps = { ensureMigrated: okMigrated, now: new Date('2026-10-31T12:00:00Z') };

describe('module_stats store', () => {
  it('p50 / p99 on a known sample (percentile_cont, linear interpolation)', async () => {
    const { sql } = makeDb();
    for (const [i, d] of [10, 20, 30, 40, 100].entries()) {
      await ms.record(sql, `scan-${i}`, [{ name: 'secrets', duration: d, issues: i }], deps);
    }
    const out = await ms.latency(sql, {}, deps);
    assert.equal(out.modules.length, 1);
    assert.equal(out.modules[0].samples, 5);
    assert.equal(out.modules[0].p50_ms, 30);
    assert.ok(Math.abs(out.modules[0].p99_ms - 97.6) < 1e-9); // 40 + 0.96 * (100 - 40)
    assert.equal(out.modules[0].findings, 0 + 1 + 2 + 3 + 4);
    assert.equal(percentileCont([10, 20, 30, 40, 100], 0.5), 30);
  });

  it('the SQL itself asks for percentile_cont WITHIN GROUP and groups by module (engine not run here)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', 'control', 'stores', 'module-stats.ts'), 'utf8');
    assert.match(src, /percentile_cont\(0\.5\) WITHIN GROUP \(ORDER BY duration_ms\)/);
    assert.match(src, /percentile_cont\(0\.99\) WITHIN GROUP \(ORDER BY duration_ms\)/);
    assert.match(src, /GROUP BY module/);
  });

  it('one row per (scan_id, module): re-recording the same scan adds nothing', async () => {
    const { sql, t } = makeDb();
    const mods = [{ name: 'a', duration: 5 }, { name: 'b', duration: 7, error: 'boom' }];
    await ms.record(sql, 's1', mods, deps);
    await ms.record(sql, 's1', mods, deps);
    assert.equal(t.stats.length, 2);
    assert.equal(t.stats.find((s) => s.module === 'b').errors, 1);
  });

  it('control: samples outside the window are excluded', async () => {
    const { sql } = makeDb();
    await ms.record(sql, 'old', [{ name: 'a', duration: 999 }], { ...deps, now: new Date('2026-01-01T00:00:00Z') });
    await ms.record(sql, 'new', [{ name: 'a', duration: 10 }], deps);
    const out = await ms.latency(sql, { days: 30 }, deps);
    assert.equal(out.modules[0].samples, 1);
  });

  it('empty input and DB down both report not_checked without throwing', async () => {
    assert.equal((await ms.record(makeDb().sql, 's', [], deps)).state, 'not_checked');
    assert.equal((await ms.record(makeDb({ down: true }).sql, 's', [{ name: 'a', duration: 1 }], deps)).state, 'not_checked');
    assert.equal((await ms.latency(makeDb({ down: true }).sql, {}, deps)).persistence.state, 'not_checked');
  });
});
