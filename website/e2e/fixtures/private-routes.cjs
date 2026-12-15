/**
 * The known routes into the private repository: the ONE fixture list
 * (Doctrine #4) that onboarding PR 1a's proof checks rendered hrefs and
 * printed commands against (docs/onboarding-audit/05-synthesis.md §7, 1a:
 * "Hrefs are checked against a fixture list of known routes, not fetched
 * live").
 *
 * While `distribution.actionPublic` is false (website/app/lib/distribution.ts)
 * every one of these is a dead end for a visitor. Statuses measured signed
 * out on 2026-10-08 (01-measure.md); only github.com/apps/gatetest-app, the
 * public GitHub App, answered 200, and it is deliberately NOT matched here.
 *
 * Read by:
 *   - website/e2e/onboarding-private-links-hidden.spec.ts (the browser proof);
 *   - website/e2e/onboarding-one-baseline-vocabulary.spec.ts (its dead-href list);
 *   - tests/onboarding-landing.test.js (the static tripwire over website/app,
 *     which also fails if a URL constant in distribution.ts or
 *     sample-report.ts stops matching a pattern here).
 *
 * CommonJS so the node:test suite and the Playwright specs read the same file.
 */

/** @typedef {{ id: string, what: string, example: string, measured: string, pattern: RegExp }} PrivateRoute */

/** @type {readonly PrivateRoute[]} */
const PRIVATE_ROUTES = Object.freeze([
  {
    id: "source-repo",
    what: "the source repository and every page under it (README, issues, releases)",
    example: "https://github.com/crclabs-hq/GateTest",
    measured: "404 signed out, 2026-10-08",
    // `(?![-\w])`: crclabs-hq/gatetest-arena is a different, public repository.
    pattern: /github\.com\/crclabs-hq\/gatetest(?![-\w])/i,
  },
  {
    id: "sample-report",
    what: "the sample report: the CI run list in the same repository (lib/sample-report.ts)",
    example: "https://github.com/crclabs-hq/GateTest/actions/workflows/ci.yml?query=branch%3Amain",
    measured: "404 signed out, 2026-10-08",
    pattern: /github\.com\/crclabs-hq\/gatetest\/actions(?![-\w])/i,
  },
  {
    id: "raw-install-script",
    what: "the curl installer, read from the same repository by raw.githubusercontent",
    example: "https://raw.githubusercontent.com/crclabs-hq/gatetest/main/integrations/scripts/install.sh",
    measured: "404 signed out, 2026-10-08",
    pattern: /raw\.githubusercontent\.com\/crclabs-hq\/gatetest(?![-\w])/i,
  },
  {
    id: "marketplace-action",
    what: "the Action's Marketplace listing",
    example: "https://github.com/marketplace/actions/gatetest-quality-gate",
    measured: "404 signed out, 2026-10-08",
    pattern: /github\.com\/marketplace\/actions\/gatetest/i,
  },
  {
    id: "action-uses",
    what: "a printed `uses:` line: a dead command even without a link",
    example: "      - uses: crclabs-hq/GateTest@v1",
    measured: "the Action's repository is private (404 above)",
    pattern: /uses:\s*crclabs-hq\/gatetest@/i,
  },
]);

/** Every known route that `text` (an href, a printed line, JSON-LD) points at, by id. */
function privateRoutesIn(text) {
  return PRIVATE_ROUTES.filter((r) => r.pattern.test(String(text))).map((r) => r.id);
}

module.exports = { PRIVATE_ROUTES, privateRoutesIn };
