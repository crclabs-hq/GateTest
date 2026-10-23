/**
 * Onboarding PR 13: "one build stamp" (docs/onboarding-audit/05-synthesis.md
 * §7 item 13, §9 gap 19).
 *
 * A visitor who checks which build produced their result reads the same
 * commit on every surface: `/api/platform-status`, the public `/api/status`
 * body, and the "Running build" card on `/status`. All three import the one
 * definition in app/lib/engine-build.js, the same function a web-scan
 * result's `build` comes from. The dev server runs a fixture build
 * (E2E_BUILD in e2e/fixtures/e2e-env.ts), so the expected commit is known
 * and never whatever the checkout happens to be.
 *
 * `complete.build === platform-status.commit` itself is proven against the
 * real stream handler in tests/one-build-stamp.test.js: a browser journey
 * cannot run a web scan here, because the SSRF guard refuses every local
 * target, and fixtures never reach a live host (§7).
 *
 * Run: cd website && PLAYWRIGHT_PORT=3470 npx playwright test e2e/onboarding-one-build-stamp.spec.ts --workers=1
 */
import { expect, test } from "@playwright/test";
import { E2E_BUILD } from "./fixtures/e2e-env";
import { expectNoHorizontalScroll, expectTapTargets, gotoInTheme, projectOf, saveScreen, TAP_TARGET_MIN } from "./helpers/onboarding";
import { expectNoBannedHues, expectNoLightSurfacesInBlack, expectWordBesideEveryGlyph } from "./helpers/design-law";

const SPEC = "onboarding-one-build-stamp";

/** The 8-character form /status prints (shortCommit in app/lib/public-status.js). */
const SHORT = E2E_BUILD.commit.slice(0, 8);

test.describe("one build stamp: every surface names the same build", () => {
  test("the status endpoints report the fixture build", async ({ request }) => {
    const platform = await request.get("/api/platform-status");
    expect(platform.status()).toBe(200);
    const p = await platform.json();
    expect(p.commit, "/api/platform-status commit").toBe(E2E_BUILD.commit);
    expect(p.version, "/api/platform-status version").toBe(E2E_BUILD.version);

    // The public body (no admin session, no cron secret). Its status code is
    // the readiness verdict, which the fixture env does not meet; the build
    // stamp is in the body either way.
    const status = await request.get("/api/status");
    const s = await status.json();
    expect(s.commit, "/api/status commit").toBe(p.commit);
    expect(s.version, "/api/status version").toBe(p.version);
  });

  test("/status shows the same build in its Running build card", async ({ page }, testInfo) => {
    // /status renders its probes server-side on every uncached request, and
    // gotoInTheme loads it twice; on a cold `next dev` that measured 51 s for
    // one load (2026-10-15), past the 60 s default for the pair.
    test.slow();
    const { theme } = projectOf(testInfo);
    await gotoInTheme(page, "/status", theme);
    await expect(page.locator("h1").first()).toBeVisible();

    const card = page.getByRole("region", { name: "Running build" });
    await expect(card).toBeVisible();
    const field = (label: string) => card.locator("dt", { hasText: label }).locator("xpath=following-sibling::dd[1]");
    await expect(field("Commit")).toHaveText(SHORT);
    await expect(field("Version")).toHaveText(`v${E2E_BUILD.version}`);

    const where = `/status Running build in ${testInfo.project.name}`;
    await expectNoHorizontalScroll(page, where);
    await expectTapTargets(page, TAP_TARGET_MIN.wcag, where);
    await expectNoBannedHues(card, where);
    await expectWordBesideEveryGlyph(card, where);
    if (theme === "black") await expectNoLightSurfacesInBlack(card, where);
    await saveScreen(page, testInfo, SPEC, "status-running-build");
  });
});
