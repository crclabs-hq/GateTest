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
 * `healthReasons` names why with fixed codes only: no free text, no secret name,
 * no host. The checks themselves are not echoed (/api/health/deep has them).
 */

const { REQUIRED_CHECKS } = require('./health-composite');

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

const BACKUP_REASON = Object.freeze({
  not_checked: 'backups_not_checked',
  stale: 'backups_stale',
  failed: 'backups_failed',
  degraded: 'backups_degraded',
});

/**
 * @param {{ verdict?: { checks?: Record<string, { status?: string }> } | null, backups?: { status?: string } | null }} input
 * @returns {{ healthy: boolean, healthReasons: string[] }}
 */
function computePlatformHealth(input) {
  const { verdict, backups } = input || {};
  const reasons = [];
  const checks = verdict && typeof verdict === 'object' && verdict.checks && typeof verdict.checks === 'object' ? verdict.checks : null;
  if (!checks) {
    reasons.push('deep_health_unreadable');
  } else {
    for (const name of REQUIRED_CHECKS) {
      const c = checks[name];
      if (!c || c.status !== 'ok') reasons.push(`deep_${name}_not_ok`);
    }
  }
  const status = backups && typeof backups === 'object' ? backups.status : undefined;
  if (status !== 'ok') reasons.push(BACKUP_REASON[status] || 'backups_unreadable');
  return { healthy: reasons.length === 0, healthReasons: reasons };
}

module.exports = { computePlatformHealth, HEALTH_REASONS };
