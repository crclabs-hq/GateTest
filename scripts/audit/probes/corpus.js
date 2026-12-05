'use strict';

/**
 * corpus: the nightly "Precision corpus — Nightly" workflow on Merjax main
 * (.gluecron/workflows/precision.yml, 05:00Z; retired-ok: compatibility path). The newest completed run must be
 * a success and no older than 36 h. A red run is a P1 (a rule regressed past its
 * ceiling); no run in 36 h is a P1 (the check stopped running, so precision is
 * unmeasured); the forge unreadable is not_checked.
 */

const { ok, breach, notChecked } = require('../lib');
const { forgeToken, FORGE } = require('../../../src/core/deploy-lag');

const ID = 'corpus';
const WORKFLOW = 'Precision corpus — Nightly';
const WORKFLOW_FILE = 'precision.yml';
const STALE_HOURS = 36;

async function run(ctx) {
  const token = ctx.forgeToken === undefined ? forgeToken(ctx.env) : ctx.forgeToken;
  if (!token) return notChecked(ID, 'no forge token (MERJAX_PAT or the pull-deploy token file)');
  const r = await ctx.getForge(`${ctx.forgeApi || FORGE}/actions/workflows/${encodeURIComponent(WORKFLOW_FILE)}/runs?per_page=20`, token);
  if (!r.ok) return notChecked(ID, `forge runs unreadable: ${r.error || `HTTP ${r.status}`}`.slice(0, 200));
  const runs = r.body && Array.isArray(r.body.workflow_runs) ? r.body.workflow_runs : null;
  if (!runs) return notChecked(ID, 'forge answered no workflow_runs array');
  const done = runs
    .filter((w) => w && w.name === WORKFLOW && w.status !== 'queued' && w.status !== 'in_progress' && w.status !== 'running')
    .map((w) => ({ w, at: Date.parse(w.updated_at || w.created_at) }))
    .filter((x) => Number.isFinite(x.at))
    .sort((a, b) => b.at - a.at);
  const threshold = { staleHours: STALE_HOURS, workflow: WORKFLOW };
  const latest = done[0];
  const ageH = latest ? (ctx.now.getTime() - latest.at) / 3600000 : null;
  if (!latest || ageH > STALE_HOURS) {
    return breach(ID, [{
      key: 'no-recent-run', severity: 'P1',
      summary: latest ? `no completed corpus run in ${STALE_HOURS} h (latest ${Math.round(ageH)} h ago)` : `no completed "${WORKFLOW}" run found in workflow ${WORKFLOW_FILE}`,
      evidence: { latestAt: latest ? new Date(latest.at).toISOString() : null },
    }], { threshold });
  }
  const passed = latest.w.conclusion === 'success' || latest.w.status === 'success';
  const value = { latestAt: new Date(latest.at).toISOString(), conclusion: latest.w.conclusion || latest.w.status };
  if (passed) return ok(ID, { value, threshold });
  return breach(ID, [{
    key: 'red-run', severity: 'P1',
    summary: `the latest nightly corpus run is ${value.conclusion}`,
    evidence: { runId: latest.w.id === undefined ? null : latest.w.id, headSha: latest.w.head_sha || null, ...value },
  }], { value, threshold });
}

module.exports = { id: ID, area: 'precision', run, WORKFLOW, WORKFLOW_FILE, STALE_HOURS };
