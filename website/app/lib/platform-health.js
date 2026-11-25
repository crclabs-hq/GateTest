'use strict';

/**
 * `healthy` on GET /api/platform-status: the one boolean the sibling platforms'
 * status cards and the estate smoke probe read (docs/PLATFORM_STATUS.md). The
 * ONE definition (Doctrine #4), pure.
 *
 * It was the constant `true` until AUDIT-4: production answered `healthy: true`
 * while /api/health/deep said degraded and the backups had never succeeded. The
 * rule is the sibling platforms' own: only a fully ok, fresh verdict is healthy,
 * and "cannot tell" is not healthy.
 *
 *   healthy  every REQUIRED deep-health check (db, queue, ai) reads ok AND the
 *            backups read ok. Anything else (degraded, down, unknown, not
 *            measured, a failed / stale / unreadable backup) is false.
 *
 * `healthReasons` names why it is false with fixed codes only; `healthNotes` carries informational
 * codes (ai_unverified) that do not change the answer: no free text, no secret name,
 * no host. The checks themselves are not echoed (/api/health/deep has them).
 */

const { REQUIRED_CHECKS, AI_BYOK_REASON } = require('./health-composite');

const HEALTH_REASONS = Object.freeze([
  'deep_health_unreadable',
  'deep_db_not_ok',
  'deep_queue_not_ok',
  'deep_ai_not_ok',
  'backups_unreadable',
  'backups_not_checked',
  'backups_stale',
  'backups_failed',
  'backups_degraded',
]);

/** Informational only: explain nothing false, so they live apart from healthReasons. */
const HEALTH_NOTES = Object.freeze(['ai_unverified', 'ai_byok', 'browser_missing', 'self_scan_stale', 'self_scan_not_checked']);

/** A self-scan publication that has not been current for this long earns a note, never a red. */
const SELF_SCAN_NOTE_AFTER_MS = 24 * 60 * 60 * 1000;

const BACKUP_REASON = Object.freeze({
  not_checked: 'backups_not_checked',
  stale: 'backups_stale',
  failed: 'backups_failed',
  degraded: 'backups_degraded',
});

/**
 * @param {{ verdict?: { checks?: Record<string, { status?: string }> } | null, backups?: { status?: string } | null, browser?: { state?: string } | null, selfScan?: { status?: string, ageMinutes?: number | null } | null, builtAt?: string | null, nowMs?: number }} input
 * @returns {{ healthy: boolean, healthReasons: string[], healthNotes: string[] }}
 */
function computePlatformHealth(input) {
  const { verdict, backups, browser, selfScan, builtAt, nowMs } = input || {};
  const reasons = [];
  const notes = [];
  const checks = verdict && typeof verdict === 'object' && verdict.checks && typeof verdict.checks === 'object' ? verdict.checks : null;
  if (!checks) {
    reasons.push('deep_health_unreadable');
  } else {
    for (const name of REQUIRED_CHECKS) {
      const c = checks[name];
      // The AI reading is the last recorded call (never a live paid call): `unknown` means no
      // call in the window, a quiet day, unverified rather than unhealthy. A failing reading
      // (down, degraded, missing) is still a reason; db and queue keep "unknown is not healthy".
      if (name === 'ai' && c && c.status === 'not-checked' && c.reason === AI_BYOK_REASON) { notes.push('ai_byok'); continue; }
      if (name === 'ai' && c && (c.status === 'unknown' || c.status === 'not-checked')) { notes.push('ai_unverified'); continue; }
      if (!c || c.status !== 'ok') reasons.push(`deep_${name}_not_ok`);
    }
  }
  const status = backups && typeof backups === 'object' ? backups.status : undefined;
  if (status !== 'ok') reasons.push(BACKUP_REASON[status] || 'backups_unreadable');
  // The browser the website scan's live checks launch: a note (the site is up without it), never silent.
  if (browser && browser.state === 'missing') notes.push('browser_missing');
  selfScanNote(selfScan, builtAt, nowMs, notes);
  return { healthy: reasons.length === 0, healthReasons: reasons, healthNotes: notes };
}

/**
 * The self-scan publication (describePublication) not current for over 24 h: `stale` is
 * judged by the age of the last publish, `not_checked` by the age of the running build (no
 * publish exists to age). Informational: the unit that publishes it exits 0 on NOT CHECKED, so
 * this is the only place a persistently silent publisher shows.
 */
function selfScanNote(selfScan, builtAt, nowMs, notes) {
  if (!selfScan || typeof selfScan !== 'object') return;
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  if (selfScan.status === 'stale' && Number(selfScan.ageMinutes) * 60000 > SELF_SCAN_NOTE_AFTER_MS) {
    notes.push('self_scan_stale');
  } else if (selfScan.status === 'not_checked') {
    const built = Date.parse(builtAt);
    if (Number.isFinite(built) && now - built > SELF_SCAN_NOTE_AFTER_MS) notes.push('self_scan_not_checked');
  }
}

module.exports = { computePlatformHealth, HEALTH_REASONS, HEALTH_NOTES };
