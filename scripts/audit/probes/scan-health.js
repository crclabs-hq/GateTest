'use strict';

/**
 * scan-health: the share of finished scans, per repository, that ended `dead` or
 * `not_checked` in the last 24 hours (scan_queue, SELECT only). A scan that never
 * produced a verdict is the product failing, whatever the cause.
 *
 * Per repository: at least 5 finished scans and a dead+not_checked share of 0.25
 * or more is a P1. Globally: at least 20 finished and a share of 0.15 is a P1, 0.4
 * a P0 (the 2026-11 out-of-memory incident read 0.19 on the box: caught).  Repository names are the only evidence; never code, never a token.
 */

const { ok, breach, notChecked } = require('../lib');

const ID = 'scan-health';
const REPO_MIN = 5;
const REPO_RATE = 0.25;
const GLOBAL_MIN = 20;
const GLOBAL_P1_RATE = 0.15;
const GLOBAL_P0_RATE = 0.4;

const SQL = `
  SELECT host, repository,
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE status = 'dead')::int AS dead,
         COUNT(*) FILTER (WHERE status = 'not_checked')::int AS not_checked
  FROM scan_queue
  WHERE created_at > NOW() - make_interval(hours => $1::int)
    AND status IN ('done', 'dead', 'not_checked')
  GROUP BY host, repository`;

const rate = (bad, total) => (total > 0 ? bad / total : 0);
const pct = (x) => `${Math.round(x * 100)}%`;

async function run(ctx) {
  let rows;
  try {
    rows = await ctx.sql(SQL, [24]);
  } catch (err) {
    return notChecked(ID, `scan_queue unreadable: ${err.message}`.slice(0, 200));
  }
  const num = (v) => Number(v) || 0;
  const total = rows.reduce((s, r) => s + num(r.total), 0);
  const bad = rows.reduce((s, r) => s + num(r.dead) + num(r.not_checked), 0);
  const breaches = [];
  for (const r of rows) {
    const t = num(r.total);
    const b = num(r.dead) + num(r.not_checked);
    if (t >= REPO_MIN && rate(b, t) >= REPO_RATE) {
      breaches.push({
        key: `repo:${r.host}/${r.repository}`, severity: 'P1',
        summary: `${r.repository} (${r.host}): ${pct(rate(b, t))} of ${t} scans in 24h ended dead or not checked`,
        evidence: { host: r.host, repository: r.repository, total: t, dead: num(r.dead), notChecked: num(r.not_checked) },
      });
    }
  }
  const g = rate(bad, total);
  if (total >= GLOBAL_MIN && g >= GLOBAL_P1_RATE) {
    breaches.push({
      key: 'global', severity: g >= GLOBAL_P0_RATE ? 'P0' : 'P1',
      summary: `${pct(g)} of ${total} scans in 24h ended dead or not checked`,
      evidence: { total, deadOrNotChecked: bad },
    });
  }
  const threshold = { repoMin: REPO_MIN, repoRate: REPO_RATE, globalRateP1: GLOBAL_P1_RATE, globalRateP0: GLOBAL_P0_RATE };
  const value = { total, deadOrNotChecked: bad };
  return breaches.length ? breach(ID, breaches, { value, threshold }) : ok(ID, { value, threshold });
}

module.exports = { id: ID, area: 'scans', run, REPO_MIN, REPO_RATE, GLOBAL_MIN, GLOBAL_P1_RATE, GLOBAL_P0_RATE };
