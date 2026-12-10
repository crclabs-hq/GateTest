'use strict';
/**
 * Digest delivery driver (GT-C.27). One run = one window: gather the window's events per
 * destination (tenant-scoped to that destination's repo), coalesce, claim the (destination,
 * window) row in Postgres, format and post. Nothing is held in memory between runs; a retried
 * tick claims nothing and sends nothing. Posts go through digest-coalescer `postJson`, which
 * uses guardedFetch (RFC 1918, loopback, link-local, 10.77.0.0/24 refused). Webhook URLs and
 * secrets are never logged or returned.
 *
 * Sources (read, never invented): destinations are the active `continuous_subscriptions` rows
 * with a webhook (kind from the host: Slack or Teams); events are that repo's `scans` rows in
 * the window (status failed -> scan_failed, not_checked -> not_checked). Finding, secret and
 * verdict-flip events need a per-finding event feed that does not exist yet; this driver says
 * so in its result (`sources`) instead of implying coverage.
 */

const { coalesce, postJson } = require('./digest-coalescer');
const { formatDigest } = require('./digest-formatters');
const { claimDigestWindow } = require('./notify-store');

const WINDOW_MS = 24 * 60 * 60 * 1000;
const SOURCES = { scan_failed: true, not_checked: true, finding: false, secret_found: false, verdict_flip: false };

/** The window ending at the last whole UTC day boundary at or before `now`. */
function windowFor(now) {
  const end = new Date(Math.floor(new Date(now).getTime() / WINDOW_MS) * WINDOW_MS);
  return { start: new Date(end.getTime() - WINDOW_MS), end };
}

/** Destination kind from the webhook host; null when it is neither Slack nor Teams. */
function kindOf(url) {
  let host = '';
  try { host = new URL(String(url)).hostname.toLowerCase(); } catch { return null; }
  if (host === 'hooks.slack.com') return 'slack';
  if (host.endsWith('.webhook.office.com') || host === 'outlook.office.com') return 'teams';
  return null;
}

async function loadDestinations(sql) {
  const rows = await sql`SELECT stripe_subscription_id AS id, repo_url, slack_webhook_url AS url
    FROM continuous_subscriptions WHERE status = 'active' AND slack_webhook_url IS NOT NULL`;
  return (rows || []).map((r) => ({ id: String(r.id), repo: r.repo_url, url: r.url, kind: kindOf(r.url) })).filter((d) => d.kind);
}

async function loadEvents(sql, dest, window) {
  const rows = await sql`SELECT repo_url, status, created_at FROM scans
    WHERE repo_url = ${dest.repo} AND created_at >= ${window.start.toISOString()} AND created_at < ${window.end.toISOString()}
      AND status IN ('failed', 'not_checked')`;
  return (rows || []).map((r) => ({
    type: r.status === 'failed' ? 'scan_failed' : 'not_checked',
    repo: r.repo_url, branch: 'main', ts: new Date(r.created_at).toISOString(),
  }));
}

/**
 * @param {Function} sql
 * @param {{ now?: Date, post?: Function, destinations?: object[], events?: Function }} [deps]
 */
async function runDigestTick(sql, deps = {}) {
  if (typeof sql !== 'function') throw new Error('runDigestTick: sql is required');
  const post = deps.post || postJson;
  const window = windowFor(deps.now || new Date());
  const destinations = deps.destinations || await loadDestinations(sql);
  const result = { window: { start: window.start.toISOString(), end: window.end.toISOString() }, destinations: destinations.length, sent: 0, failed: 0, quiet: 0, alreadySent: 0, sources: SOURCES };
  for (const dest of destinations) {
    const events = await (deps.events || loadEvents)(sql, dest, window);
    const out = coalesce(events, { window, destinations: [dest] });
    if (out.length === 0) { result.quiet += 1; continue; }
    const req = formatDigest(dest, out[0].digest);
    if (!req) { result.failed += 1; continue; }
    const claim = await claimDigestWindow(sql, { destinationId: dest.id, windowStart: window.start, eventCount: out[0].digest.counts.highSignal });
    if (!claim.claimed) { result.alreadySent += 1; continue; }
    const r = await post(req.url, req.payload, req.headers);
    if (r.ok) result.sent += 1; else result.failed += 1;
  }
  return result;
}

module.exports = { runDigestTick, windowFor, kindOf, loadDestinations, loadEvents };
