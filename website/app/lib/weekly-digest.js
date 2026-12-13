'use strict';
/**
 * Weekly digest orchestrator.
 *
 * Queries active Continuous subscribers, computes each repo's 7-day quality
 * trend from scan history, and dispatches the digest via Slack and/or email.
 *
 * Callers:
 *   - /api/digest route          — admin on-demand trigger
 *   - gatetest-digest.timer (scripts/deploy/systemd) — Monday 08:00 UTC
 *
 * Data flow:
 *   continuous_subscriptions (active, with email/slack)
 *     → getRepoHistory() for each repo
 *     → buildTrendFromHistory()
 *     → notifyDigest()    (Slack)
 *     → sendDigestEmail() (email)
 */

const { getRepoHistory, completenessOfStoredModules, storedModulesOf } = require('./scan-history-store');
const subscriptionStore = require('./continuous-subscription-store');
const { notifyDigest }    = require('./slack-notifier');
const { assertSchema }    = require('./migrate/require-schema');

/** digest_sends is owned by website/migrations/schema/0007 (ADR-003). */
const DIGEST_SCHEMA_VERSION = 7;
const { sendDigestEmail } = require('./digest-mailer');
const { recordReportEmailDelivered } = require('./scan-evidence-hooks');

const { SITE_URL: BASE_URL } = require('./site-url');
// ONE definition of "this stored scan was cut or partial" (GT-F.90/GT-F.15).
const { storedGradeWithheldOf } = require('./gate-verdict');
const { completenessOf } = require('./health-score');

// ── Trend computation ─────────────────────────────────────────────────────────

/**
 * Derive a quality trend from raw scan_history rows.
 *
 * @param {Array}  rows        — from getRepoHistory(), newest first
 * @param {number} windowDays  — look-back window (default 7)
 * @returns {{ trend, netDelta, scansInWindow, topModule, lastGrade, lastScore }}
 */
/**
 * Was this scan_history row cut or partial? Judged by the one stored-row rule
 * (`storedGradeWithheldOf`) over what the row keeps: its module summary. A row
 * with no module summary cannot be told from a full scan and counts as full.
 * The row stores no score, so a placeholder number stands in for "present".
 */
function cutStatusOfHistoryRow(row) {
  const mods = storedModulesOf(row && row.module_summary);
  if (mods.length === 0) return null;
  return storedGradeWithheldOf({ score: 100, results: mods });
}

/**
 * How much of a stored scan row actually ran, through the one completeness
 * definition. The row keeps each module's status (not the engine's own
 * not-checked flag), so a module that is not `passed` or `failed`, or that
 * carries a crashed/skipped stamp, did not run. A row with no module summary
 * says nothing about coverage: `unknown`, which the digest never shows green.
 */
function completenessOfHistoryRow(row) {
  return completenessOfStoredModules(row && row.module_summary);
}

function buildTrendFromHistory(rows, windowDays = 7) {
  const empty = { trend: 'insufficient-data', netDelta: 0, scansInWindow: 0, cutScansInWindow: 0, topModule: null, lastGrade: null, lastScore: null, gradeNote: null, completeness: completenessOf(null) };
  if (!rows || rows.length === 0) return empty;

  const cutoff = new Date(Date.now() - windowDays * 86_400_000);
  const recent = rows.filter(r => new Date(r.scanned_at) >= cutoff);
  if (recent.length === 0) return empty;

  // A cut scan finds fewer issues because it looked at less: it is neither a
  // trend point nor a grade (Doctrine 1). Only complete scans are compared.
  const complete = recent.filter(r => !cutStatusOfHistoryRow(r));
  const cutCount = recent.length - complete.length;
  const gradeNote = cutCount > 0
    ? `Not checked: ${cutCount} of ${recent.length} scan${recent.length === 1 ? '' : 's'} this week ${cutCount === 1 ? 'was' : 'were'} cut or partial, so no health grade is given — this is not a pass.`
    : null;
  if (complete.length === 0) {
    return { ...empty, scansInWindow: recent.length, cutScansInWindow: cutCount, gradeNote };
  }

  // Oldest → newest in the window so we can compute a delta
  const newest = complete[0];
  const oldest = complete[complete.length - 1];
  const netDelta = newest.total_issues - oldest.total_issues;
  const trend = netDelta < -3 ? 'improving' : netDelta > 3 ? 'declining' : 'stable';

  // Top module: whichever fired the most issues in the latest scan
  let topModule = null;
  let topCount  = 0;
  for (const m of storedModulesOf(newest.module_summary)) {
    if ((m.issues || 0) > topCount) { topCount = m.issues; topModule = m.name; }
  }

  // Approximate grade from latest issue count — withheld for a week with any cut scan
  if (cutCount > 0) {
    return { trend, netDelta, scansInWindow: recent.length, cutScansInWindow: cutCount, topModule, lastGrade: null, lastScore: null, gradeNote };
  }
  const penalty     = Math.min(50, newest.total_issues * 2);
  const lastScore   = Math.max(0, 100 - penalty);
  const lastGrade   = lastScore >= 90 ? 'A' : lastScore >= 75 ? 'B' : lastScore >= 60 ? 'C' : lastScore >= 40 ? 'D' : 'F';

  return { trend, netDelta, scansInWindow: recent.length, cutScansInWindow: 0, topModule, lastGrade, lastScore, gradeNote: null, completeness: completenessOfHistoryRow(newest) };
}

// ── Single-repo dispatch ──────────────────────────────────────────────────────

/**
 * Compile and send the digest for one repo.
 *
 * @param {object}  opts
 * @param {string}  opts.repoUrl
 * @param {string} [opts.customerEmail]
 * @param {string} [opts.slackWebhookUrl]
 * @param {Function} opts.sql
 * @returns {Promise<{ slack: object, email: object, trend: object }>}
 */
async function sendRepoDigest(opts) {
  const { repoUrl, customerEmail, slackWebhookUrl, sql } = opts;
  if (!repoUrl) throw new Error('sendRepoDigest: repoUrl is required');
  if (typeof sql !== 'function') throw new Error('sendRepoDigest: sql is required');

  const repoLabel = repoUrl
    .replace(/^https?:\/\//, '')
    .replace(/^github\.com\//, '')
    .replace(/\.git$/, '');

  // Fetch scan history (30-row window covers 7-day trend even at high velocity)
  let rows = [];
  try {
    rows = await getRepoHistory(sql, repoUrl, 30);
  } catch {
    // error-ok — DB unavailable — proceed with empty trend rather than crashing
  }

  const trend = buildTrendFromHistory(rows);
  const digest = {
    repoLabel,
    trend:          trend.trend,
    netDelta:       trend.netDelta,
    scansInWindow:  trend.scansInWindow,
    topModule:      trend.topModule,
    grade:          trend.lastGrade,
    score:          trend.lastScore,
    gradeNote:      trend.gradeNote,
    completeness:   trend.completeness,
    patterns:       [],
    dashboardUrl:   `${BASE_URL}/dashboard`,
    unsubscribeUrl: `${BASE_URL}/account/notifications`,
  };

  const results = {
    slack: { ok: false, error: 'not configured' },
    email: { ok: false, error: 'not configured' },
    trend,
  };

  // Slack — per-repo webhook takes priority; fall back to global env var
  const slackUrl = slackWebhookUrl || process.env.SLACK_WEBHOOK_URL;
  if (slackUrl) {
    try {
      results.slack = await notifyDigest(digest, { webhookUrl: slackUrl });
    } catch (e) {
      results.slack = { ok: false, error: e.message };
    }
  }

  // Email — only when customer email is known and Resend key is set
  if (customerEmail) {
    try {
      results.email = await sendDigestEmail({
        to:             customerEmail,
        digest,
        dashboardUrl:   digest.dashboardUrl,
        unsubscribeUrl: digest.unsubscribeUrl,
      });
    } catch (e) {
      results.email = { ok: false, error: e.message };
    }
    const explicitScanId = typeof opts.scanId === 'string' ? opts.scanId.trim() : '';
    if (results.email && results.email.ok === true && explicitScanId) {
      try {
        await recordReportEmailDelivered(sql, { scanId: explicitScanId, providerMessageId: results.email.id, email: customerEmail, target: repoUrl });
      } catch (e) { // error-ok — email already delivered; evidence failure never alters delivery status
        console.warn('[weekly-digest] evidence write failed:', e && e.message ? e.message : String(e));
      }
    }
  }

  return results;
}

// ── Once per week ─────────────────────────────────────────────────────────────

/** ISO 8601 week key in UTC, e.g. '2026-W47'. */
function isoWeekKey(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  const wk = Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(wk).padStart(2, '0')}`;
}

/** Claim (repo, week): true when this call won it, false when the digest was already claimed. */
async function claimWeek(sql, repoUrl, week) {
  await assertSchema(DIGEST_SCHEMA_VERSION);
  const rows = await sql`INSERT INTO digest_sends (repo_url, week) VALUES (${repoUrl}, ${week})
    ON CONFLICT (repo_url, week) DO NOTHING RETURNING repo_url`;
  return Array.isArray(rows) && rows.length > 0;
}

/** A failed delivery gives the claim back so the next fire retries it. */
async function releaseWeek(sql, repoUrl, week) {
  try {
    await sql`DELETE FROM digest_sends WHERE repo_url = ${repoUrl} AND week = ${week}`;
  } catch {
    // error-ok — a claim that could not be released only delays the retry to next week; the failure is already counted
  }
}

// ── Full-fleet dispatch ───────────────────────────────────────────────────────

/**
 * Run weekly digests for every active Continuous subscriber.
 *
 * Works with both the old schema (repo_url only) and the new schema
 * (+ customer_email + slack_webhook_url) so it degrades gracefully
 * before the migration is applied.
 *
 * @param {Function} sql — injected DB tagged-template
 * @param {Date} [now]
 * @returns {Promise<{ sent: number, failed: number, skipped: number, alreadySent: number, week: string, results: Array }>}
 */
async function runWeeklyDigests(sql, now = new Date()) {
  if (typeof sql !== 'function') throw new Error('runWeeklyDigests: sql is required');

  let subs = [];

  // A database that has never seen a subscription has no table to read: create it first.
  await subscriptionStore.ensureSchema(sql);

  // Try the full schema first; fall back to minimal if columns don't exist yet
  try {
    subs = await sql`
      SELECT repo_url, customer_email, slack_webhook_url
      FROM   continuous_subscriptions
      WHERE  status = 'active'
    `;
  } catch {
    try {
      subs = await sql`
        SELECT repo_url, NULL::text AS customer_email, NULL::text AS slack_webhook_url
        FROM   continuous_subscriptions
        WHERE  status = 'active'
      `;
    } catch (e) {
      throw new Error(`runWeeklyDigests: cannot query subscriptions — ${e.message}`);
    }
  }

  let sent    = 0;
  let failed  = 0;
  let skipped = 0;
  const results = [];

  const week = isoWeekKey(now);
  let alreadySent = 0;

  for (const sub of subs) {
    const hasChannel = sub.customer_email || sub.slack_webhook_url || process.env.SLACK_WEBHOOK_URL;
    if (!hasChannel) { skipped++; continue; }

    // One digest per repository per ISO week: the claim is the unique key, written before the send.
    if (!(await claimWeek(sql, sub.repo_url, week))) { alreadySent++; continue; }

    try {
      const r = await sendRepoDigest({
        repoUrl:        sub.repo_url,
        customerEmail:  sub.customer_email || null,
        slackWebhookUrl: sub.slack_webhook_url || null,
        sql,
      });

      const delivered = r.email.ok || r.slack.ok;
      if (delivered) sent++; else { failed++; await releaseWeek(sql, sub.repo_url, week); }

      results.push({
        repoUrl:  sub.repo_url,
        email:    r.email,
        slack:    r.slack,
        trend:    r.trend,
        delivered,
      });
    } catch (e) {
      failed++;
      await releaseWeek(sql, sub.repo_url, week);
      results.push({ repoUrl: sub.repo_url, error: e.message, delivered: false });
    }
  }

  return { sent, failed, skipped, alreadySent, week, results };
}

module.exports = {
  isoWeekKey,
  buildTrendFromHistory,
  sendRepoDigest,
  runWeeklyDigests,
};
