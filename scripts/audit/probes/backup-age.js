'use strict';

/**
 * backup-age: the nightly dump's health files (/var/backups/gatetest), read by
 * the same reader /api/platform-status uses (website/app/lib/backup-status.js).
 * `stale` (no good dump in 36 h) and `failed` are P0; a weekly restore drill
 * that is stale is P1; `degraded` (no verified off-box copy) is P2: a backup
 * that exists only on the box it protects is a standing risk, said plainly.
 * No health file at all is not_checked (a fresh box, or the unit never ran).
 */

const { ok, breach, notChecked } = require('../lib');
const backup = require('../../../website/app/lib/backup-status');

const ID = 'backup-age';

async function run(ctx) {
  const read = ctx.readBackupStatus || backup.readBackupStatus;
  const s = read({ now: ctx.now.getTime() });
  const threshold = { staleAfterHours: backup.STALE_BACKUP_MS / 3600000, verifyStaleAfterDays: backup.STALE_VERIFY_MS / 86400000 };
  const value = { status: s.status, lastOkAt: s.lastOkAt, lastVerifyOkAt: s.lastVerifyOkAt, offbox: s.offbox };
  if (s.status === 'not_checked') return notChecked(ID, 'no backup health file (LAST_OK) is readable', { value });
  const breaches = [];
  if (s.status === 'stale' || s.status === 'failed') {
    breaches.push({ key: s.status, severity: 'P0', summary: `database backup is ${s.status}${s.reason ? ` (${s.reason})` : ''}; last good dump ${s.lastOkAt || 'never'}`, evidence: { lastOkAt: s.lastOkAt, reason: s.reason } });
  }
  if (s.status === 'degraded') {
    breaches.push({ key: 'offbox', severity: 'P2', summary: `database backup has no verified off-box copy (${s.reason})`, evidence: { offbox: s.offbox, reason: s.reason } });
  }
  if (s.verify === 'stale') {
    breaches.push({ key: 'restore-drill', severity: 'P1', summary: `restore drill is stale; last verify ${s.lastVerifyOkAt}`, evidence: { lastVerifyOkAt: s.lastVerifyOkAt } });
  }
  return breaches.length ? breach(ID, breaches, { value, threshold }) : ok(ID, { value, threshold });
}

module.exports = { id: ID, area: 'data', run };
