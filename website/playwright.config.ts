import { defineConfig, devices } from "@playwright/test";
import { PROJECT_NAMES, THEMES, VIEWPORTS, themeStorageState, type Theme, type Width } from "./e2e/helpers/onboarding";
import { e2eRunEnv, serverEnvOf } from "./e2e/fixtures/e2e-env";
import { reporterFrom, serverCommand, serverModeFrom, serverTimeoutMs, workersFrom } from "./e2e/fixtures/ci-config";

// Own port by default (PLAYWRIGHT_PORT), so a run never silently reuses a
// dev server some other checkout left on :3000 and tests the wrong code.
const PORT = Number(process.env.PLAYWRIGHT_PORT || 3000);
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

// Locally `next dev`; on CI (or E2E_SERVER=start) `next start` of the
// production build the job made beforehand with the same env
// (e2e/fixtures/ci-config.ts says why: `next dev` was OOM-killed mid-matrix).
const SERVER_MODE = serverModeFrom(process.env);

// The env for a server this config starts: the fixture upstreams plus the
// two values the specs read. Set on this process so every worker (which
// re-reads this file and inherits the environment) sees the same admin
// password and session secret; a worker finds them set and uses them
// verbatim. The server inherits them the same way (Playwright spawns it
// with {...process.env, ...webServer.env}), so they stay OUT of
// webServer.env, which the JSON reporter writes into results.json. With
// BASE_URL the server is yours, and so are both values.
const RUN_ENV = process.env.BASE_URL ? undefined : e2eRunEnv(BASE_URL, PORT);
if (RUN_ENV) {
  if (RUN_ENV.GATETEST_ADMIN_PASSWORD) process.env.GATETEST_ADMIN_PASSWORD = RUN_ENV.GATETEST_ADMIN_PASSWORD;
  process.env.E2E_SESSION_SECRET = RUN_ENV.E2E_SESSION_SECRET;
}

/**
 * The onboarding matrix (docs/onboarding-audit/05-synthesis.md §8): every
 * spec runs in white and black at 1440×900 and 390×844. Black is the OS
 * preference (`colorScheme`) plus the site's stored choice, which the
 * pre-hydration script in app/layout.tsx stamps as `data-theme` before first
 * paint; white is the same pair for light. 390 is a touch phone.
 */
// The specs WRITTEN for the theme/viewport matrix (they import the
// helpers). Main-era specs assume a "system" visitor with no stored theme
// — seeding storageState under them flips their own assertions (an html
// with data-theme where they assert none) and silently double-runs their
// own theme loops, so the matrix projects are scoped to exactly these
// files and everything else runs under the `system` project below.
const MATRIX_SPECS = [
  "**/landing.spec.ts",
  "**/onboarding-cli-quick-speed.spec.ts",
  "**/onboarding-gluecron-door.spec.ts",
  "**/onboarding-landing.spec.ts",
  "**/onboarding-one-baseline-vocabulary.spec.ts",
  "**/onboarding-onboarding-e2e-matrix.spec.ts",
  "**/onboarding-one-build-stamp.spec.ts",
  "**/onboarding-one-severity-map.spec.ts",
  "**/onboarding-private-links-hidden.spec.ts",
  "**/onboarding-scanner-progress-and-errors.spec.ts",
  "**/onboarding-signin-saves-the-scan.spec.ts",
  "**/precision-language-recall.spec.ts",
  "**/tap-targets.spec.ts",
  "**/trust-fp-counter.spec.ts",
];

function project(name: string) {
  const [theme, width] = name.split("-") as [Theme, `${Width}`];
  const w = Number(width) as Width;
  return {
    name,
    testMatch: MATRIX_SPECS,
    use: {
      ...devices["Desktop Chrome"],
      viewport: VIEWPORTS[w],
      ...(w === 390 ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
      colorScheme: THEMES[theme].colorScheme,
      storageState: themeStorageState(BASE_URL, theme),
    },
  };
}

export default defineConfig({
  testDir: "./e2e",
  // `next dev` compiles each page on its first request; 30 s per test was
  // not enough for a cold page plus a themed reload.
  timeout: 60_000,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // 1 on CI unless the job says E2E_WORKERS (the e2e.yml job passes 2);
  // `line` on CI, plus `html` only on E2E_HTML_REPORT=1 (ci-config.ts).
  workers: workersFrom(process.env),
  reporter: reporterFrom(process.env),
  use: {
    baseURL: BASE_URL,
    trace: "on-first-retry",
  },
  projects: [
    ...PROJECT_NAMES.map(project),
    // The default visitor: OS preference only, no stored choice — what the
    // main-era specs (admin-tokens, onboarding-landing-scan-box) assert
    // against, including "no
    // data-theme until a choice is stored".
    {
      name: "system",
      testIgnore: MATRIX_SPECS,
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  // BASE_URL means "a server is already running there" (e.g. a production
  // build started with a local test admin password) — do not start, or
  // silently reuse, a different one.
  webServer: RUN_ENV === undefined
    ? undefined
    : {
        command: serverCommand(SERVER_MODE, PORT),
        url: `http://localhost:${PORT}`,
        reuseExistingServer: !process.env.CI,
        // A cold `next dev` compiles the first page on request (120 s); a
        // `next start` answered in 1.8 s and gets 60 s (ci-config.ts).
        timeout: serverTimeoutMs(SERVER_MODE),
        // Fixtures, never live hosts (05-synthesis.md §7): GitHub OAuth and the
        // database are answered by e2e/fixtures/upstream-fakes.cjs. A server you
        // start yourself for reuse needs the same env (e2e/fixtures/e2e-env.ts).
        // Never the admin password or session secret: see RUN_ENV above.
        env: serverEnvOf(RUN_ENV),
      },
});
