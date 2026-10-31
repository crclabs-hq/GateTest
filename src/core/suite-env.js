'use strict';
/**
 * The environment a CUSTOMER's test suite runs in when the scanner runs it
 * (unitTests, the mutation baseline and every mutant run). One definition.
 *
 * The scanner's own GATETEST_* variables must not leak into the suite
 * (measured: GATETEST_NO_TELEMETRY flipped one of this repo's own tests red;
 * GT-F.2, 2026-10-31: `--report-dir` sets GATETEST_REPORT_DIR for the scan,
 * the mutation baseline inherited it, and tests/flaky-ledger.test.js failed in
 * the sandbox while passing in the checkout). NODE_TEST_CONTEXT goes too: a
 * suite on `node --test` that inherits it reports itself as a subtest of the
 * outer runner and exits 0 whatever its own result.
 *
 * @param {NodeJS.ProcessEnv} [base]
 * @returns {NodeJS.ProcessEnv}
 */
function scrubbedSuiteEnv(base = process.env) {
  const env = { ...base };
  for (const k of Object.keys(env)) if (/^GATETEST_/.test(k)) delete env[k];
  delete env.NODE_TEST_CONTEXT;
  return env;
}

module.exports = { scrubbedSuiteEnv };
