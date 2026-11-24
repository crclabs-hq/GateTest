#!/usr/bin/env node
'use strict';

/**
 * deploy-lag CLI — is production on Merjax main?
 *
 *   node scripts/ops/deploy-lag.js [--json]
 *
 * Exit 0 ok, 1 behind (main green 30+ min and live differs), 3 not_checked.
 * Two GETs and one list: cheap enough for a session Stop hook. Uses MERJAX_PAT (alias GLUECRON_PAT; retired-ok: compatibility env name)
 * when present. Logic lives in src/core/deploy-lag.js (one definition).
 */

const { readDeployLag, describe } = require('../../src/core/deploy-lag');

async function main(argv, out) {
  const r = await readDeployLag();
  const d = describe(r);
  out.write(`${argv.includes('--json') ? JSON.stringify(r) : d.line}\n`);
  return d.code;
}

if (require.main === module) {
  main(process.argv.slice(2), process.stdout).then((c) => process.exit(c), (e) => {
    process.stderr.write(`not_checked: ${e.message}\n`);
    process.exit(3);
  });
}

module.exports = { main };
