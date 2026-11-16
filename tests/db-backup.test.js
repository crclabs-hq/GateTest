'use strict';

// =============================================================================
// website/app/lib/backup-status.js: the three-state contract over fake files.
// The real-PostgreSQL run of scripts/gatetest-db-backup.sh is the heavy test
// tests/heavy/db-backup-pg.test.js (merge gate, 120 s per file).
// Control pairs (Doctrine #3): every top-level state beside the inputs that
// must not produce it; "ok" only with a fresh dump AND an ok off-box copy.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { readBackupStatus, STALE_BACKUP_MS, FAIL_CATEGORIES } = require('../website/app/lib/backup-status');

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
    openSync(p) {
      if (!(p in files) || files[p].text === undefined) throw new Error('ENOENT');
      return p;
    },
    readSync(p, buf, off, len) {
      return Buffer.from(files[p].text).copy(buf, off, 0, len);
    },
    closeSync() {},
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

describe('backup-status: a failed status names a fixed category, never free text', () => {
  const NOW = Date.parse('2026-11-02T12:00:00Z');
  const failedWith = (text) => {
    const files = { '/b/LAST_ERROR': { mtimeMs: NOW, text } };
    return readBackupStatus({ _fs: fakeFs(files), dir: '/b', now: NOW });
  };
  it('a known category token gives backup_failed:<category> and no path leaks', () => {
    const r = failedWith('dump 2026-11-07T00:00:00Z pg_dump of gatetest failed /var/secret/path\n');
    assert.deepEqual([r.status, r.reason], ['failed', 'backup_failed:dump']);
    assert.ok(!JSON.stringify(r).includes('/var/secret'));
  });
  it('every category in the closed set is accepted', () => {
    for (const c of FAIL_CATEGORIES) assert.equal(failedWith(`${c} t x`).reason, `backup_failed:${c}`);
  });
  it('control: an old free-text file, a planted token and an empty file are unknown', () => {
    assert.equal(failedWith('2026-11-07T00:00:00Z pg_dump failed /var/secret\n').reason, 'backup_failed:unknown');
    const planted = failedWith('<script> dump x');
    assert.equal(planted.reason, 'backup_failed:unknown');
    assert.ok(!JSON.stringify(planted).includes('script'));
    assert.equal(failedWith('').reason, 'backup_failed:unknown');
  });
  it('control: an ok-but-degraded status keeps its offbox reason', () => {
    const files = { '/b/LAST_OK': { mtimeMs: NOW - 3600000 } };
    assert.equal(readBackupStatus({ _fs: fakeFs(files), dir: '/b', now: NOW }).reason, 'offbox_not_configured');
  });
});
