#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DRILL_RECORD_FILE, buildPitrRecoveryConf, inspectWalArchive } = require('../../src/core/pitr-wal-archive');

function findPgBin(name) {
  const only = process.env.GATETEST_PG_LOCAL_BIN_DIRS;
  if (only !== undefined) {
    return only.split(path.delimiter).filter(Boolean).map((d) => path.join(d, name)).find((p) => fs.existsSync(p)) || null;
  }
  const which = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
  if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
  const dirs = ['/opt/homebrew/bin'];
  if (fs.existsSync('/usr/lib/postgresql')) {
    for (const v of fs.readdirSync('/usr/lib/postgresql').sort().reverse()) dirs.push(path.join('/usr/lib/postgresql', v, 'bin'));
  }
  return dirs.map((d) => path.join(d, name)).find((p) => fs.existsSync(p)) || null;
}

const runAsPg = (cmd, args, opts = {}) => (process.getuid && process.getuid() === 0
  ? spawnSync('runuser', ['-u', 'postgres', '--', cmd, ...args], { encoding: 'utf8', ...opts })
  : spawnSync(cmd, args, { encoding: 'utf8', ...opts }));

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function writeDrillRecordAtomic(recordPath, payload) {
  if (!recordPath) return;
  try {
    const st = fs.lstatSync(recordPath);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error('Refusing non-regular drill record target');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  const tmp = `${recordPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, recordPath);
}

function makePgSocketDir(parent) {
  const inside = path.join(parent, 's');
  if (path.join(inside, '.s.PGSQL.5432').length <= 96) {
    fs.mkdirSync(inside, { mode: 0o700 });
    return { sockDir: inside, external: false };
  }
  const shortDir = fs.mkdtempSync(path.join('/tmp', 'gtp-'));
  fs.chmodSync(shortDir, 0o700);
  return { sockDir: shortDir, external: true };
}

function runPitrRestoreDrill(opts = {}) {
  const startedAt = Date.now();
  const archiveDir = opts.archiveDir || process.env.PITR_ARCHIVE_DIR || '';
  const baseBackupDir = opts.baseBackupDir || (archiveDir ? path.join(archiveDir, 'basebackup') : '');
  const recordPath = opts.recordPath === null ? null : (opts.recordPath || (archiveDir ? path.join(archiveDir, DRILL_RECORD_FILE) : null));
  const target = opts.targetName || opts.targetTime || null;
  const targetType = opts.targetName ? 'name' : 'time';
  const db = opts.db || 'postgres'; const user = opts.user || process.env.PGUSER || 'gt';
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 60000;
  const [pgCtl, psql, postgres] = ['pg_ctl', 'psql', 'postgres'].map(findPgBin);
  if (!pgCtl || !psql || !postgres) return { status: 'not_checked', verified: false, exitCode: 2, reason: 'pg_binaries_missing' };
  if (!archiveDir || !fs.existsSync(archiveDir) || !fs.existsSync(path.join(baseBackupDir, 'PG_VERSION'))) return { status: 'not_checked', verified: false, exitCode: 2, reason: 'missing_archive_or_basebackup' };
  let recoveryLines;
  try { recoveryLines = buildPitrRecoveryConf({ archiveDir, targetName: opts.targetName, targetTime: opts.targetTime }); } catch (err) {
    return { status: 'failed', verified: false, exitCode: 1, reason: err.message };
  }

  const finish = (status, reason, extra = {}) => {
    const rec = {
      status, verified: status === 'ok', completedAt: new Date().toISOString(), durationMs: Date.now() - startedAt,
      targetType, target, recoveredLsn: extra.recoveredLsn || null, verifySqlPassed: extra.verifySqlPassed ?? null, reason,
    };
    if (status === 'ok' || status === 'failed') writeDrillRecordAtomic(recordPath, rec);
    return { ...rec, exitCode: status === 'ok' ? 0 : status === 'not_checked' ? 2 : 1, verifyStdout: extra.verifyStdout || '' };
  };

  const pre = inspectWalArchive(archiveDir, { baseBackupDir, drillRecordPath: null });
  if (pre.status === 'not_checked' || pre.status === 'failed') return finish(pre.status, pre.reason);

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-pitr-'));
  const dataDir = path.join(scratch, 'data');
  const { sockDir, external: extSock } = makePgSocketDir(scratch);
  const logFile = path.join(scratch, 'postgres.log');
  try {
    fs.cpSync(baseBackupDir, dataDir, { recursive: true, preserveTimestamps: true });
    fs.chmodSync(dataDir, 0o700);
    for (const stale of ['postmaster.pid', 'standby.signal']) fs.rmSync(path.join(dataDir, stale), { force: true });
    fs.writeFileSync(path.join(dataDir, 'recovery.signal'), '', { mode: 0o600 });
    fs.appendFileSync(path.join(dataDir, 'postgresql.auto.conf'), `\n${[
      "listen_addresses = ''", `unix_socket_directories = '${sockDir}'`,
      'archive_mode = off', "archive_command = ''", 'fsync = off', ...recoveryLines,
    ].join('\n')}\n`);
    if (process.getuid && process.getuid() === 0) {
      spawnSync('chown', ['-R', 'postgres', scratch]);
      if (extSock) spawnSync('chown', ['-R', 'postgres', sockDir]);
    }
    const start = runAsPg(pgCtl, ['-D', dataDir, '-l', logFile, '-w', '-t', String(Math.max(5, Math.ceil(timeoutMs / 1000))), 'start']);
    if (start.status !== 0) {
      const logTail = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(-320).trim() : '';
      return finish('failed', `pg_recovery_start_failed:${(logTail || start.stderr || 'exit').slice(0, 220)}`);
    }
    const q = (sqlText) => spawnSync(psql, ['-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-h', sockDir, '-U', user, '-d', db], { input: sqlText, encoding: 'utf8' });
    const deadline = Date.now() + timeoutMs; let promoted = false;
    while (Date.now() < deadline) {
      const r = q('SELECT pg_is_in_recovery();\n');
      if (r.status === 0 && r.stdout.trim() === 'f') { promoted = true; break; }
      sleepSync(150);
    }
    if (!promoted) return finish('failed', 'recovery_promotion_timeout');
    const lsnRes = q('SELECT pg_current_wal_lsn()::text;\n');
    const recoveredLsn = lsnRes.status === 0 ? lsnRes.stdout.trim() : '';
    if (!/^[0-9A-F]+\/[0-9A-F]+$/i.test(recoveredLsn)) return finish('failed', 'unable_to_read_recovered_lsn');
    let verifyStdout = '';
    if (opts.verifySql) {
      const vr = q(`BEGIN TRANSACTION READ ONLY;\n${opts.verifySql}\nROLLBACK;\n`);
      verifyStdout = (vr.stdout || '').trim();
      if (vr.status !== 0) return finish('failed', `verify_sql_failed:${(vr.stderr || '').trim().slice(0, 180)}`, { recoveredLsn, verifySqlPassed: false });
      if (opts.expectStdout && !verifyStdout.includes(opts.expectStdout)) return finish('failed', 'verify_sql_mismatch', { recoveredLsn, verifySqlPassed: false, verifyStdout });
    }
    return finish('ok', 'verified_pitr_drill', { recoveredLsn, verifySqlPassed: true, verifyStdout });
  } finally {
    runAsPg(pgCtl, ['-D', dataDir, '-m', 'immediate', 'stop']);
    fs.rmSync(scratch, { recursive: true, force: true });
    if (extSock) fs.rmSync(sockDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const opts = {};
  const map = { '--archive-dir': 'archiveDir', '--basebackup-dir': 'baseBackupDir', '--target-name': 'targetName', '--target-time': 'targetTime', '--verify-sql': 'verifySql', '--expect-stdout': 'expectStdout', '--record-path': 'recordPath', '--db': 'db', '--user': 'user' };
  for (let i = 0; i < argv.length; i += 1) {
    if (map[argv[i]]) opts[map[argv[i]]] = argv[++i];
    else if (argv[i] === '--timeout-ms') opts.timeoutMs = Number(argv[++i]);
    else if (argv[i] === '--json') opts.json = true;
  }
  return opts;
}

if (require.main === module) {
  const res = runPitrRestoreDrill(parseCliArgs(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(res)}\n`);
  process.exit(res.exitCode);
}

module.exports = { findPgBin, runAsPg, sleepSync, makePgSocketDir, runPitrRestoreDrill, parseCliArgs };
