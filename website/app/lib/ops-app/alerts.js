'use strict';

/**
 * GateTest Ops app — which conditions deserve a push, and the once-only
 * bookkeeping for sending them.
 *
 * computeAlerts is pure: facts in, alerts out. Each alert has a stable `key`
 * that identifies the condition (a commit, a PR, a deploy time, a day), so
 * the same condition is the same alert on every call.
 *
 * runAlertTick sends them. The dedupe lives in Postgres (ops_app_alert_state):
 * a send is CLAIMED atomically before it happens, so two overlapping ticks
 * cannot both push. Two kinds of condition:
 *   - standing (production_behind, main_red, spend_cap): still true, so it
 *     repeats, at most once per ALERT_DEDUPE_MS (6h);
 *   - events (deploy_failed, unapproved_merge, ticket_opened): one identified
 *     occurrence, pushed once and never again.
 * A push body is shown on the lock screen, so it never carries customer data
 * (a ticket's email or text stays in the app, fetched after unlock).
 * If the push is not sent (APNs not configured, or it failed) the claim is
 * released so the next tick tries again — an alert is never marked sent when
 * it was not.
 */

const { ALERT_DEDUPE_MS, BEHIND_GRACE_MS } = require('./config');
const { reasonOf } = require('./util');

const EVENT_KINDS = new Set(['deploy_failed', 'unapproved_merge', 'ticket_opened']);
const iso = (d) => d.toISOString();

/**
 * @param {object} f facts; every field may be null/absent when it could not be read
 * @returns {Array<{id,key,kind,title,body,at,url,once}>}
 */
function computeAlerts({ productionCommit, behindBy, behindSince, lastDeploy, mainCi, spend, unapproved, tickets, now = new Date() }) {
  const out = [];
  const add = (kind, key, title, body, at, url) => out.push({ id: `${kind}:${key}`, key: `${kind}:${key}`, kind, title, body, at: at || iso(now), url: url || null, once: EVENT_KINDS.has(kind) });

  if (behindBy > 0 && behindSince && now.getTime() - Date.parse(behindSince) > BEHIND_GRACE_MS) {
    add('production_behind', String(productionCommit || '').slice(0, 8), 'Production is behind main',
      `Production is ${behindBy} commit${behindBy === 1 ? '' : 's'} behind main, and the oldest has waited over 30 minutes.`, behindSince);
  }
  if (lastDeploy && lastDeploy.result === 'failed') {
    add('deploy_failed', String(lastDeploy.at || 'unknown'), 'Deploy failed', String(lastDeploy.reason || 'The box reported a failed deploy.').slice(0, 160), lastDeploy.at);
  }
  if (mainCi && (mainCi.status === 'failure' || mainCi.status === 'failed')) {
    add('main_red', String(mainCi.sha || mainCi.runNumber || 'main').slice(0, 8), 'Main is red', `The merge gate failed on main${mainCi.runNumber ? ` (run ${mainCi.runNumber})` : ''}.`, mainCi.at);
  }
  for (const pr of unapproved || []) {
    add('unapproved_merge', String(pr.number), `PR #${pr.number} merged without approval`, String(pr.title || '').slice(0, 140), pr.mergedAt, pr.url);
  }
  for (const t of tickets || []) {
    if (t.status === 'open') add('ticket_opened', String(t.id), 'New support ticket', 'Open the app to read it.', t.createdAt);
  }
  if (spend && spend.today && spend.today.capUsd != null && spend.today.usd != null && spend.today.usd >= spend.today.capUsd) {
    add('spend_cap', iso(now).slice(0, 10), 'Daily spend cap reached', `Server-key spend is $${spend.today.usd.toFixed(2)} of the $${spend.today.capUsd.toFixed(2)} daily ceiling.`, iso(now));
  }
  return out;
}

const publicAlert = (a) => ({ id: a.id, kind: a.kind, title: a.title, at: a.at, url: a.url });

/** Take the right to send this alert now. True when the caller won it. */
async function claimAlert(sql, alert, now) {
  const cutoff = iso(new Date(now.getTime() - ALERT_DEDUPE_MS));
  const rows = alert.once
    ? await sql`INSERT INTO ops_app_alert_state (alert_key, last_sent_at) VALUES (${alert.key}, ${iso(now)})
        ON CONFLICT (alert_key) DO NOTHING RETURNING alert_key`
    : await sql`INSERT INTO ops_app_alert_state (alert_key, last_sent_at) VALUES (${alert.key}, ${iso(now)})
        ON CONFLICT (alert_key) DO UPDATE SET last_sent_at = EXCLUDED.last_sent_at
        WHERE ops_app_alert_state.last_sent_at < ${cutoff} RETURNING alert_key`;
  return Array.isArray(rows) && rows.length === 1;
}

async function releaseAlert(sql, alert) {
  await sql`DELETE FROM ops_app_alert_state WHERE alert_key = ${alert.key}`;
}

/**
 * @param {{ sql: Function, alerts: object[], notify: Function, now?: Date }} deps
 * @returns {Promise<{considered:number,sent:number,skipped:number,failed:number,notConfigured:number,errors:string[]}>}
 */
async function runAlertTick({ sql, alerts, notify, now = new Date() }) {
  const tally = { considered: alerts.length, sent: 0, skipped: 0, failed: 0, notConfigured: 0, errors: [] };
  for (const alert of alerts) {
    let claimed = false;
    try {
      claimed = await claimAlert(sql, alert, now);
      if (!claimed) { tally.skipped += 1; continue; }
      const res = await notify({ category: alert.kind, title: alert.title, body: alert.body, url: alert.url });
      if (res.result === 'sent') { tally.sent += 1; continue; }
      await releaseAlert(sql, alert);
      if (res.result === 'not-configured') tally.notConfigured += 1; else { tally.failed += 1; tally.errors.push(`${alert.kind}: ${res.detail || 'push failed'}`); }
    } catch (err) {
      tally.failed += 1;
      tally.errors.push(`${alert.kind}: ${reasonOf(err)}`);
      if (claimed) { try { await releaseAlert(sql, alert); } catch { /* error-ok — the claim ages out of the 6h window by itself */ } }
    }
  }
  return tally;
}

module.exports = { computeAlerts, publicAlert, runAlertTick, claimAlert, EVENT_KINDS };
