'use strict';
/**
 * The one place a test decides SKIP or FAIL when the AST fixer's @babel/*
 * cannot load.
 *
 * Availability is asked of the fixer itself (babelStatus()), so the test
 * probes exactly where the product resolves Babel: website/app/lib, i.e.
 * website/node_modules. The old probe in tests/ast-fixer.test.js resolved
 * from tests/ (the root, which has no Babel) and skipped 11 suites + 1 test
 * on every gate run even though the gate had Babel installed.
 *
 *   GATETEST_REQUIRE_BABEL=1 (the CI workflows set it): missing Babel FAILS.
 *   unset / '' / '0': the Babel cases skip with the NOT AVAILABLE reason.
 */

const path = require('node:path');
const { requiredFlag } = require('./required-in-ci');

const REQUIRE_ENV = 'GATETEST_REQUIRE_BABEL';
const AST_FIXER = path.join(__dirname, '..', '..', 'website', 'app', 'lib', 'ast-fixer.js');

function babelStatus() {
  return require(AST_FIXER).babelStatus();
}

function requiredMessage(reason) {
  return `${REQUIRE_ENV}=1 but @babel/* could not load where the AST fixer loads it: ${reason}. ` +
    'This run must exercise the AST fixer, not skip it — check that website/ was installed (bash scripts/install-workspaces.sh).';
}

/**
 * Options for describe()/it() around a Babel-backed case: run it when Babel
 * loads, or when it is required (so it fails loudly); otherwise skip it with
 * the reason.
 */
function babelCaseOptions(env = process.env) {
  const s = babelStatus();
  if (s.available || requiredFlag(REQUIRE_ENV, env)) return {};
  return { skip: `no @babel: ${s.reason}` };
}

/**
 * Inside a test, when Babel turned out to be unavailable: skip with the
 * reason, or throw when it is required.
 */
function babelUnavailable(t, reason, env = process.env) {
  const why = reason || 'no reason recorded';
  if (requiredFlag(REQUIRE_ENV, env)) throw new Error(requiredMessage(why));
  t.skip(`no @babel: ${why}`);
}

/**
 * A test that fails, with the reason, when Babel is required and missing.
 * Register it once per file that has Babel-backed cases, so the failure
 * names the cause instead of leaving only the cases' own crashes.
 */
function assertBabelWhenRequired(it, env = process.env) {
  it('@babel/* loads where the AST fixer loads it (required when GATETEST_REQUIRE_BABEL=1)', (t) => {
    const s = babelStatus();
    if (!s.available) babelUnavailable(t, s.reason, env);
  });
}

module.exports = { REQUIRE_ENV, babelStatus, babelCaseOptions, babelUnavailable, assertBabelWhenRequired, requiredMessage };
