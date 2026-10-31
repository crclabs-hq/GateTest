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
  // GIT_* too, by prefix: a hook (the husky pre-push the integrations install)
  // exports GIT_DIR / GIT_INDEX_FILE / GIT_WORK_TREE, and a suite or sandbox
  // git call that inherited them would act on the user's REAL repository.
  for (const k of Object.keys(env)) if (/^(GATETEST_|GIT_)/.test(k)) delete env[k];
  delete env.NODE_TEST_CONTEXT;
  return env;
}

/**
 * The environment for git calls that build the sandbox's own repository:
 * scrubbed, then pinned to `<dir>/.git` and `<dir>` so no discovery can walk up
 * to a parent repo, with a ceiling at the sandbox's parent, fixed identities,
 * and no user/system config (templates and hooks) read.
 * @param {string} dir the sandbox directory
 */
function sandboxGitEnv(dir) {
  return {
    ...scrubbedSuiteEnv(),
    GIT_DIR: require('path').join(dir, '.git'),
    GIT_WORK_TREE: dir,
    GIT_CEILING_DIRECTORIES: require('path').dirname(dir),
    GIT_AUTHOR_NAME: 'gatetest', GIT_AUTHOR_EMAIL: 'gatetest@invalid',
    GIT_COMMITTER_NAME: 'gatetest', GIT_COMMITTER_EMAIL: 'gatetest@invalid',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: require('os').devNull,
  };
}

module.exports = { scrubbedSuiteEnv, sandboxGitEnv };
