'use strict';

/**
 * The scan child of the standalone App server (src/app-server.js) for an
 * UNTRUSTED tree: `node app-scan-child.js <project>`. It is the CLI's `standard`
 * suite run the way the hosted worker runs it (src/core/hosted-mode.js): hosted
 * mode on, trust untrusted, and every module that executes the project's own
 * tests, config or tooling (HOSTED_UNSAFE_MODULES) left out and reported as not
 * checked with the reason, never silently dropped. The JSON report goes where
 * GATETEST_REPORT_DIR says. The exit code is not the verdict: the server reads
 * the report (core/commit-status.js).
 */

const { GateTest } = require('./index');
const { HOSTED_UNSAFE_MODULES, hostedNotCheckedReason } = require('./core/hosted-mode');

const SUITE = 'standard';

async function main(projectRoot) {
  const gt = new GateTest(projectRoot, { hosted: true, trust: 'untrusted' }).init();
  const all = gt.config.getSuite(SUITE);
  const refused = all.filter((m) => HOSTED_UNSAFE_MODULES.includes(m));
  const deferred = [
    ...gt.config.getSuiteDeferrals(SUITE),
    ...refused.map((m) => ({
      module: m,
      reason: hostedNotCheckedReason(`${m} (runs the repository's own code)`, 'App server scans never execute the scanned tree'),
      runsIn: 'your own CI, the CLI or the GitHub Action',
    })),
  ];
  await gt.runModules(all.filter((m) => !refused.includes(m)), { suite: SUITE, deferred });
}

main(process.argv[2]).then(() => process.exit(0), (err) => { // error-ok — a thrown scan is reported on stderr; no report means the server posts "not a pass"
  process.stderr.write(`[GateTest] scan child failed: ${err && err.message}\n`);
  process.exit(2);
});
