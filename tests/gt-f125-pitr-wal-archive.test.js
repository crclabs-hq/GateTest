'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { DRILL_RECORD_FILE, isValidWalSegmentName, inspectWalArchive, buildPitrRecoveryConf } = require('../src/core/pitr-wal-archive');
const { validateVerifySql, runPitrRestoreDrill } = require('../scripts/ops/pitr-restore-drill');

function seedArchive({ wals = [], baseBackup = true, drill = null, baseMtimeMs = null, walMtimeMs = null } = {}) {
  const dir = makeTempDir('gt-wal-unit-');
  if (baseBackup) {
    fs.mkdirSync(path.join(dir, 'basebackup'));
    const vp = path.join(dir, 'basebackup', 'PG_VERSION');
    fs.writeFileSync(vp, '17\n');
    if (baseMtimeMs) fs.utimesSync(vp, baseMtimeMs / 1000, baseMtimeMs / 1000);
  }
  for (const [name, content] of wals) {
    const wp = path.join(dir, name);
    fs.writeFileSync(wp, content);
    if (walMtimeMs) fs.utimesSync(wp, walMtimeMs / 1000, walMtimeMs / 1000);
  }
  if (drill !== null) fs.writeFileSync(path.join(dir, DRILL_RECORD_FILE), typeof drill === 'string' ? drill : JSON.stringify(drill));
  return dir;
}

const VALID_WAL = Buffer.alloc(64, 0x2a);
const U = { walSegmentSize: 64 };

describe('pitr-wal-archive unit controls (GT-F.125)', () => {
  it('validates WAL names, default 16 MiB exact size, seg <= 0xFF, and contiguity', () => {
    assert.equal(isValidWalSegmentName('000000010000000000000001'), true);
    for (const bad of ['00000001000000000000000a', '00000001000000000000001', '../000000010000000000000001', '000000010000000000000001;id']) assert.equal(isValidWalSegmentName(bad), false);
    assert.equal(inspectWalArchive('').status, 'not_checked');
    assert.equal(inspectWalArchive(path.join(makeTempDir('gt-miss-'), 'nope')).status, 'not_checked');
    assert.equal(inspectWalArchive(seedArchive({ wals: [] }), U).status, 'not_checked');
    assert.equal(inspectWalArchive(seedArchive({ wals: [['000000010000000000000001', VALID_WAL]], baseBackup: false }), U).status, 'not_checked');
    assert.equal(inspectWalArchive(seedArchive({ wals: [['000000010000000000000001', VALID_WAL]] })).reason, 'corrupt_wal_segment');
    assert.equal(inspectWalArchive(seedArchive({ wals: [['000000010000000000000001', Buffer.alloc(0)]] }), U).reason, 'corrupt_wal_segment');
    assert.equal(inspectWalArchive(seedArchive({ wals: [['000000010000000000000001', Buffer.alloc(64, 0)]] }), U).status, 'failed');
    assert.equal(inspectWalArchive(seedArchive({ wals: [['000000010000000000000100', VALID_WAL]] }), U).reason, 'corrupt_wal_segment');
    const gap = inspectWalArchive(seedArchive({ wals: [['000000010000000000000001', VALID_WAL], ['000000010000000000000003', VALID_WAL]] }), U);
    assert.equal(gap.reason, 'non_contiguous_wal');
  });

  it('enforces basebackup freshness, WAL-mtime RPO age, and four-state drill status', () => {
    const wals = [['000000010000000000000001', VALID_WAL], ['000000010000000000000002', VALID_WAL], ['000000010000000000000002.00000028.backup', 'START WAL LOCATION: 0/2000028\n']];
    const now = Date.parse('2026-12-08T00:00:00Z');
    const drillAt = Date.parse('2026-12-07T23:30:00Z');
    assert.equal(inspectWalArchive(seedArchive({ wals }), U).status, 'degraded');
    assert.equal(inspectWalArchive(seedArchive({ wals, baseMtimeMs: Date.parse('2026-11-19T00:00:00Z'), drill: { status: 'ok', verified: true, completedAt: '2026-11-20T00:00:00Z', target: 't1', recoveredLsn: '0/3000060' } }), { ...U, now, maxAgeHours: 168 }).reason, 'drill_stale');
    assert.equal(inspectWalArchive(seedArchive({ wals, baseMtimeMs: drillAt + 60000, drill: { status: 'ok', verified: true, completedAt: '2026-12-07T23:30:00Z', target: 't1', recoveredLsn: '0/3000060' } }), { ...U, now }).reason, 'basebackup_newer_than_drill');
    assert.equal(inspectWalArchive(seedArchive({ wals, drill: { status: 'failed', verified: false, completedAt: '2026-12-07T23:00:00Z', target: 't1', reason: 'verify_sql_mismatch' } }), { ...U, now }).status, 'failed');
    const okRes = inspectWalArchive(seedArchive({ wals, baseMtimeMs: drillAt - 60000, walMtimeMs: now - 5 * 60000, drill: { status: 'ok', verified: true, completedAt: '2026-12-07T23:30:00Z', target: 'gt_pitr_t1', recoveredLsn: '0/3000060' } }), { ...U, now, maxAgeHours: 168 });
    assert.equal(okRes.status, 'ok');
    assert.equal(okRes.recoveryPointAgeMinutes, 5);
    assert.equal(okRes.recoveredLsn, '0/3000060');
  });

  it('normalizes targetTime Z->+00:00, rejects invalid dates, shell injection, and unsafe verifySql', () => {
    const byName = buildPitrRecoveryConf({ archiveDir: '/var/backups/gatetest/wal', targetName: 'gt_pitr_t1' });
    assert.ok(byName.includes("restore_command = 'cp -- /var/backups/gatetest/wal/%f \"%p\"'"));
    assert.ok(byName.includes("recovery_target_name = 'gt_pitr_t1'"));
    assert.ok(buildPitrRecoveryConf({ archiveDir: '/var/backups/gatetest/wal', targetTime: '2026-12-08T01:00:00Z' }).includes("recovery_target_time = '2026-12-08T01:00:00+00:00'"));
    for (const badTime of ['2026-02-31T00:00:00Z', '2026-13-01T00:00:00Z', '2026-12-08T25:00:00Z']) assert.throws(() => buildPitrRecoveryConf({ archiveDir: '/tmp/wal', targetTime: badTime }));
    for (const badDir of ['/', 'relative/wal', '/tmp/wal;rm -rf /', "/tmp/wal'$(id)", '/tmp/a/../b', '/tmp/with space', `/${'a/'.repeat(500)}!`]) assert.throws(() => buildPitrRecoveryConf({ archiveDir: badDir, targetName: 't1' }));
    for (const badTarget of ["t1'; DROP TABLE x; --", 't1\nrestore_command=evil', '$(whoami)', 'bad space']) assert.throws(() => buildPitrRecoveryConf({ archiveDir: '/tmp/wal', targetName: badTarget }));
    assert.throws(() => buildPitrRecoveryConf({ archiveDir: '/tmp/wal' }));
    assert.throws(() => buildPitrRecoveryConf({ archiveDir: '/tmp/wal', targetName: 't1', targetTime: '2026-12-08T01:00:00Z' }));
    assert.equal(validateVerifySql('SELECT 1;'), 'SELECT 1');
    for (const badSql of ['\\! id', 'SELECT 1; DROP TABLE orders', "SELECT set_config('default_transaction_read_only','off',false)", "SELECT pg_read_file('/etc/passwd')", 'SET /*x*/ default_transaction_read_only = off', 'SELECT 1 -- c', 'WITH d AS (DELETE FROM orders RETURNING *) SELECT * FROM d']) assert.throws(() => validateVerifySql(badSql));
    const orphanDir = seedArchive({ wals: [['000000010000000000000001', VALID_WAL]] });
    assert.equal(runPitrRestoreDrill({ archiveDir: orphanDir, targetName: 't1', expectStdout: 'ok' }).reason, 'expectStdout requires verifySql');
  });
});
