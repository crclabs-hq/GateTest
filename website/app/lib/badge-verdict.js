'use strict';

/**
 * GT-C.26: the ONE place a public badge or status endpoint decides what to say
 * about a repository. Five honest states, each with its own words (never only a
 * colour):
 *
 *   passed       latest complete scan, nothing failed, no findings
 *   blocked      latest complete scan, at least one module failed
 *   advisory     latest complete scan, findings but no failed module
 *   not_checked  no completed scan, an incomplete / cut scan, an unreadable
 *                record, or a verdict older than BADGE_STALE_DAYS
 *   not_public   private, unknown or unscanned visibility: no verdict, no
 *                score, no findings (unknown is private)
 *
 * A stale `passed` is never shown as passed: it is `not_checked`.
 * Plain CJS so tests can require() it; the routes import it.
 */

const { storedGradeWithheldOf } = require('./gate-verdict');
const { isPublicRepo, repoUrlIsRepo } = require('./scan-history-store.js');
const { FREE_TIER } = require('./scan-claim');

// Named SVG colours on purpose: tests/no-hardcoded-color-literals.test.js only ratchets down.
/** A verdict older than this is not current: the badge says NOT CHECKED. */
const BADGE_STALE_DAYS = 30;
const BADGE_STALE_MS = BADGE_STALE_DAYS * 24 * 60 * 60 * 1000;

const STATES = Object.freeze({
  passed: { text: 'passed', bg: 'seagreen' },
  blocked: { text: 'blocked', bg: 'firebrick' },
  advisory: { text: 'advisory', bg: 'chocolate' },
  not_checked: { text: 'NOT CHECKED', bg: 'dimgray' },
  not_public: { text: 'not public', bg: 'gray' },
});

function shape(state, reason, extra) {
  return { state, text: STATES[state].text, bg: STATES[state].bg, reason, ...extra };
}

/** The neutral answer for a repository that may not wear a public verdict. No score, no findings. */
function notPublicVerdict() {
  return shape('not_public', 'no public verdict for this repository', {});
}

/**
 * The verdict a stored `scans` row may wear. `row` is null for no completed scan.
 * @param {{score?: number|null, results?: unknown, completed_at?: unknown, created_at?: unknown}|null} row
 * @param {number} [now] epoch ms (injectable for tests)
 */
function verdictOfRow(row, now = Date.now()) {
  if (!row) return shape('not_checked', 'no completed scan on record', {});
  const when = Date.parse(String(row.completed_at || row.created_at || ''));
  const scannedAt = Number.isFinite(when) ? new Date(when).toISOString() : null;
  const base = { scannedAt };
  if (scannedAt === null) return shape('not_checked', 'scan time unknown', base);
  if (now - when > BADGE_STALE_MS) {
    return shape('not_checked', `latest scan is older than ${BADGE_STALE_DAYS} days`, base);
  }
  if (!Array.isArray(row.results)) return shape('not_checked', 'scan record unreadable', base);
  if (row.score === null || row.score === undefined || storedGradeWithheldOf({ ...row, status: 'completed' }) !== null) {
    return shape('not_checked', 'latest scan did not check everything', base);
  }
  const mods = row.results.filter((m) => m && typeof m === 'object');
  const failed = mods.filter((m) => String(m.status || '').toLowerCase().startsWith('fail')).length;
  const issues = mods.reduce((n, m) => n + (Number(m.issues) || 0), 0);
  const counts = { score: row.score, modules: mods.length, failedModules: failed, issues };
  if (failed > 0) return shape('blocked', `${failed} module(s) failed`, { ...base, ...counts });
  if (issues > 0) return shape('advisory', `${issues} finding(s), none blocking`, { ...base, ...counts });
  return shape('passed', 'latest scan complete, no findings', { ...base, ...counts });
}

/**
 * The public verdict for owner/repo. Visibility gate first (fail closed), then the exact
 * repository's newest completed account scan. Any read error is not_public, never a verdict.
 * @param {Function} sql tagged-template SQL client
 */
async function loadBadgeVerdict(sql, owner, repo, now = Date.now()) {
  const named = /^[A-Za-z0-9_.-]+$/.test(owner || '') && /^[A-Za-z0-9_.-]+$/.test(repo || '');
  if (!named) return notPublicVerdict();
  try {
    if (!(await isPublicRepo(sql, owner, repo))) return notPublicVerdict();
    const candidates = await sql`
      SELECT repo_url, score, results, completed_at, created_at
      FROM scans
      WHERE repo_url ILIKE ${'%' + owner + '/' + repo + '%'}
        AND status = 'completed'
        AND tier <> ${FREE_TIER}
      ORDER BY completed_at DESC NULLS LAST, created_at DESC
      LIMIT 50
    `;
    const row = candidates.find((r) => repoUrlIsRepo(r.repo_url, owner, repo)) || null;
    return verdictOfRow(row, now);
  } catch { // error-ok: an unreadable store gives no verdict (fail closed)
    return notPublicVerdict();
  }
}

/** The grey label segment every badge starts with. */
const LABEL_BG = 'darkslategray';

module.exports = { LABEL_BG, BADGE_STALE_DAYS, BADGE_STALE_MS, STATES, verdictOfRow, notPublicVerdict, loadBadgeVerdict };
