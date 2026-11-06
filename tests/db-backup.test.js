'use strict';

// =============================================================================
// scripts/gatetest-db-backup.sh against a REAL local Postgres (ADR-009), and
// website/app/lib/backup-status.js reading what it writes.
// Control pairs (Doctrine #3): the clean run beside a corrupted dump, a dump
// whose sidecar was re-written to hide the damage, a missing database, an
// unconfigured off-box leg that must say "not checked" and not "ok".
// =============================================================================

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { startLocalPg } = require('./helpers/pg-local');
const { readBackupStatus, STALE_BACKUP_MS } = require('../website/app/lib/backup-status');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'gatetest-db-backup.sh');
const FINGERPRINT = path.join(ROOT, 'scripts', 'new-box', 'db-fingerprint.sh');

function fakeFs(files) {
  return {
    statSync(p) {
      if (!(p in files)) throw new Error('ENOENT');
      return { mtimeMs: files[p].mtimeMs };
    },
    readFileSync(p) {
      if (!(p in files) || files[p].text === undefined) throw new Error('ENOENT');
      return files[p].text;
    },
  };
}

describe('backup-status: the three-state contract', () => {
  const NOW = Date.parse('2026-11-02T12:00:00Z');
  const D = '/b';
  const mk = (over) => readBackupStatus({ dir: D, now: NOW, _fs: fakeFs(over) });
  const hoursAgo = (h) => NOW - h * 3600 * 1000;

  it('no files at all is not_checked, never ok', () => {
    const s = mk({});
    assert.equal(s.status, 'not_checked');
    assert.equal(s.verify, 'not_checked');
    assert.equal(s.offbox, 'not_checked');
    assert.equal(s.lastOkAt, null);
  });
  const OFF = (text) => ({ '/b/OFFBOX_STATE': { mtimeMs: NOW, text } });
  it('top-level status for every combination (ok only with a fresh dump AND an ok off-box copy)', () => {
    const fresh = { '/b/LAST_OK': { mtimeMs: hoursAgo(2) } };
    const ok = mk({ ...fresh, ...OFF('ok') });
    assert.deepEqual([ok.status, ok.reason], ['ok', null]);
    const none = mk(fresh);
    assert.deepEqual([none.status, none.reason], ['degraded', 'offbox_not_configured']);
    const notChecked = mk({ ...fresh, ...OFF('not_checked OFFBOX_HOST unset') });
    assert.deepEqual([notChecked.status, notChecked.reason], ['degraded', 'offbox_not_configured']);
    const failed = mk({ ...fresh, ...OFF('failed push') });
    assert.deepEqual([failed.status, failed.reason], ['degraded', 'offbox_failed']);
    assert.equal(mk({ '/b/LAST_OK': { mtimeMs: NOW - STALE_BACKUP_MS - 1000 }, ...OFF('ok') }).status, 'stale');
    assert.equal(mk({ ...fresh, ...OFF('ok'), '/b/LAST_ERROR': { mtimeMs: hoursAgo(1) } }).status, 'failed');
    assert.equal(mk({ ...OFF('ok') }).status, 'not_checked');
  });
  it('a LAST_ERROR newer than LAST_OK is failed; an older one is ignored', () => {
    assert.equal(mk({ '/b/LAST_OK': { mtimeMs: hoursAgo(5) }, '/b/LAST_ERROR': { mtimeMs: hoursAgo(1) } }).status, 'failed');
    assert.equal(mk({ '/b/LAST_OK': { mtimeMs: hoursAgo(1) }, '/b/LAST_ERROR': { mtimeMs: hoursAgo(5) }, ...OFF('ok') }).status, 'ok');
    assert.equal(mk({ '/b/LAST_ERROR': { mtimeMs: hoursAgo(1) } }).status, 'failed');
  });
  it('off-box reports only a fixed word and never the free-text reason', () => {
    const notChecked = mk({ '/b/OFFBOX_STATE': { mtimeMs: NOW, text: 'not_checked OFFBOX_HOST unset' } });
    assert.equal(notChecked.offbox, 'not_checked');
    assert.equal(mk({ '/b/OFFBOX_STATE': { mtimeMs: NOW, text: 'ok\n' } }).offbox, 'ok');
    const failed = mk({ '/b/OFFBOX_STATE': { mtimeMs: NOW, text: 'failed push to secret-host' } });
    assert.equal(failed.offbox, 'failed');
    assert.ok(!JSON.stringify(failed).includes('secret-host'));
    assert.equal(mk({ '/b/OFFBOX_STATE': { mtimeMs: NOW, text: 'surprise' } }).offbox, 'not_checked');
  });
  it('a missing directory on the real fs is not_checked and does not throw', () => {
    assert.equal(readBackupStatus({ dir: path.join(makeTempDir('gt-nobackup-'), 'absent') }).status, 'not_checked');
  });
});

describe('gatetest-db-backup.sh against a real Postgres', () => {
  let pg;
  let env;
  before(async () => {
    pg = startLocalPg();
    if (!pg.available) return;
    const e = { ...process.env, PGHOST: pg.socketDir, PGUSER: 'gt', PGDATABASE: 'postgres' };
    const run = (args) => spawnSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', ...args], { env: e, encoding: 'utf8' });
    const mkdb = run(['-c', 'CREATE DATABASE gatetest']);
    assert.equal(mkdb.status, 0, mkdb.stderr);
    const seed = run(['-d', 'gatetest', '-c',
      "CREATE TABLE scans (id serial PRIMARY KEY, repo text, body text); INSERT INTO scans (repo, body) SELECT 'r' || g, repeat('x', 200) FROM generate_series(1, 200) g; CREATE TABLE audit (id serial PRIMARY KEY, at timestamptz DEFAULT now(), note text); INSERT INTO audit (note) VALUES ('a'), ('b');"]);
    assert.equal(seed.status, 0, seed.stderr);
    env = {
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
      PGHOST: pg.socketDir, PGUSER: 'gt', GATETEST_DB_OSUSER: '', GATETEST_FINGERPRINT_SCRIPT: FINGERPRINT,
    };
  });
  after(() => { if (pg && pg.available) pg.stop(); });

  const backup = (dir, extra = {}, args = []) =>
    spawnSync('bash', [SCRIPT, ...args], { env: { ...env, GATETEST_BACKUP_DIR: dir, ...extra }, encoding: 'utf8' });
  const dumps = (dir) => fs.readdirSync(dir).filter((f) => /^gatetest-.*\.dump$/.test(f));

  it('nightly: dump, sha256, fingerprint, LAST_OK; off-box unconfigured says not_checked', (t) => {
    if (!pg.available) return t.skip(`NOT CHECKED: ${pg.reason}`);
    const dir = makeTempDir('gt-bk-');
    const r = backup(dir);
    assert.equal(r.status, 0, r.stderr);
    const [dump] = dumps(dir);
    assert.ok(dump, 'a dump was written');
    for (const side of ['.sha256', '.fingerprint']) assert.ok(fs.existsSync(path.join(dir, dump + side)), side);
    assert.ok(fs.existsSync(path.join(dir, 'LAST_OK')));
    assert.ok(!fs.existsSync(path.join(dir, 'LAST_ERROR')));
    assert.match(fs.readFileSync(path.join(dir, 'OFFBOX_STATE'), 'utf8'), /^not_checked OFFBOX_HOST unset/);
    const fp = fs.readFileSync(path.join(dir, `${dump}.fingerprint`), 'utf8');
    assert.match(fp, /public\.scans\t200\t/);
    assert.match(fp, /public\.audit\t2\t/);
    const s = readBackupStatus({ dir });
    assert.equal(s.status, 'degraded', 'a backup only on its own box must not read ok');
    assert.equal(s.reason, 'offbox_not_configured');
    assert.equal(s.offbox, 'not_checked');
  });

  it('off-box host without a gpg recipient is refused (never an unencrypted push)', (t) => {
    if (!pg.available) return t.skip(`NOT CHECKED: ${pg.reason}`);
    const dir = makeTempDir('gt-bk-');
    const r = backup(dir, { OFFBOX_HOST: 'backup.invalid' });
    assert.equal(r.status, 0, r.stderr);
    const state = fs.readFileSync(path.join(dir, 'OFFBOX_STATE'), 'utf8');
    assert.match(state, /^not_checked OFFBOX_GPG_RECIPIENT unset/);
  });

  it('verify: a good dump restores to the recorded fingerprint', (t) => {
    if (!pg.available) return t.skip(`NOT CHECKED: ${pg.reason}`);
    const dir = makeTempDir('gt-bk-');
    assert.equal(backup(dir).status, 0);
    const v = backup(dir, {}, ['--verify']);
    assert.equal(v.status, 0, v.stderr);
    assert.ok(fs.existsSync(path.join(dir, 'LAST_VERIFY_OK')));
    assert.equal(readBackupStatus({ dir }).verify, 'ok');
  });

  it('control: a dump changed on disk fails verify and health reads failed', (t) => {
    if (!pg.available) return t.skip(`NOT CHECKED: ${pg.reason}`);
    const dir = makeTempDir('gt-bk-');
    assert.equal(backup(dir).status, 0);
    const [dump] = dumps(dir);
    const bytes = fs.readFileSync(path.join(dir, dump));
    bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    fs.writeFileSync(path.join(dir, dump), bytes);
    const v = backup(dir, {}, ['--verify']);
    assert.notEqual(v.status, 0);
    assert.match(fs.readFileSync(path.join(dir, 'LAST_ERROR'), 'utf8'), /no longer matches its recorded sha256/);
    assert.ok(!fs.existsSync(path.join(dir, 'LAST_VERIFY_OK')));
    assert.equal(readBackupStatus({ dir }).status, 'failed');
  });

  it('control: damage hidden by re-writing the sha256 is still caught by the restore', (t) => {
    if (!pg.available) return t.skip(`NOT CHECKED: ${pg.reason}`);
    const dir = makeTempDir('gt-bk-');
    assert.equal(backup(dir).status, 0);
    const [dump] = dumps(dir);
    const file = path.join(dir, dump);
    const bytes = fs.readFileSync(file);
    fs.writeFileSync(file, bytes.subarray(0, Math.floor(bytes.length / 3)));
    const sum = spawnSync('shasum', ['-a', '256', file], { encoding: 'utf8' }).stdout.split(' ')[0];
    fs.writeFileSync(`${file}.sha256`, `${sum}  ${dump}\n`);
    const v = backup(dir, {}, ['--verify']);
    assert.notEqual(v.status, 0, 'a truncated dump must not verify');
    assert.match(fs.readFileSync(path.join(dir, 'LAST_ERROR'), 'utf8'), /^\S+ verify: /);
  });

  it('control: a database that does not exist fails and writes LAST_ERROR, no LAST_OK', (t) => {
    if (!pg.available) return t.skip(`NOT CHECKED: ${pg.reason}`);
    const dir = makeTempDir('gt-bk-');
    const r = backup(dir, { GATETEST_DB_NAME: 'no_such_db' });
    assert.notEqual(r.status, 0);
    assert.match(fs.readFileSync(path.join(dir, 'LAST_ERROR'), 'utf8'), /could not export a snapshot of no_such_db/);
    assert.ok(!fs.existsSync(path.join(dir, 'LAST_OK')));
    assert.equal(dumps(dir).length, 0, 'a failed dump leaves no partial file');
  });

  // A directory of wrapper scripts placed first on PATH, so a test can change what
  // pg_dump / pg_restore do without touching the script under test.
  function wrapperDir(name, body) {
    const dir = makeTempDir('gt-wrap-');
    const real = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body.replace(/REAL/g, real)}\n`, { mode: 0o755 });
    return dir;
  }
  const psqlLive = (sql) => spawnSync('psql', ['-X', '-q', '-d', 'gatetest', '-c', sql], { env: { ...process.env, PGHOST: pg.socketDir, PGUSER: 'gt' }, encoding: 'utf8' });

  it('control: a restore that silently loses a table fails (exit 0 from pg_restore, one table missing)', (t) => {
    if (!pg.available) return t.skip(`NOT CHECKED: ${pg.reason}`);
    const dir = makeTempDir('gt-bk-');
    const wrap = wrapperDir('pg_restore', 'case "$*" in *--list*) exec REAL "$@";; esac; for a; do last=$a; done; REAL -l "$last" | grep -v " audit" > "$last.list"; REAL -L "$last.list" "$@"; rc=$?; rm -f "$last.list"; exit $rc');
    const r = backup(dir, { PATH: `${wrap}:${env.PATH}` });
    assert.notEqual(r.status, 0, 'a backup that restores short must fail');
    assert.match(fs.readFileSync(path.join(dir, 'LAST_ERROR'), 'utf8'), /different fingerprint than the live database/);
    assert.equal(readBackupStatus({ dir }).status, 'failed');
  });

  it('control: any pg_restore error fails the backup, even when the tables look complete', (t) => {
    if (!pg.available) return t.skip(`NOT CHECKED: ${pg.reason}`);
    const dir = makeTempDir('gt-bk-');
    const wrap = wrapperDir('pg_restore', 'case "$*" in *--list*) exec REAL "$@";; esac; REAL "$@"; echo "simulated error" >&2; exit 1');
    const r = backup(dir, { PATH: `${wrap}:${env.PATH}` });
    assert.notEqual(r.status, 0);
    assert.match(fs.readFileSync(path.join(dir, 'LAST_ERROR'), 'utf8'), /pg_restore .* reported errors/);
  });

  it('the dump and the reference fingerprint come from one snapshot: a write between them causes no mismatch', (t) => {
    if (!pg.available) return t.skip(`NOT CHECKED: ${pg.reason}`);
    const dir = makeTempDir('gt-bk-');
    // Runs after the snapshot is exported and the live fingerprint is taken,
    // immediately before pg_dump reads: the worst moment for a concurrent write.
    const wrap = wrapperDir('pg_dump', `PGHOST='${pg.socketDir}' PGUSER=gt psql -X -q -d gatetest -c "INSERT INTO scans (repo, body) VALUES ('late', 'written during the backup')" || exit 9\nexec REAL "$@"`);
    const r = backup(dir, { PATH: `${wrap}:${env.PATH}` });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(dir, 'LAST_ERROR')));
    const [dump] = dumps(dir);
    const fp = fs.readFileSync(path.join(dir, `${dump}.fingerprint`), 'utf8');
    assert.match(fp, /public\.scans\t200\t/, 'the reference describes the snapshot, not the later write');
    // Positive control: the write really landed, so a live re-fingerprint differs.
    const live = spawnSync('bash', [FINGERPRINT, 'gatetest'], { env: { ...process.env, PGHOST: pg.socketDir, PGUSER: 'gt' }, encoding: 'utf8' }).stdout;
    assert.match(live, /public\.scans\t201\t/);
    assert.notEqual(live, fp);
    // And the drill still matches the snapshot fingerprint.
    assert.equal(backup(dir, {}, ['--verify']).status, 0);
  });

  it('retention keeps the newest N dumps and removes their sidecars', (t) => {
    if (!pg.available) return t.skip(`NOT CHECKED: ${pg.reason}`);
    const dir = makeTempDir('gt-bk-');
    for (const [i, day] of ['20200101', '20200102', '20200103'].entries()) {
      const f = path.join(dir, `gatetest-${day}T000000Z.dump`);
      for (const suffix of ['', '.sha256', '.fingerprint']) fs.writeFileSync(f + suffix, 'old');
      const when = new Date(Date.UTC(2020, 0, 1 + i));
      fs.utimesSync(f, when, when);
    }
    assert.equal(backup(dir, { GATETEST_BACKUP_KEEP: '2' }).status, 0);
    const left = dumps(dir).sort();
    assert.equal(left.length, 2);
    assert.ok(left.includes('gatetest-20200103T000000Z.dump'));
    assert.ok(!fs.existsSync(path.join(dir, 'gatetest-20200101T000000Z.dump.sha256')));
  });
});
