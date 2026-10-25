'use strict';
/**
 * "Required in CI" flags: the one parser for GATETEST_REQUIRE_<THING>.
 *
 * A test that needs an optional dependency (Babel, a real browser) may skip
 * on a laptop that lacks it, but the CI workflows set the flag so the same
 * missing dependency FAILS there. Without that, a dependency the gate never
 * installed shows up only as a skip, and Node's `# skipped` total does not
 * even count skipped suites (measured 2026-10-25: 13 SKIP results, total 2).
 *
 * The rule:
 *   - '1': required — the test must fail with the reason.
 *   - unset, '' or '0': a skip is allowed, with the reason.
 *   - anything else throws: a typo (`true`, `yes`) must not quietly mean skip.
 *
 * Users (one definition — tests/ast-fixer-availability.test.js fails a
 * helper that parses a GATETEST_REQUIRE_* flag itself):
 *   tests/helpers/babel.js    GATETEST_REQUIRE_BABEL
 *   tests/helpers/browser.js  GATETEST_REQUIRE_BROWSER
 *
 * `wording` only changes the error text, so each helper keeps its own
 * message: { required, optional } fill "must be 1 (<required>) or 0/unset
 * (<optional>)".
 */

const DEFAULT_WORDING = { required: 'the dependency is required', optional: 'its tests may skip' };

function requiredFlag(name, env = process.env, wording = DEFAULT_WORDING) {
  const v = env[name];
  if (v === undefined || v === '' || v === '0') return false;
  if (v === '1') return true;
  throw new Error(`${name} must be 1 (${wording.required}) or 0/unset (${wording.optional}), got ${JSON.stringify(v)}`);
}

module.exports = { requiredFlag };
