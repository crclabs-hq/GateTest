/**
 * backup-status: reads the health files scripts/gatetest-db-backup.sh writes
 * on the box (ADR-009) and answers with the three-state contract: ok, stale,
 * failed, or not_checked. A missing directory or file is not_checked, never ok
 * (Doctrine #1): a laptop, a fresh box and a box whose timer never ran all say
 * so instead of looking healthy.
 *
 * Public-safe by construction (it feeds /api/platform-status): only a status
 * word, timestamps and a fixed off-box word. The free-text reason in
 * OFFBOX_STATE and the body of LAST_ERROR are never returned.
 *
 * Same DI shape as pull-deploy-status.js: an injectable `_fs` and `now`.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_DIR = '/var/backups/gatetest';
// The nightly runs at 03:45 with up to 5 minutes of jitter; 36h means one
// whole night was missed. The weekly drill gets 8 days.
const STALE_BACKUP_MS = 36 * 60 * 60 * 1000;
const STALE_VERIFY_MS = 8 * 24 * 60 * 60 * 1000;

function backupDir() {
  return process.env.GATETEST_BACKUP_DIR || DEFAULT_DIR;
}

function mtimeMs(_fs, file) {
  try {
    return _fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

function iso(ms) {
  return ms === null ? null : new Date(ms).toISOString();
}

function offboxWord(_fs, dir) {
  let raw;
  try {
    raw = _fs.readFileSync(path.join(dir, 'OFFBOX_STATE'), 'utf8');
  } catch {
    return 'not_checked';
  }
  const word = raw.trim().split(/\s+/)[0];
  return word === 'ok' || word === 'failed' ? word : 'not_checked';
}

/**
 * @param {object} [opts]
 * @param {object} [opts._fs] injectable fs for tests
 * @param {string} [opts.dir] override for tests
 * @param {number} [opts.now] epoch ms, for tests
 * @returns {{status:'ok'|'stale'|'failed'|'not_checked', lastOkAt:string|null,
 *   lastVerifyOkAt:string|null, verify:'ok'|'stale'|'not_checked', offbox:'ok'|'failed'|'not_checked'}}
 */
function readBackupStatus(opts = {}) {
  const { _fs = fs, dir = backupDir(), now = Date.now() } = opts;
  const lastOk = mtimeMs(_fs, path.join(dir, 'LAST_OK'));
  const lastVerify = mtimeMs(_fs, path.join(dir, 'LAST_VERIFY_OK'));
  const lastError = mtimeMs(_fs, path.join(dir, 'LAST_ERROR'));

  let status;
  if (lastError !== null && (lastOk === null || lastError >= lastOk)) status = 'failed';
  else if (lastOk === null) status = 'not_checked';
  else if (now - lastOk > STALE_BACKUP_MS) status = 'stale';
  else status = 'ok';

  let verify = 'not_checked';
  if (lastVerify !== null) verify = now - lastVerify > STALE_VERIFY_MS ? 'stale' : 'ok';

  return {
    status,
    lastOkAt: iso(lastOk),
    lastVerifyOkAt: iso(lastVerify),
    verify,
    offbox: offboxWord(_fs, dir),
  };
}

module.exports = { readBackupStatus, backupDir, STALE_BACKUP_MS, STALE_VERIFY_MS };
