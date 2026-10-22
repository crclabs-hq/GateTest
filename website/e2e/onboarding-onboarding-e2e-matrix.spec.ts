import { test, expect } from "@playwright/test";
import {
  expectNoHorizontalScroll,
  gotoInTheme,
  mockSalesStatusPaused,
  projectOf,
  saveScreen,
} from "./helpers/onboarding";
import { GLUECRON_DOOR_PATH } from "../app/lib/gluecron-door";

/**
 * The onboarding journey matrix (docs/onboarding-audit/05-synthesis.md §8,
 * PR 1): every page a new visitor walks through, in the project's theme
 * and width, with paid plans paused as they are today. Each page must fit
 * the viewport (no horizontal scroll) and leaves a screenshot under
 * e2e/__screens__/onboarding-onboarding-e2e-matrix/ for review.
 */
const SPEC = "onboarding-onboarding-e2e-matrix";

const JOURNEY = [
  { path: "/", name: "landing" },
  { path: "/playground", name: "playground" },
  { path: "/login", name: "login" },
  { path: GLUECRON_DOOR_PATH, name: "connect-gluecron" },
  { path: "/dashboard", name: "dashboard" },
] as const;

test.describe("onboarding journey: every page fits the viewport", () => {
  for (const step of JOURNEY) {
    test(`${step.path} has no horizontal scroll`, async ({ page }, testInfo) => {
      await mockSalesStatusPaused(page);
      const { theme } = projectOf(testInfo);
      await gotoInTheme(page, step.path, theme);
      // The page rendered as itself (gotoInTheme already refused an error
      // status): a visible top-level heading, not a blank shell.
      await expect(page.locator("h1").first()).toBeVisible();
      await expectNoHorizontalScroll(page, `${step.path} in ${testInfo.project.name}`);
      await saveScreen(page, testInfo, SPEC, step.name);
    });
  }
});
