'use strict';

/**
 * GT-C.26: the ONE decision behind every public badge and status endpoint. Five states, each with its own
 * words (never only a colour): passed, blocked, advisory, not_checked (no, cut, unreadable or stale scan) and
 * not_public (private, unknown or unscanned: no verdict, no score, no findings). A stale pass is not_checked.
 */

const { storedGradeWithheldOf, ungradedBadgeText } = require('./gate-verdict');
const { isPublicRepo, repoUrlIsRepo } = require('./scan-history-store.js');
const { FREE_TIER } = require('./scan-claim');

/** A verdict older than this is not current: the badge says NOT CHECKED. Named SVG colours: no hex literals. */
const BADGE_STALE_DAYS = 30;
const BADGE_STALE_MS = BADGE_STALE_DAYS * 24 * 60 * 60 * 1000;

const STATES = Object.freeze({
  passed: { text: 'passed', bg: 'seagreen' },
  blocked: { text: 'blocked', bg: 'firebrick' },
  advisory: { text: 'advisory', bg: 'chocolate' },
  not_checked: { text: 'NOT CHECKED', bg: 'dimgray' },
  not_public: { text: 'not public', bg: 'gray' },
});

function shape(state, sentence, extra) {
  return { state, text: STATES[state].text, bg: STATES[state].bg, sentence, ...extra };
}

/** The neutral answer for a repository that may not wear a public verdict. No score, no findings. */
function notPublicVerdict() {
  return shape('not_public', 'no public verdict for this repository', {});
}

/** The verdict a stored `scans` row (or null: no completed scan) may wear; `now` is epoch ms, injectable. */
function verdictOfRow(row, now = Date.now()) {
  if (!row) return shape('not_checked', 'no completed scan on record', { text: 'not scanned', bg: 'gray' });
  const when = Date.parse(String(row.completed_at || row.created_at || ''));
  const scannedAt = Number.isFinite(when) ? new Date(when).toISOString() : null;
  const base = { scannedAt };
  if (scannedAt === null) return shape('not_checked', 'scan time unknown', base);
  if (now - when > BADGE_STALE_MS) {
    return shape('not_checked', `latest scan is older than ${BADGE_STALE_DAYS} days`, base);
  }
  if (!Array.isArray(row.results)) return shape('not_checked', 'scan record unreadable', base);
  if (row.score === null || row.score === undefined || storedGradeWithheldOf({ ...row, status: 'completed' }) !== null) {
    // A cut / fallback / report-only scan keeps the engine's own words (GT-F.15), never a letter.
    return shape('not_checked', 'latest scan did not check everything', { ...base, text: ungradedBadgeText() });
  }
  const mods = row.results.filter((m) => m && typeof m === 'object');
  const failed = mods.filter((m) => String(m.status || '').toLowerCase().startsWith('fail')).length;
  const issues = mods.reduce((n, m) => n + (Number(m.issues) || 0), 0);
  const counts = { score: row.score, modules: mods.length, failedModules: failed, issues };
  if (failed > 0) return shape('blocked', `${failed} module(s) failed`, { ...base, ...counts });
  if (issues > 0) return shape('advisory', `${issues} finding(s), none blocking`, { ...base, ...counts });
  return shape('passed', 'latest scan complete, no findings', { ...base, ...counts });
}

/** `{ isPublic, row }`: the newest account scan of a PUBLIC owner/repo, the one query behind every badge. Throws on a read error. */
async function loadPublicScanRow(sql, owner, repo) {
  const named = /^[A-Za-z0-9_.-]+$/.test(owner || '') && /^[A-Za-z0-9_.-]+$/.test(repo || '');
  if (!named || !(await isPublicRepo(sql, owner, repo))) return { isPublic: false, row: null };
  const candidates = await sql`
    SELECT repo_url, score, results, completed_at, created_at
    FROM scans
    WHERE repo_url ILIKE ${'%' + owner + '/' + repo + '%'}
      AND status = 'completed'
      AND tier <> ${FREE_TIER}
    ORDER BY completed_at DESC NULLS LAST, created_at DESC
    LIMIT 50
  `;
  return { isPublic: true, row: candidates.find((r) => repoUrlIsRepo(r.repo_url, owner, repo)) || null };
}

/** `{ verdict, row }`: the public verdict plus its scan row (null unless a verdict is drawn), one query. Read error: not_public. */
async function loadBadgeVerdictAndRow(sql, owner, repo, now = Date.now()) {
  try {
    const { isPublic, row } = await loadPublicScanRow(sql, owner, repo);
    // Public with no qualifying scan answers byte-identically to private/unknown: a reader cannot tell them apart.
    return isPublic && row ? { verdict: verdictOfRow(row, now), row } : { verdict: notPublicVerdict(), row: null };
  } catch { // error-ok: an unreadable store gives no verdict (fail closed)
    return { verdict: notPublicVerdict(), row: null };
  }
}

/** The public verdict for owner/repo. A read error is not_public, never a verdict. */
async function loadBadgeVerdict(sql, owner, repo, now = Date.now()) {
  return (await loadBadgeVerdictAndRow(sql, owner, repo, now)).verdict;
}

/** The grey label segment every badge starts with. */
const LABEL_BG = 'darkslategray';

module.exports = { LABEL_BG, BADGE_STALE_DAYS, BADGE_STALE_MS, STATES, verdictOfRow, notPublicVerdict, loadPublicScanRow, loadBadgeVerdict, loadBadgeVerdictAndRow };
