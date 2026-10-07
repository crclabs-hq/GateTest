import { defineConfig, devices } from "@playwright/test";
import { PROJECT_NAMES, THEMES, VIEWPORTS, themeStorageState, type Theme, type Width } from "./e2e/helpers/onboarding";

// Own port by default (PLAYWRIGHT_PORT), so a run never silently reuses a
// dev server some other checkout left on :3000 and tests the wrong code.
const PORT = Number(process.env.PLAYWRIGHT_PORT || 3000);
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

/**
 * The onboarding matrix (docs/onboarding-audit/05-synthesis.md §8): every
 * spec runs in white and black at 1440×900 and 390×844. Black is the OS
 * preference (`colorScheme`) plus the site's stored choice, which the
 * pre-hydration script in app/layout.tsx stamps as `data-theme` before first
 * paint; white is the same pair for light. 390 is a touch phone.
 */
function project(name: string) {
  const [theme, width] = name.split("-") as [Theme, `${Width}`];
  const w = Number(width) as Width;
  return {
    name,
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
  workers: process.env.CI ? 1 : undefined,
  reporter: "html",
  use: {
    baseURL: BASE_URL,
    trace: "on-first-retry",
  },
  projects: PROJECT_NAMES.map(project),
  // BASE_URL means "a server is already running there" (e.g. a production
  // build started with a local test admin password) — do not start, or
  // silently reuse, a different one.
  webServer: process.env.BASE_URL
    ? undefined
    : {
        command: `npm run dev -- --port ${PORT}`,
        url: `http://localhost:${PORT}`,
        reuseExistingServer: !process.env.CI,
        // A cold `next dev` compiles the first page on request; 30 s was not
        // enough on a loaded machine.
        timeout: 120_000,
      },
});
