'use strict';
/**
 * Digest delivery driver (GT-C.27). One run = one window: gather each destination's events
 * (tenant-scoped to its repo), coalesce, claim the (destination, window) row in Postgres, post.
 * A failed post releases the claim so the next tick retries; a sent one stays claimed. Posts use
 * `postJson` (guardedFetch: RFC 1918, loopback, link-local, 10.77.0.0/24
 * refused). Webhook URLs and secrets are never logged or returned.
 *
 * Sources: active `continuous_subscriptions` webhooks (Slack or Teams by host) and that repo's
 * `scans` rows (failed, not_checked). Finding, secret and verdict-flip events have no feed yet;
 * the result's `sources` says so instead of implying coverage.
 */

const { coalesce } = require('./digest-coalesce');
const { formatDigest } = require('./digest-formatters');
const { guardedFetch, GuardedFetchError } = require('./guarded-fetch');

/** POST one JSON payload (the only egress): guardedFetch, no redirects; errors never carry the URL or token. */
async function postJson(url, payload, headers = {}, opts = {}) {
  if (!/^https:\/\//i.test(String(url || '').trim())) return { ok: false, error: 'destination must be https' };
  try {
    const { response } = await guardedFetch(String(url).trim(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    }, { follow: false, ...(opts.guard || {}) });
    return response.status >= 200 && response.status < 300 ? { ok: true } : { ok: false, error: `destination answered ${response.status}` };
  } catch (e) {
    if (e instanceof GuardedFetchError) return { ok: false, error: "destination refused" };
    return { ok: false, error: e && e.name === 'TimeoutError' ? 'timeout' : 'request failed' };
  }
}

/**
 * Digest delivery ledger (GT-C.27): one `digest_deliveries` row per (destination, window)
 * (website/migrations/schema, ADR-003). Claiming is the INSERT, so two workers or a retried
 * tick never send twice. Returns { claimed }; false means the window is already claimed.
 */
async function claimDigestWindow(sql, opts) {
  const { destinationId, windowStart, eventCount } = opts || {};
  if (!sql || typeof sql !== 'function') throw new Error('sql is required');
  if (!destinationId || typeof destinationId !== 'string') throw new Error('destinationId is required');
  const when = new Date(windowStart);
  if (Number.isNaN(when.getTime())) throw new Error('invalid windowStart');
  const rows = await sql`INSERT INTO digest_deliveries (destination_id, window_start, event_count)
    VALUES (${destinationId}, ${when.toISOString()}, ${Number(eventCount) || 0})
    ON CONFLICT (destination_id, window_start) DO NOTHING
    RETURNING destination_id`;
  return { claimed: Boolean(rows && rows[0]) };
}

/** Release a claim after a failed post so the next tick retries the window. */
async function releaseDigestWindow(sql, opts) {
  const { destinationId, windowStart } = opts || {};
  await sql`DELETE FROM digest_deliveries
    WHERE destination_id = ${destinationId} AND window_start = ${new Date(windowStart).toISOString()}`;
}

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
    if (r.ok) { result.sent += 1; continue; }
    await releaseDigestWindow(sql, { destinationId: dest.id, windowStart: window.start }); // failed post: retry next tick
    result.failed += 1;
  }
  return result;
}

module.exports = { runDigestTick, postJson, claimDigestWindow, releaseDigestWindow, windowFor, kindOf, loadDestinations, loadEvents };
