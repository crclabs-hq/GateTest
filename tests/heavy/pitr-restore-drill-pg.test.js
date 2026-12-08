'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('../helpers/tmp-dir');
const { DRILL_RECORD_FILE, inspectWalArchive } = require('../../src/core/pitr-wal-archive');
const { findPgBin, runAsPg, sleepSync, makePgSocketDir, runPitrRestoreDrill } = require('../../scripts/ops/pitr-restore-drill');

describe('real PostgreSQL WAL archiving + PITR restore drill (GT-F.125)', () => {
  const bins = { initdb: findPgBin('initdb'), pgCtl: findPgBin('pg_ctl'), pgBasebackup: findPgBin('pg_basebackup'), psql: findPgBin('psql') };
  const available = Boolean(bins.initdb && bins.pgCtl && bins.pgBasebackup && bins.psql);
  let rootDir;
  let dataDir;
  let sockDir;
  let extSock = false;
  let walArchiveDir;

  const psqlExec = (sql) => spawnSync(bins.psql, ['-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-h', sockDir, '-U', 'gt', '-d', 'postgres', '-c', sql], { encoding: 'utf8' });

  before(() => {
    if (!available) return;
    rootDir = makeTempDir('gt-pitr-pg-');
    dataDir = path.join(rootDir, 'data');
    walArchiveDir = path.join(rootDir, 'wal_archive');
    ({ sockDir, external: extSock } = makePgSocketDir(rootDir));
    fs.mkdirSync(walArchiveDir, { mode: 0o700 });
    if (process.getuid && process.getuid() === 0) {
      spawnSync('chown', ['-R', 'postgres', rootDir]);
      if (extSock) spawnSync('chown', ['-R', 'postgres', sockDir]);
    }
    const init = runAsPg(bins.initdb, ['-D', dataDir, '-A', 'trust', '-U', 'gt', '-E', 'UTF8', '--no-sync']);
    assert.equal(init.status, 0, init.stderr);
    fs.appendFileSync(path.join(dataDir, 'postgresql.conf'), [
      "listen_addresses = ''", `unix_socket_directories = '${sockDir}'`,
      'wal_level = replica', 'archive_mode = on',
      `archive_command = 'cp -- "%p" "${walArchiveDir}/%f"'`, 'max_wal_senders = 4', 'fsync = off',
    ].join('\n') + '\n');
    const logPath = path.join(rootDir, 'primary.log');
    const start = runAsPg(bins.pgCtl, ['-D', dataDir, '-l', logPath, '-w', 'start']);
    assert.equal(start.status, 0, `${start.stderr}\n${fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''}`);
  });

  after(() => {
    if (available && dataDir) runAsPg(bins.pgCtl, ['-D', dataDir, '-m', 'immediate', 'stop']);
    if (extSock && sockDir) fs.rmSync(sockDir, { recursive: true, force: true });
  });

  it('PostgreSQL binaries are available when GATETEST_REQUIRE_PG=1', (t) => {
    if (available) return;
    if (process.env.GATETEST_REQUIRE_PG === '1') assert.fail('GATETEST_REQUIRE_PG=1 but PostgreSQL binaries not found');
    t.skip('NOT CHECKED: PostgreSQL server binaries not found');
  });

  it('recovers to restore point gt_pitr_t1 undoing DROP TABLE and marks archive ok', (t) => {
    if (!available) return t.skip('NOT CHECKED: PostgreSQL binaries unavailable');
    assert.equal(psqlExec("CREATE TABLE orders (id serial PRIMARY KEY, label text NOT NULL); INSERT INTO orders (label) VALUES ('pre_backup');").status, 0);
    const bb = runAsPg(bins.pgBasebackup, ['-D', path.join(walArchiveDir, 'basebackup'), '-Fp', '-X', 'fetch', '-h', sockDir, '-U', 'gt']);
    assert.equal(bb.status, 0, bb.stderr);
    assert.equal(psqlExec("INSERT INTO orders (label) VALUES ('before_target');").status, 0);
    const rp = psqlExec("SELECT pg_walfile_name(pg_create_restore_point('gt_pitr_t1'));");
    assert.equal(rp.status, 0, rp.stderr);
    const targetWal = rp.stdout.trim();
    assert.equal(psqlExec('SELECT pg_switch_wal();').status, 0);
    assert.equal(psqlExec('DROP TABLE orders; SELECT pg_switch_wal();').status, 0);
    assert.notEqual(psqlExec('SELECT count(*) FROM orders;').status, 0, 'table must be dropped on primary');

    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !fs.existsSync(path.join(walArchiveDir, targetWal))) sleepSync(100);
    assert.ok(fs.existsSync(path.join(walArchiveDir, targetWal)), `target WAL ${targetWal} archived`);
    assert.equal(inspectWalArchive(walArchiveDir).status, 'degraded');

    const drill = runPitrRestoreDrill({
      archiveDir: walArchiveDir, targetName: 'gt_pitr_t1', user: 'gt',
      verifySql: "SELECT string_agg(label, ',' ORDER BY id) FROM orders;", expectStdout: 'pre_backup,before_target',
    });
    assert.equal(drill.status, 'ok', drill.reason);
    assert.equal(drill.exitCode, 0);
    assert.equal(drill.verifyStdout, 'pre_backup,before_target');
    assert.match(drill.recoveredLsn, /^[0-9A-F]+\/[0-9A-F]+$/i);
    assert.equal(fs.statSync(path.join(walArchiveDir, DRILL_RECORD_FILE)).mode & 0o777, 0o600);
    const inspected = inspectWalArchive(walArchiveDir);
    assert.equal(inspected.status, 'ok');
    assert.equal(inspected.target, 'gt_pitr_t1');
    assert.ok(inspected.walCount >= 1);
  });

  it('negative controls: missing archive, corrupt WAL, and missing binaries fail closed', (t) => {
    if (!available) return t.skip('NOT CHECKED: PostgreSQL binaries unavailable');
    const missing = runPitrRestoreDrill({ archiveDir: path.join(rootDir, 'does-not-exist'), targetName: 'gt_pitr_t1', user: 'gt' });
    assert.equal(missing.status, 'not_checked');
    assert.equal(missing.exitCode, 2);
    const corruptDir = path.join(rootDir, 'corrupt_archive');
    fs.cpSync(walArchiveDir, corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, '0000000100000000000000FF'), Buffer.alloc(0));
    const corruptRes = runPitrRestoreDrill({ archiveDir: corruptDir, targetName: 'gt_pitr_t1', user: 'gt' });
    assert.equal(corruptRes.status, 'failed');
    assert.equal(corruptRes.exitCode, 1);
    assert.equal(inspectWalArchive(corruptDir).status, 'failed');
    const prev = process.env.GATETEST_PG_LOCAL_BIN_DIRS;
    process.env.GATETEST_PG_LOCAL_BIN_DIRS = '';
    try {
      const noBins = runPitrRestoreDrill({ archiveDir: walArchiveDir, targetName: 'gt_pitr_t1', user: 'gt' });
      assert.equal(noBins.status, 'not_checked');
      assert.equal(noBins.exitCode, 2);
    } finally {
      if (prev === undefined) delete process.env.GATETEST_PG_LOCAL_BIN_DIRS;
      else process.env.GATETEST_PG_LOCAL_BIN_DIRS = prev;
    }
  });
});
