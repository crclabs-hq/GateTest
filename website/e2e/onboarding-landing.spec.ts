import { test, expect } from "@playwright/test";
import {
  domOutline,
  expectTapTargets,
  gotoInTheme,
  mockSalesStatusPaused,
  outlineDiff,
  projectOf,
  smallTapTargets,
  TAP_TARGET_MIN,
} from "./helpers/onboarding";

/**
 * Design law, measured on the landing page: one structure in two themes.
 * White and black may change token values only — never which elements
 * render. A component that swaps markup by theme (a dark-only logo, a
 * light-only illustration) shows up here as a divergent outline.
 */
test.describe("onboarding landing: one structure in white and black", () => {
  test.beforeEach(async ({ page }) => {
    await mockSalesStatusPaused(page);
  });

  test("the DOM outline of / is identical in white and black", async ({ page }, testInfo) => {
    const { width } = projectOf(testInfo);
    // Compare resting states: with reduced motion the replayed terminal
    // renders every line at once instead of typing them on a timer, so the
    // two loads differ only by theme, never by how far an animation got.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await gotoInTheme(page, "/", "white");
    const white = await domOutline(page);
    await gotoInTheme(page, "/", "black");
    const black = await domOutline(page);

    // Anti-vacuity: an empty or error page would compare equal to itself.
    expect(white.length, "landing outline is suspiciously small").toBeGreaterThan(50);
    expect(white.some((l) => l.trim() === "main"), "landing has no <main>").toBe(true);
    const diff = outlineDiff(white, black, [`white-${width}`, `black-${width}`]);
    expect(diff, diff ?? "").toBeNull();
  });

  test("the outline comparison catches a theme-only element (control)", async ({ page }) => {
    // A control for the test above: an outline that cannot see a dark-only
    // element would make "identical" meaningless.
    const doc = (extra: string) => `<main><header><nav><a href="/">GateTest</a></nav></header>${extra}<p>scan</p></main>`;
    await page.setContent(doc(""));
    const white = await domOutline(page);
    await page.setContent(doc(`<picture><img alt="logo"></picture>`));
    const black = await domOutline(page);
    expect(outlineDiff(white, black, ["white", "black"])).toContain("outlines diverge at element 4");
    expect(outlineDiff(white, white)).toBeNull();
  });

  test("tap targets on / are at least 24 px", async ({ page }, testInfo) => {
    const { theme, width } = projectOf(testInfo);
    await gotoInTheme(page, "/", theme);
    await expectTapTargets(page, TAP_TARGET_MIN.wcag, `/ in ${testInfo.project.name}`);
    if (width === 390) {
      // The design law asks 44 px on phones. Not asserted yet (the hero PR
      // owns it); recorded on every run so the number is visible, not typed.
      const under44 = await smallTapTargets(page, TAP_TARGET_MIN.mobile);
      testInfo.annotations.push({ type: "tap-targets-under-44px", description: `${under44.length}: ${under44.join("; ")}` });
    }
  });
});
