'use strict';
/**
 * The environment a suite runs in INSIDE THE MUTATION SANDBOX (the baseline and
 * every mutant run): every GATETEST_* and GIT_* variable goes. A customer's own
 * suite in the checkout uses customerSuiteEnv below. One home for both.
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

// The variables that LOCATE a repository. A hook (the husky pre-push the
// integrations install) exports them, and a child that inherited them acts on
// the repository the hook is running in, not the one it was pointed at.
const GIT_REPO_LOCATORS = Object.freeze([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX',
]);

/**
 * The environment for a CUSTOMER's own suite run in the checkout (unitTests):
 * the scanner's GATETEST_* and NODE_TEST_CONTEXT go, and so do the git
 * repo-locating variables. Identity and transport variables (GIT_AUTHOR_*,
 * GIT_COMMITTER_*, GIT_SSH_COMMAND, GIT_ASKPASS...) pass through: a test that
 * commits in a temp repo may rely on the CI-provided identity.
 * @param {NodeJS.ProcessEnv} [base]
 */
function customerSuiteEnv(base = process.env) {
  const env = { ...base };
  for (const k of Object.keys(env)) if (/^GATETEST_/.test(k)) delete env[k];
  for (const k of GIT_REPO_LOCATORS) delete env[k];
  delete env.NODE_TEST_CONTEXT;
  return env;
}

/**
 * The environment for git calls that build the sandbox's own repository:
 * scrubbed, then pinned to `<dir>/.git` and `<dir>` so no discovery can walk up
 * to a parent repo, with a ceiling at the sandbox's parent, fixed identities,
 * and no user/system config (templates and hooks) read.
 * HOME and XDG_CONFIG_HOME point at `home`, an empty directory the caller owns,
 * so a git older than 2.32 (which ignores GIT_CONFIG_GLOBAL) still finds no
 * global config.
 * @param {string} dir the sandbox directory
 * @param {string} home an empty temp directory
 */
function sandboxGitEnv(dir, home) {
  return {
    ...scrubbedSuiteEnv(),
    GIT_DIR: require('path').join(dir, '.git'),
    GIT_WORK_TREE: dir,
    GIT_CEILING_DIRECTORIES: require('path').dirname(dir),
    GIT_AUTHOR_NAME: 'gatetest', GIT_AUTHOR_EMAIL: 'gatetest@invalid',
    GIT_COMMITTER_NAME: 'gatetest', GIT_COMMITTER_EMAIL: 'gatetest@invalid',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: require('os').devNull,
    HOME: home, XDG_CONFIG_HOME: home, USERPROFILE: home,
  };
}

module.exports = { scrubbedSuiteEnv, customerSuiteEnv, sandboxGitEnv, GIT_REPO_LOCATORS };
