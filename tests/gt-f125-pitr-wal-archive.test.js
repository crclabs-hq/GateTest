'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { DRILL_RECORD_FILE, isValidWalSegmentName, inspectWalArchive, buildPitrRecoveryConf } = require('../src/core/pitr-wal-archive');

function seedArchive({ wals = [], baseBackup = true, drill = null } = {}) {
  const dir = makeTempDir('gt-wal-unit-');
  if (baseBackup) {
    fs.mkdirSync(path.join(dir, 'basebackup'));
    fs.writeFileSync(path.join(dir, 'basebackup', 'PG_VERSION'), '17\n');
  }
  for (const [name, content] of wals) fs.writeFileSync(path.join(dir, name), content);
  if (drill !== null) fs.writeFileSync(path.join(dir, DRILL_RECORD_FILE), typeof drill === 'string' ? drill : JSON.stringify(drill));
  return dir;
}

const VALID_WAL = Buffer.alloc(64, 0x2a);

describe('pitr-wal-archive unit controls (GT-F.125)', () => {
  it('validates strict 24-hex uppercase WAL segment names', () => {
    assert.equal(isValidWalSegmentName('000000010000000000000001'), true);
    for (const bad of ['00000001000000000000000a', '00000001000000000000001', '../000000010000000000000001', '000000010000000000000001;id']) {
      assert.equal(isValidWalSegmentName(bad), false);
    }
  });

  it('returns not_checked when archiveDir is unset, missing, or incomplete', () => {
    assert.equal(inspectWalArchive('').status, 'not_checked');
    assert.equal(inspectWalArchive(path.join(makeTempDir('gt-miss-'), 'nope')).status, 'not_checked');
    assert.equal(inspectWalArchive(seedArchive({ wals: [], baseBackup: true })).status, 'not_checked');
    assert.equal(inspectWalArchive(seedArchive({ wals: [['000000010000000000000001', VALID_WAL]], baseBackup: false })).status, 'not_checked');
  });

  it('returns failed for zero-byte, all-zero, or non-contiguous WAL segments', () => {
    assert.equal(inspectWalArchive(seedArchive({ wals: [['000000010000000000000001', Buffer.alloc(0)]] })).reason, 'corrupt_wal_segment');
    assert.equal(inspectWalArchive(seedArchive({ wals: [['000000010000000000000001', Buffer.alloc(64, 0)]] })).status, 'failed');
    const gap = inspectWalArchive(seedArchive({ wals: [['000000010000000000000001', VALID_WAL], ['000000010000000000000003', VALID_WAL]] }));
    assert.equal(gap.status, 'failed');
    assert.equal(gap.reason, 'non_contiguous_wal');
  });

  it('distinguishes degraded (no/stale drill), failed (drill failed), and ok (fresh verified drill)', () => {
    const wals = [['000000010000000000000001', VALID_WAL], ['000000010000000000000002', VALID_WAL], ['000000010000000000000002.00000028.backup', 'START WAL LOCATION: 0/2000028\n']];
    const now = Date.parse('2026-12-08T00:00:00Z');
    assert.equal(inspectWalArchive(seedArchive({ wals })).status, 'degraded');
    assert.equal(inspectWalArchive(seedArchive({ wals, drill: { status: 'ok', verified: true, completedAt: '2026-11-20T00:00:00Z', target: 't1', recoveredLsn: '0/3000060' } }), { now, maxAgeHours: 168 }).status, 'degraded');
    assert.equal(inspectWalArchive(seedArchive({ wals, drill: { status: 'failed', verified: false, completedAt: '2026-12-07T23:00:00Z', target: 't1', reason: 'verify_sql_mismatch' } }), { now }).status, 'failed');
    const okRes = inspectWalArchive(seedArchive({ wals, drill: { status: 'ok', verified: true, completedAt: '2026-12-07T23:30:00Z', target: 'gt_pitr_t1', recoveredLsn: '0/3000060' } }), { now, maxAgeHours: 168 });
    assert.equal(okRes.status, 'ok');
    assert.equal(okRes.walCount, 2);
    assert.equal(okRes.recoveredLsn, '0/3000060');
  });

  it('buildPitrRecoveryConf builds safe config and refuses shell/conf injection fail-closed', () => {
    const byName = buildPitrRecoveryConf({ archiveDir: '/var/backups/gatetest/wal', targetName: 'gt_pitr_t1' });
    assert.ok(byName.includes("restore_command = 'cp -- /var/backups/gatetest/wal/%f \"%p\"'"));
    assert.ok(byName.includes("recovery_target_name = 'gt_pitr_t1'"));
    assert.ok(byName.includes("recovery_target_action = 'promote'"));
    assert.ok(buildPitrRecoveryConf({ archiveDir: '/var/backups/gatetest/wal', targetTime: '2026-12-08T01:00:00Z' }).includes("recovery_target_time = '2026-12-08T01:00:00Z'"));
    for (const badDir of ['relative/wal', '/tmp/wal;rm -rf /', "/tmp/wal'$(id)", '/tmp/a/../b', '/tmp/with space']) {
      assert.throws(() => buildPitrRecoveryConf({ archiveDir: badDir, targetName: 't1' }));
    }
    for (const badTarget of ["t1'; DROP TABLE x; --", 't1\nrestore_command=evil', '$(whoami)', 'bad space']) {
      assert.throws(() => buildPitrRecoveryConf({ archiveDir: '/tmp/wal', targetName: badTarget }));
    }
    assert.throws(() => buildPitrRecoveryConf({ archiveDir: '/tmp/wal' }));
    assert.throws(() => buildPitrRecoveryConf({ archiveDir: '/tmp/wal', targetName: 't1', targetTime: '2026-12-08T01:00:00Z' }));
  });
});
