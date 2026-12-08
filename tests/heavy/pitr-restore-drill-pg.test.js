'use strict';

const { describe, it, before, after } = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('../helpers/tmp-dir');
const { DRILL_RECORD_FILE, inspectWalArchive } = require('../../src/core/pitr-wal-archive');
const { findPgBin, runAsPg, sleepSync, makePgSocketDir, runPitrRestoreDrill } = require('../../scripts/ops/pitr-restore-drill');

describe('real PostgreSQL WAL archiving + PITR restore drill (GT-F.125)', () => {
  const bins = { initdb: findPgBin('initdb'), pgCtl: findPgBin('pg_ctl'), pgBasebackup: findPgBin('pg_basebackup'), psql: findPgBin('psql') };
  const available = Boolean(bins.initdb && bins.pgCtl && bins.pgBasebackup && bins.psql);
  let rootDir; let dataDir; let sockDir; let extSock = false; let walArchiveDir;

  const psqlExec = (sql) => spawnSync(bins.psql, ['-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-h', sockDir, '-U', 'gt', '-d', 'postgres', '-c', sql], { encoding: 'utf8' });

  before(() => {
    if (!available) return;
    rootDir = makeTempDir('gt-pitr-pg-');
    dataDir = path.join(rootDir, 'data');
    walArchiveDir = path.join(rootDir, 'wal_archive');
    ({ sockDir, external: extSock } = makePgSocketDir(rootDir));
    fs.mkdirSync(walArchiveDir, { mode: 0o700 });
    if (process.getuid && process.getuid() === 0) { spawnSync('chown', ['-R', 'postgres', rootDir]); if (extSock) spawnSync('chown', ['-R', 'postgres', sockDir]); }
    assert.equal(runAsPg(bins.initdb, ['-D', dataDir, '-A', 'trust', '-U', 'gt', '-E', 'UTF8', '--no-sync']).status, 0);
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

  it('recovers by targetName and targetTime (Z) undoing DROP TABLE and enforces exact/read-only verifySql', (t) => {
    if (!available) return t.skip('NOT CHECKED: PostgreSQL binaries unavailable');
    assert.equal(psqlExec("CREATE TABLE orders (id serial PRIMARY KEY, label text NOT NULL); INSERT INTO orders (label) VALUES ('pre_backup');").status, 0);
    assert.equal(runAsPg(bins.pgBasebackup, ['-D', path.join(walArchiveDir, 'basebackup'), '-Fp', '-X', 'fetch', '-h', sockDir, '-U', 'gt']).status, 0);
    assert.equal(psqlExec("INSERT INTO orders (label) VALUES ('before_target');").status, 0);
    const rp = psqlExec("SELECT pg_walfile_name(pg_create_restore_point('gt_pitr_t1'));");
    assert.equal(rp.status, 0, rp.stderr);
    const targetTimeZ = psqlExec("SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"');").stdout.trim();
    sleepSync(200);
    assert.equal(psqlExec('DROP TABLE orders;').status, 0);
    const dropWal = psqlExec('SELECT pg_walfile_name(pg_current_wal_lsn());').stdout.trim();
    assert.equal(psqlExec('SELECT pg_switch_wal();').status, 0);
    assert.notEqual(psqlExec('SELECT count(*) FROM orders;').status, 0, 'table must be dropped on primary');

    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !fs.existsSync(path.join(walArchiveDir, dropWal))) sleepSync(100);
    assert.ok(fs.existsSync(path.join(walArchiveDir, dropWal)), `WAL ${dropWal} archived`);
    assert.equal(inspectWalArchive(walArchiveDir).status, 'degraded');

    const byName = runPitrRestoreDrill({
      archiveDir: walArchiveDir, targetName: 'gt_pitr_t1', user: 'gt',
      verifySql: "SELECT string_agg(label, ',' ORDER BY id) FROM orders;", expectStdout: 'pre_backup,before_target',
    });
    assert.equal(byName.status, 'ok', byName.reason);
    assert.equal(byName.verifySqlPassed, true);
    assert.equal(byName.verifyStdout, 'pre_backup,before_target');
    assert.match(byName.recoveredLsn, /^[0-9A-F]+\/[0-9A-F]+$/i);
    assert.equal(fs.statSync(path.join(walArchiveDir, DRILL_RECORD_FILE)).mode & 0o777, 0o600);
    assert.equal(inspectWalArchive(walArchiveDir).status, 'ok');

    const byTime = runPitrRestoreDrill({ archiveDir: walArchiveDir, targetTime: targetTimeZ, user: 'gt', verifySql: "SELECT string_agg(label, ',' ORDER BY id) FROM orders;", expectStdout: 'pre_backup,before_target' });
    assert.equal(byTime.status, 'ok', byTime.reason);
    assert.equal(runPitrRestoreDrill({ archiveDir: walArchiveDir, targetName: 'gt_pitr_t1', user: 'gt', verifySql: "SELECT string_agg(label, ',' ORDER BY id) FROM orders;", expectStdout: 'pre_backup' }).reason, 'verify_sql_mismatch');
    assert.equal(runPitrRestoreDrill({ archiveDir: walArchiveDir, targetName: 'gt_pitr_t1', user: 'gt', verifySql: 'SELECT label FROM orders WHERE 1=0' }).reason, 'verify_sql_empty_output');
    for (const bad of ["SELECT U&\"!0070g_read_file\" UESCAPE '!' ('/etc/passwd', 0, 20)", "SELECT query_to_xml('SELECT pg_read_file(''/etc/passwd'', 0, 20)', true, false, '')", 'INSERT INTO orders(label) VALUES (1)', 'DROP TABLE orders']) {
      assert.equal(runPitrRestoreDrill({ archiveDir: walArchiveDir, targetName: 'gt_pitr_t1', user: 'gt', verifySql: bad }).status, 'failed');
    }
    const rbacDenied = runPitrRestoreDrill({ archiveDir: walArchiveDir, targetName: 'gt_pitr_t1', user: 'gt', verifySql: 'SELECT pg_ls_waldir()' });
    assert.equal(rbacDenied.status, 'failed');
    assert.match(rbacDenied.reason, /permission denied/i);
    const noSql = runPitrRestoreDrill({ archiveDir: walArchiveDir, targetName: 'gt_pitr_t1', user: 'gt' });
    assert.equal(noSql.status, 'ok'); assert.equal(noSql.verifySqlPassed, null);
  });

  it('negative controls: missing archive, corrupt WAL, unsafe verifySql, and missing binaries fail closed', (t) => {
    if (!available) return t.skip('NOT CHECKED: PostgreSQL binaries unavailable');
    assert.equal(runPitrRestoreDrill({ archiveDir: path.join(rootDir, 'does-not-exist'), targetName: 'gt_pitr_t1', user: 'gt' }).exitCode, 2);
    assert.equal(runPitrRestoreDrill({ archiveDir: walArchiveDir, targetName: 'gt_pitr_t1', user: 'gt', verifySql: '\\! id' }).exitCode, 1);
    const corruptDir = path.join(rootDir, 'corrupt_archive');
    fs.cpSync(walArchiveDir, corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, '0000000100000000000000FF'), Buffer.alloc(0));
    assert.equal(runPitrRestoreDrill({ archiveDir: corruptDir, targetName: 'gt_pitr_t1', user: 'gt' }).exitCode, 1);
    assert.equal(inspectWalArchive(corruptDir).status, 'failed');
    const prev = process.env.GATETEST_PG_LOCAL_BIN_DIRS;
    process.env.GATETEST_PG_LOCAL_BIN_DIRS = '';
    try { assert.equal(runPitrRestoreDrill({ archiveDir: walArchiveDir, targetName: 'gt_pitr_t1', user: 'gt' }).exitCode, 2); } finally {
      if (prev === undefined) delete process.env.GATETEST_PG_LOCAL_BIN_DIRS;
      else process.env.GATETEST_PG_LOCAL_BIN_DIRS = prev;
    }
  });
});
