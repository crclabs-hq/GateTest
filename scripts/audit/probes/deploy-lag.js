'use strict';

/**
 * deploy-lag: production runs Merjax main. Wraps the one definition
 * (src/core/deploy-lag.js, the same reader `node scripts/ops/deploy-lag.js`
 * uses): behind means main has been green 30+ minutes and live differs.
 * P1 when behind; P0 at 120 minutes. The forge unreadable is not_checked.
 */

const { ok, breach, notChecked } = require('../lib');
const lag = require('../../../src/core/deploy-lag');

const ID = 'deploy-lag';
const P0_MINUTES = 120;

async function run(ctx) {
  const reader = ctx.readDeployLag || lag.readDeployLag;
  const r = await reader({ now: ctx.now });
  const threshold = { p1Minutes: lag.THRESHOLD_MINUTES, p0Minutes: P0_MINUTES };
  if (r.state === 'ok') return ok(ID, { value: { behindMinutes: r.behind_minutes }, threshold });
  if (r.state === 'behind') {
    const severity = r.behind_minutes >= P0_MINUTES ? 'P0' : 'P1';
    return breach(ID, [{
      key: 'live-behind-main', severity,
      summary: `production is behind main: main green ${r.behind_minutes} min, live ${String(r.live).slice(0, 8)}, main ${String(r.main).slice(0, 8)}`,
      evidence: { live: r.live, main: r.main, behindMinutes: r.behind_minutes },
    }], { value: { behindMinutes: r.behind_minutes }, threshold });
  }
  return notChecked(ID, r.reason || 'deploy lag unreadable', { code: r.code || null });
}

module.exports = { id: ID, area: 'deploy', run, P0_MINUTES };
