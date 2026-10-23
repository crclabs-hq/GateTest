/**
 * The environment the Playwright dev server runs with: fixtures, never live
 * hosts (docs/onboarding-audit/05-synthesis.md §7).
 *
 * - GitHub sign-in is "configured" with test-only client values, and
 *   e2e/fixtures/upstream-fakes.cjs answers the server half of the OAuth
 *   exchange. The spec answers the browser half with page.route.
 * - DATABASE_URL points at a host under the reserved `.invalid` TLD; the
 *   same preload answers the Neon HTTP protocol for it from a JSON file, and
 *   refuses to switch on for any other database or a non-localhost site.
 * - SESSION_SECRET is a fixed test value, not a credential: it signs the test
 *   session cookie and, with no GATETEST_SHARE_SIGNING_KEY, the share links
 *   the spec mints, exactly as on a real box.
 * - GIT_COMMIT and APP_VERSION are a fixture build stamp (E2E_BUILD), so a
 *   journey can assert the exact commit every surface names instead of
 *   whatever the checkout happens to be (onboarding PR 13).
 *
 * None of these values is real; none is ever sent off this machine.
 */
import os from "node:os";
import path from "node:path";

export const E2E_SESSION_SECRET = "e2e-only-session-secret-not-a-credential-7f3a";

/** The fixture build the dev server reports: a full-length SHA and a semver. */
export const E2E_BUILD = { commit: "e2e0b1d5".padEnd(40, "0"), version: "0.0.0-e2e" };

export function e2eFakeDbFile(port: number): string {
  return path.join(os.tmpdir(), `gatetest-e2e-fake-db-${port}.json`);
}

export function e2eServerEnv(baseUrl: string, port: number): Record<string, string> {
  const preload = path.join(__dirname, "upstream-fakes.cjs").replace(/\\/g, "/");
  return {
    GATETEST_E2E_FAKE_UPSTREAMS: "1",
    GATETEST_E2E_FAKE_DB_FILE: e2eFakeDbFile(port),
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ""}--require "${preload}"`,
    NEXT_PUBLIC_BASE_URL: baseUrl,
    SESSION_SECRET: E2E_SESSION_SECRET,
    GIT_COMMIT: E2E_BUILD.commit,
    APP_VERSION: E2E_BUILD.version,
    GITHUB_CLIENT_ID: "e2e-github-client-id",
    GITHUB_CLIENT_SECRET: "e2e-github-client-secret",
    DATABASE_URL: "postgresql://e2e:e2e@db.e2e.invalid/gatetest",
    GATETEST_SHARE_SIGNING_KEY: "",
  };
}
