'use strict';

/**
 * GateTest Ops app — the Overview. Production comes from this app's own build
 * stamp and the box's deploy status file (the modules behind
 * /api/platform-status, passed in — not re-derived); main, the commits
 * production is behind by, and main's CI come from the code host; the
 * siblings from their own /api/platform-status. A source that fails leaves its
 * field null and adds a line to `notChecked`; nothing is filled in.
 */

const { guarded } = require('./util');
const { computeAlerts, publicAlert } = require('./alerts');

const matches = (a, b) => a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));

/** Commits on main that production does not have, and when the oldest of them landed. */
function behindOf(commits, productionCommit) {
  const prod = String(productionCommit || '').toLowerCase();
  if (!prod || prod === 'unknown') return { behindBy: null, oldestAt: null, reason: 'production commit is unknown' };
  const idx = commits.findIndex((c) => matches(String(c.sha).toLowerCase(), prod));
  if (idx < 0) return { behindBy: null, oldestAt: null, reason: `production commit ${prod.slice(0, 8)} is not in the newest ${commits.length} on main` };
  return { behindBy: idx, oldestAt: idx > 0 ? commits[idx - 1].date : null, reason: null };
}

/** The newest main-branch merge-gate run: { status, runNumber, sha, at }. */
function mainCiOf(runs) {
  const gate = runs.find((r) => /merge gate/i.test(String(r.name || '')) && r.event === 'push');
  if (!gate) return null;
  return {
    status: gate.conclusion || gate.status,
    runNumber: gate.run_number != null ? Number(gate.run_number) : (gate.runNumber != null ? Number(gate.runNumber) : null),
    sha: gate.head_sha || gate.commitSha || null,
    at: gate.updated_at || gate.finished_at || gate.created_at || null,
  };
}

async function siblingHealth(fetchSibling, id, notChecked) {
  const h = await guarded(notChecked, `sibling ${id}`, async () => {
    const data = await fetchSibling(id);
    if (typeof data.healthy === 'boolean') return data.healthy;
    if (typeof data.overall === 'string') return data.overall === 'ok';
    throw new Error('answered without a health verdict');
  });
  return { healthy: h };
}

/**
 * @param {object} deps
 * @param {{commit:string,builtAt:string|null,version:string}} deps.stamp          engine-build buildStamp()
 * @param {object} deps.lastPullDeploy                                              pull-deploy-status readLastPullDeploy()
 * @param {() => Promise<boolean>} deps.dbPing                                      true when the database answers
 * @param {object} deps.source                                                      gluecron-source
 * @param {(id:string)=>Promise<object>} deps.fetchSibling                          GET a sibling's platform-status
 * @param {() => Promise<object>} [deps.spend]                                      buildSpend, for the spend_cap alert
 */
async function buildOverview({ stamp, lastPullDeploy, dbPing, source, fetchSibling, spend, now = new Date() }) {
  const notChecked = [];
  const healthy = await guarded(notChecked, 'production health', dbPing);
  const commits = await guarded(notChecked, 'gluecron main', () => source.mainCommits(100));
  const behind = commits ? behindOf(commits, stamp.commit) : { behindBy: null, oldestAt: null };
  if (commits && behind.reason) notChecked.push(`behindBy: ${behind.reason}`);
  const deploy = lastPullDeploy || { result: 'unknown' };
  if (deploy.result === 'unknown') notChecked.push(`lastDeploy: ${deploy.reason || 'not recorded'}`);
  const runs = await guarded(notChecked, 'main CI', () => source.workflowRuns('main', 40));
  const mainCi = runs ? mainCiOf(runs) : null;
  if (runs && !mainCi) notChecked.push('main CI: no merge-gate run on main in the newest 40 runs');
  const [tallrig, gluecron] = await Promise.all([siblingHealth(fetchSibling, 'tallrig', notChecked), siblingHealth(fetchSibling, 'gluecron', notChecked)]);
  const spendBody = spend ? await guarded(notChecked, 'spend', spend) : null;

  const body = {
    production: {
      commit: stamp.commit === 'unknown' ? null : stamp.commit,
      builtAt: stamp.builtAt || null,
      healthy,
      gluecronMain: commits ? commits[0].sha : null,
      behindBy: behind.behindBy,
      lastDeploy: { at: deploy.at || null, result: deploy.result || 'unknown' },
    },
    siblings: { tallrig, gluecron },
    mainCi: mainCi ? { status: mainCi.status, runNumber: mainCi.runNumber } : null,
  };
  body.alerts = computeAlerts({
    productionCommit: body.production.commit, behindBy: behind.behindBy, behindSince: behind.oldestAt,
    lastDeploy: deploy, mainCi, spend: spendBody, now,
  }).map(publicAlert);
  if (notChecked.length) body.notChecked = notChecked;
  return body;
}

module.exports = { buildOverview, behindOf, mainCiOf };
