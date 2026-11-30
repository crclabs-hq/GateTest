'use strict';

/**
 * patch-lag: Doctrine #15's patch clocks (Node 7 days, Postgres 72 h behind the
 * floor), read from the local /api/platform-status `patch` block, whose one
 * definition is src/core/patch-sla.js. State `breach` is a P1; `behind` is inside
 * the SLA and reads ok; the block missing or `not_checked` is not_checked.
 */

const { ok, breach, notChecked } = require('../lib');

const ID = 'patch-lag';

async function run(ctx) {
  const r = await ctx.getJson('/api/platform-status');
  if (!r.ok) return notChecked(ID, `platform-status unreadable: ${r.error || `HTTP ${r.status}`}`.slice(0, 200));
  const p = r.body && r.body.patch;
  if (!p || typeof p.state !== 'string') return notChecked(ID, 'platform-status carries no patch block');
  const value = { state: p.state, node: p.node && p.node.state, postgres: p.postgres && p.postgres.state };
  if (p.state === 'not_checked') return notChecked(ID, p.reason || 'patch floors not readable', { value });
  if (p.state !== 'breach') return ok(ID, { value });
  const items = ['node', 'postgres'].filter((k) => p[k] && p[k].state === 'breach').map((k) => ({
    key: k, severity: 'P1',
    summary: `${k} is past its patch SLA (running ${p[k].running || 'unknown'}, ${p[k].daysBehind === undefined ? 'days behind unknown' : `${p[k].daysBehind} days behind`})`,
    evidence: { running: p[k].running || null, daysBehind: p[k].daysBehind === undefined ? null : p[k].daysBehind, slaDays: p[k].slaDays === undefined ? null : p[k].slaDays },
  }));
  return breach(ID, items.length ? items : [{ key: 'patch', severity: 'P1', summary: 'patch block reports breach', evidence: {} }], { value });
}

module.exports = { id: ID, area: 'security', run };
