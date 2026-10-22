'use strict';

/**
 * GateTest Ops app — POST /api/admin/app/alerts/tick. Reads the facts every
 * alert depends on, turns them into alerts, and pushes each at most once per
 * condition (alerts.js owns the dedupe). A fact that cannot be read means the
 * alerts that depend on it were NOT checked — said in the answer, never
 * quietly treated as "all clear".
 */

const { computeAlerts, runAlertTick } = require('./alerts');
const { behindOf, mainCiOf } = require('./overview');
const { findUnapprovedMerges } = require('./merges');
const { buildSupport } = require('./support');
const { guarded } = require('./util');

const DAY_MS = 86400000;

async function gatherFacts({ source, stamp, lastPullDeploy, loadSupportStore, spend, webBase, now }) {
  const notChecked = [];
  const commits = await guarded(notChecked, 'production_behind', () => source.mainCommits(100));
  const behind = commits ? behindOf(commits, stamp.commit) : { behindBy: null, oldestAt: null };
  if (commits && behind.reason) notChecked.push(`production_behind: ${behind.reason}`);
  const runs = await guarded(notChecked, 'main_red', () => source.workflowRuns('main', 40));
  const unapproved = await guarded(notChecked, 'unapproved_merge', async () => {
    const found = await findUnapprovedMerges({ source, webBase, now, days: 1 });
    found.notChecked.forEach((n) => notChecked.push(`unapproved_merge: ${n}`));
    return found.unapprovedMerges;
  });
  const support = await buildSupport({ loadStore: loadSupportStore });
  if (support.notChecked) notChecked.push(`ticket_opened: ${support.notChecked.join('; ')}`);
  const recent = support.tickets.filter((t) => now.getTime() - Date.parse(t.createdAt) < DAY_MS);
  const spendBody = await guarded(notChecked, 'spend_cap', spend);
  if (!lastPullDeploy || lastPullDeploy.result === 'unknown') notChecked.push('deploy_failed: deploy status not readable');
  return {
    notChecked,
    facts: {
      productionCommit: stamp.commit, behindBy: behind.behindBy, behindSince: behind.oldestAt, lastDeploy: lastPullDeploy,
      mainCi: runs ? mainCiOf(runs) : null, unapproved, tickets: recent, spend: spendBody, webBase, now,
    },
  };
}

async function runTick(deps) {
  const now = deps.now || new Date();
  const { facts, notChecked } = await gatherFacts({ ...deps, now });
  const alerts = computeAlerts(facts);
  const tally = await runAlertTick({ sql: deps.sql, alerts, notify: deps.notify, now });
  const body = { ok: tally.failed === 0, ...tally };
  if (notChecked.length) body.notChecked = notChecked;
  return body;
}

module.exports = { runTick, gatherFacts };
