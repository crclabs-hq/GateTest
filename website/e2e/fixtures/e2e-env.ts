/**
 * The environment the Playwright server runs with: fixtures, never live
 * hosts (docs/onboarding-audit/05-synthesis.md §7).
 *
 * - GitHub sign-in is "configured" with test-only client values, and
 *   e2e/fixtures/upstream-fakes.cjs answers the server half of the OAuth
 *   exchange. The spec answers the browser half with page.route.
 * - DATABASE_URL points at a host under the reserved `.invalid` TLD; the
 *   same preload answers the Neon HTTP protocol for it from a JSON file, and
 *   refuses to switch on for any other database or a non-localhost site.
 *   GATETEST_DB_DRIVER=neon keeps that host on the Neon HTTP driver: since
 *   GT-4.4 (app/lib/db-driver.js) a host that is not Neon's gets the `pg`
 *   TCP driver, which no fetch preload can answer — every query then failed
 *   with "getaddrinfo ENOTFOUND db.e2e.invalid" (Website E2E nightly run 21,
 *   2026-11-11; tests/e2e-fake-database.test.js).
 * - SESSION_SECRET is a fixed test value, not a credential: it signs the test
 *   session cookie and, with no GATETEST_SHARE_SIGNING_KEY, the share links
 *   the spec mints, exactly as on a real box.
 * - GIT_COMMIT and APP_VERSION are a fixture build stamp (E2E_BUILD), so a
 *   journey can assert the exact commit every surface names instead of
 *   whatever the checkout happens to be (onboarding PR 13).
 *
 * Two values the SPECS read, which playwright.config.ts sets on its own
 * process so every worker — and the server it spawns, which inherits that
 * process's environment — sees them (e2eRunEnv). They are kept OUT of
 * `webServer.env` (serverEnvOf), because Playwright's JSON reporter writes
 * the whole config, `webServer.env` included, into results.json:
 *
 * - GATETEST_ADMIN_PASSWORD: the admin-*.spec.ts files sign in with it and
 *   fail (never skip) when it is unset. One exported by the caller is used
 *   verbatim — a server you start yourself needs the same value. When none
 *   is exported AND the server env is the fixture environment
 *   (fixture-server.cjs: localhost site, `.invalid` database), a throwaway
 *   value is generated once per run, so a CI job needs no stored secret. It
 *   is random and never the fixture constant. It is never printed to the
 *   console or written to the reporter output (measured: stdout, the line
 *   log, results.json and test-results/ of a clean run hold no copy). The
 *   Playwright trace of a RETRIED admin test (trace: on-first-retry) does
 *   record the sign-in POST body, as any trace of that request must; the
 *   nightly does not upload trace.zip.
 * - E2E_SESSION_SECRET: the specs that mint a session cookie need the
 *   server's SESSION_SECRET, which is the fixture constant below.
 *
 * `next start` serves a production build, and NEXT_PUBLIC_* values are
 * inlined at build time: the build that precedes it must see the same
 * server env (print-e2e-env.cjs prints it for that step; it never prints
 * the admin password).
 *
 * None of these values is real; none is ever sent off this machine.
 */
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { FIXTURES_DIR, isFixtureServer } from "./fixture-server.cjs";

export const E2E_SESSION_SECRET = "e2e-only-session-secret-not-a-credential-7f3a";

/** The fixture build the server reports: a full-length SHA and a semver. */
export const E2E_BUILD = { commit: "e2e0b1d5".padEnd(40, "0"), version: "0.0.0-e2e" };

export function e2eFakeDbFile(port: number): string {
  return path.join(os.tmpdir(), `gatetest-e2e-fake-db-${port}.json`);
}

/** The server's env: the fixture upstreams, build stamp and secrets. Pure — the same input gives the same answer. */
export function e2eServerEnv(baseUrl: string, port: number, inherited: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const preload = path.join(FIXTURES_DIR, "upstream-fakes.cjs").replace(/\\/g, "/");
  return {
    GATETEST_E2E_FAKE_UPSTREAMS: "1",
    GATETEST_E2E_FAKE_DB_FILE: e2eFakeDbFile(port),
    NODE_OPTIONS: `${inherited.NODE_OPTIONS ? `${inherited.NODE_OPTIONS} ` : ""}--require "${preload}"`,
    NEXT_PUBLIC_BASE_URL: baseUrl,
    SESSION_SECRET: E2E_SESSION_SECRET,
    GIT_COMMIT: E2E_BUILD.commit,
    APP_VERSION: E2E_BUILD.version,
    GITHUB_CLIENT_ID: "e2e-github-client-id",
    GITHUB_CLIENT_SECRET: "e2e-github-client-secret",
    DATABASE_URL: "postgresql://e2e:e2e@db.e2e.invalid/gatetest",
    GATETEST_DB_DRIVER: "neon",
    GATETEST_SHARE_SIGNING_KEY: "",
  };
}

/** A throwaway admin password for one run: 24 URL-safe characters from the CSPRNG. */
export function throwawayAdminPassword(): string {
  return crypto.randomBytes(18).toString("base64url");
}

/**
 * The env for a run the config starts itself: the server env plus the two
 * values the specs read. GATETEST_ADMIN_PASSWORD is `inherited`'s verbatim
 * when set; otherwise, only when the server env is the fixture environment,
 * a throwaway value. E2E_SESSION_SECRET is the server's SESSION_SECRET.
 */
export const SPEC_ONLY_KEYS = ["GATETEST_ADMIN_PASSWORD", "E2E_SESSION_SECRET"] as const;

export function e2eRunEnv(baseUrl: string, port: number, inherited: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const server = e2eServerEnv(baseUrl, port, inherited);
  const exported = inherited.GATETEST_ADMIN_PASSWORD;
  const password = exported ? exported : isFixtureServer(server) ? throwawayAdminPassword() : undefined;
  return {
    ...server,
    ...(password === undefined ? {} : { GATETEST_ADMIN_PASSWORD: password }),
    E2E_SESSION_SECRET: server.SESSION_SECRET,
  };
}

/**
 * The run env without the spec-facing values: what goes into
 * `webServer.env`. The server still sees both, because Playwright spawns it
 * with `{...process.env, ...webServer.env}` and the config has set them on
 * process.env — but the JSON reporter, which serialises `webServer.env`
 * into results.json, never gets them.
 */
export function serverEnvOf(runEnv: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(runEnv).filter(([key]) => !(SPEC_ONLY_KEYS as readonly string[]).includes(key)));
}
