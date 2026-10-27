import { test, expect } from "@playwright/test";
import {
  domOutline,
  expectNoHorizontalScroll,
  expectTapTargets,
  gotoInTheme,
  mockSalesStatusPaused,
  outlineDiff,
  projectOf,
  saveScreen,
  TAP_TARGET_MIN,
} from "./helpers/onboarding";
import { expectNone, glyphsWithoutWords, lightSurfacesInBlack, warmOrGreenColours } from "./helpers/design-law";
import { FIRST_SCAN_SUITE, npxCommand } from "../app/lib/cli-invocation";
import { historyCheckList } from "../app/lib/history-checks";

/**
 * Onboarding PR 11, cli-quick-speed (docs/onboarding-audit/05-synthesis.md
 * §7 and the §1 door table: the CLI card "cannot see ... git-history
 * modules on a shallow clone"). The engine half is proven in
 * tests/cli-quick-speed.test.js; this is the door a visitor reads before
 * running it:
 *
 *   - the first-scan step names, from the engine's own list
 *     (src/core/history-checks.js), never a typed copy, which history
 *     checks judge staged and unstaged changes on a one-commit repository
 *     or a depth-1 clone and which need commits;
 *   - no typed duration on the page (copy rule 3: a measured p50 or none —
 *     the CLI once printed "~0.5-1.6 s" above a 17 s run);
 *   - the design law, in white and black at 1440 and 390.
 */
const SPEC = "onboarding-cli-quick-speed";

/** A duration in seconds or minutes, e.g. "10 seconds", "~1.6 s", "5 minutes". */
const TYPED_DURATION = /\b\d+(?:[.,]\d+)?(?:\s*[-–]\s*\d+(?:[.,]\d+)?)?\s?(?:s|secs?|seconds?|mins?|minutes?)\b/i;

test.describe("onboarding: the CLI door says what quick cannot check", () => {
  test.beforeEach(async ({ page }) => {
    await mockSalesStatusPaused(page);
  });

  test("/quickstart: the first scan names the history checks, generated, and types no duration", async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    const { theme } = projectOf(testInfo);
    await gotoInTheme(page, "/quickstart", theme);

    const steps = page.getByRole("list", { name: "Quickstart steps" }).locator(":scope > li");
    const first = steps.first();
    await expect(first.getByRole("heading", { level: 2 })).toHaveText("Scan on your machine");
    const firstCommand = (await page.locator("main code").first().innerText()).replace(/^\$\s*/, "").trim();
    expect(firstCommand).toBe(npxCommand(`--suite ${FIRST_SCAN_SUITE}`));

    const history = first.getByTestId("history-checks");
    await expect(history).toBeVisible();
    await expect(history).toContainText(historyCheckList((c) => c.readsUncommitted));
    await expect(history).toContainText(historyCheckList((c) => !c.readsUncommitted));
    await expect(history).toContainText("staged");
    await expect(history).toContainText("not checked");
    await expect(history).toContainText("one commit");
    await expect(history).toContainText("depth-1 clone");

    const text = await page.locator("main").innerText();
    expect(text, "a typed duration on /quickstart").not.toMatch(TYPED_DURATION);

    expectNone(await warmOrGreenColours(page), `/quickstart warm or green colours in ${theme}`);
    expectNone(await glyphsWithoutWords(page), "/quickstart glyphs with no word beside them");
    if (theme === "black") expectNone(await lightSurfacesInBlack(page), "/quickstart light surfaces in black");
    await expectNoHorizontalScroll(page, `/quickstart in ${testInfo.project.name}`);
    await expectTapTargets(page, TAP_TARGET_MIN.wcag, `/quickstart in ${testInfo.project.name}`);
    await history.scrollIntoViewIfNeeded();
    await saveScreen(page, testInfo, SPEC, "quickstart-history-checks");
  });

  test("/quickstart: the same DOM in white and black", async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    const { width } = projectOf(testInfo);
    await gotoInTheme(page, "/quickstart", "white");
    const white = await domOutline(page);
    await gotoInTheme(page, "/quickstart", "black");
    const black = await domOutline(page);
    expect(white.length).toBeGreaterThan(30);
    const diff = outlineDiff(white, black, [`white-${width}`, `black-${width}`]);
    expect(diff, diff ?? "").toBeNull();
  });

  test("control: the duration pattern sees the shapes it exists to catch, and not a day count", () => {
    for (const typed of ["10 seconds, no signup", "estimated ~0.5-1.6 s", "first fix PR in 5 minutes", "17 s"]) {
      expect(typed, typed).toMatch(TYPED_DURATION);
    }
    for (const fine of ["14 days out", "Node 20 or newer", "--suite quick", "1440 px"]) {
      expect(fine, fine).not.toMatch(TYPED_DURATION);
    }
  });
});
