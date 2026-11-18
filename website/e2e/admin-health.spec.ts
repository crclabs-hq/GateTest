import { test, expect as baseExpect, type Page, type Route } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { expectWordBesideEveryGlyph } from "./helpers/design-law";
import { designColour, expectAmberOnlyOnFindings, sameColour } from "./helpers/admin-colour-law";
import { CONTROL_SELECTOR, walkControlContrast, lowContrast, unmeasuredControls } from "./admin-contrast";
import composite from "../app/lib/health-composite.js";

// Admin PR #6 — "Health and deploy truth" (docs/admin-audit/05-synthesis.md
// §6, proof 6):
//   failing git-host check → ■ row; "Not run yet" before a run;
//   deployed = main never stale; readiness line "= main · 0 behind".
//
// Both endpoints the page reads are answered here, so every state is
// reached on demand; the pure rules behind them (stale = deployed ≠ main,
// one roster, one Ready) are pinned against the real modules in
// tests/admin-health-truth.test.js, and the live routes' shapes in
// tests/heavy/admin-signed-in-smoke.test.js.
//
// Signed in with a LOCAL test admin password only: start a server whose env
// has GATETEST_ADMIN_PASSWORD, export the same value here, and point BASE_URL
// at it. Never a real credential.

const expect = baseExpect.configure({ timeout: 15_000 });
test.describe.configure({ timeout: 180_000 });
test.use({ navigationTimeout: 120_000, actionTimeout: 30_000 });

const PASSWORD = process.env.GATETEST_ADMIN_PASSWORD;
test.beforeEach(() => {
  // Cannot run is cannot tell: fail with the reason, never skip into green.
  expect(PASSWORD, "GATETEST_ADMIN_PASSWORD is not set — start a local server with a test admin password and export the same value").toBeTruthy();
});

const SCREENS = path.join(__dirname, "__screens__", "admin-health");
const HEALTH = "**/api/admin/health";
const BUILD = "**/api/admin/build-status";
const ROSTER: ReadonlyArray<{ id: string; label: string }> = composite.SELF_TEST_CHECKS;
const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
] as const;
const DAY = 24 * 60 * 60 * 1000;

async function signIn(page: Page) {
  const res = await page.request.post("/api/admin/auth", { data: { password: PASSWORD } });
  expect(res.status(), "local test admin sign-in").toBe(200);
}

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

/** A build-status answer; `ageMs` sets how old the build is (age must never decide stale). */
function buildAnswer(rel: "identical" | "behind" | "ahead" | "unknown", ageMs = 3 * DAY) {
  const main =
    rel === "identical"
      ? { status: "identical", behindBy: 0, aheadBy: 0, commit: "7c41d0e".padEnd(40, "0"), checked: true }
      : rel === "behind"
        ? { status: "behind", behindBy: 1, aheadBy: 0, commit: "9e8f7a6".padEnd(40, "0"), checked: true }
        : rel === "ahead"
          ? { status: "ahead", behindBy: 0, aheadBy: 3, commit: "5b4c3d2".padEnd(40, "0"), checked: true }
          : { status: "unknown", behindBy: null, aheadBy: null, commit: null, checked: false, reason: "the compare API answered 403" };
  const relation =
    rel === "identical"
      ? { mark: "pass", text: "= main · 0 behind" }
      : rel === "behind"
        ? { mark: "high", text: "≠ main · 1 behind" }
        : rel === "ahead"
          ? { mark: "high", text: "≠ main · 3 ahead" }
          : { mark: "notrun", text: "cannot tell — the compare API answered 403" };
  return {
    deployedCommit: "7c41d0e".padEnd(40, "0"),
    deployedShortCommit: "7c41d0e",
    builtAt: new Date(Date.now() - ageMs).toISOString(),
    buildAgeSeconds: Math.floor(ageMs / 1000),
    buildStale: rel === "identical" ? false : rel === "unknown" ? null : true,
    relation,
    main,
    checkedAt: new Date().toISOString(),
  };
}

/** A self-test report; every roster check ok unless `statusOf` says otherwise. */
function report(statusOf: Record<string, "ok" | "warn" | "fail"> = {}, ready = true) {
  return {
    ready,
    missingRequired: ready ? [] : ["DATABASE_URL"],
    summary: {},
    checks: ROSTER.map((c) => ({
      id: c.id,
      label: c.label,
      status: statusOf[c.id] ?? "ok",
      detail: statusOf[c.id] === "fail" ? "Reachable, but the token was refused (HTTP 401)" : `${c.label} answered`,
      duration: 40,
    })),
    duration: 1180,
    fingerprint: "e2e6a1b2c3d4",
    generated_at: new Date().toISOString(),
  };
}

const selfTest = (page: Page) => page.locator("section.gt-selftest");

/**
 * Click "Run self-test" and wait for the run to start. Retries the click: the
 * button is in the server-rendered HTML before React attaches its handler,
 * and a click that lands first starts nothing — the panel stays "not-run"
 * and the report never appears. That is the one mechanism that fits the
 * single failure seen (2026-10-24, "not ready names the missing variable":
 * `.gt-health-ready` not found in 15 s, under a `next dev` server a minute
 * from being OOM-killed at 12.7 GB). NOT reproduced since: 3/3 runs pass
 * under `next start`, and a 30× CPU throttle did not lose the plain click
 * either — so this guards the race, it does not prove it.
 */
async function runSelfTest(page: Page) {
  const panel = selfTest(page);
  await expect(async () => {
    if ((await panel.getAttribute("data-state")) !== "not-run") return;
    await panel.getByRole("button", { name: "Run self-test" }).click();
    await expect(panel).not.toHaveAttribute("data-state", "not-run", { timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
}
const deployPanel = (page: Page) => page.locator("section.gt-panel", { has: page.getByRole("heading", { name: "Deployed build", exact: true }) });
const row = (page: Page, id: string) => selfTest(page).locator(`li.gt-check[data-check="${id}"]`);

test.describe("proof 6: health and deploy truth", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize(VIEWPORTS[0]);
    await signIn(page);
    await page.route(BUILD, (r) => json(r, buildAnswer("identical")));
  });

  test("before a run: every row reads Not run yet, nothing is a pass, and the self-test is not requested", async ({ page }) => {
    let requested = 0;
    await page.route(HEALTH, (r) => {
      requested++;
      return json(r, report());
    });
    await page.goto("/admin/health");
    const panel = selfTest(page);
    await expect(panel).toHaveAttribute("data-state", "not-run");
    await expect(panel.locator(".gt-read-stamp")).toContainText("Not run yet");
    await expect(panel.getByRole("button", { name: "Run self-test" })).toBeVisible();
    await expect(panel.locator("li.gt-check")).toHaveCount(ROSTER.length);
    for (const c of ROSTER) {
      await expect(row(page, c.id)).toHaveAttribute("data-mark", "notrun");
      await expect(row(page, c.id)).toContainText(`Not run yet${c.label}`);
    }
    await expect(panel.locator('[data-mark="pass"]')).toHaveCount(0);
    await expect(panel).not.toContainText(/Passed|All Systems Go|✓/);
    expect(requested, "the self-test makes paid live calls — it runs on the owner's click only").toBe(0);
  });

  test("a failing git-host check is a ■ row, open, with its fix; the headline is not a pass", async ({ page }) => {
    await page.route(HEALTH, (r) => json(r, report({ "git-host": "fail" })));
    await page.goto("/admin/health");
    await runSelfTest(page);
    const git = row(page, "git-host");
    await expect(git).toHaveAttribute("data-mark", "blocker");
    await expect(git).toContainText("Failing");
    await expect(git.locator("button.gt-check-h")).toHaveAttribute("aria-expanded", "true");
    await expect(git).toContainText("How to fix");
    await expect(git).toContainText("GLUECRON_API_TOKEN");
    expect(await git.evaluate((el) => getComputedStyle(el).boxShadow)).toMatch(/inset/);
    await expect(selfTest(page).locator(".gt-health-verdict")).toHaveAttribute("data-mark", "blocker");
    await expect(selfTest(page).locator(".gt-health-verdict")).toContainText("1 failing");
    // The other rows ran and passed; the stamp is a read stamp, not a verdict.
    await expect(row(page, "db")).toHaveAttribute("data-mark", "pass");
    await expect(selfTest(page).locator(".gt-read-stamp")).toContainText(/Read (just now|\d+s ago)/);
    // Rows are buttons: keyboard closes the open one.
    await git.locator("button.gt-check-h").focus();
    await page.keyboard.press("Enter");
    await expect(git.locator("button.gt-check-h")).toHaveAttribute("aria-expanded", "false");
  });

  test("a check the report leaves out reads Not checked — never Passed", async ({ page }) => {
    const r = report();
    r.checks = r.checks.filter((c) => c.id !== "scan");
    await page.route(HEALTH, (rt) => json(rt, r));
    await page.goto("/admin/health");
    await runSelfTest(page);
    await expect(row(page, "scan")).toHaveAttribute("data-mark", "notrun");
    await expect(row(page, "scan")).toContainText("Not checked");
    await expect(selfTest(page).locator(".gt-health-verdict")).not.toHaveAttribute("data-mark", "pass");
  });

  test("not ready names the missing variable beside the checks", async ({ page }) => {
    await page.route(HEALTH, (r) => json(r, report({ env: "fail" }, false)));
    await page.goto("/admin/health");
    await runSelfTest(page);
    await expect(selfTest(page).locator(".gt-health-ready")).toContainText("Not ready — required not set: DATABASE_URL");
    await expect(selfTest(page).locator(".gt-health-ready")).toHaveAttribute("data-mark", "blocker");
  });

  test("a 500 from the self-test is Failed with the endpoint — no row reads Passed", async ({ page }) => {
    await page.route(HEALTH, (r) =>
      r.fulfill({ status: 500, contentType: "application/json", headers: { "x-request-id": "req_e2e_health" }, body: '{"error":"forced by admin-health.spec"}' }),
    );
    await page.goto("/admin/health");
    await runSelfTest(page);
    await expect(selfTest(page)).toHaveAttribute("data-state", "failed");
    await expect(selfTest(page).locator(".gt-fail")).toContainText("GET /api/admin/health → 500 · request id req_e2e_health");
    await expect(selfTest(page).locator('[data-mark="pass"]')).toHaveCount(0);
    await expect(selfTest(page).getByRole("button", { name: "Retry" })).toBeVisible();
  });

  test("deployed = main is never stale, however old: the readiness line reads = main · 0 behind", async ({ page }) => {
    await page.unroute(BUILD);
    await page.route(BUILD, (r) => json(r, buildAnswer("identical", 90 * DAY)));
    await page.goto("/admin/health");
    const panel = deployPanel(page);
    await expect(panel).toHaveAttribute("data-state", "ok");
    await expect(panel.locator(".gt-readiness")).toHaveAttribute("data-mark", "pass");
    await expect(panel.locator(".gt-readiness")).toContainText("Deployed 7c41d0e = main · 0 behind");
    await expect(panel).toContainText("No — main has nothing this build lacks");
    await expect(panel).not.toContainText("Yes —");
  });

  test("one commit behind main, an hour old, is stale — age never decides", async ({ page }) => {
    await page.unroute(BUILD);
    await page.route(BUILD, (r) => json(r, buildAnswer("behind", 60 * 60 * 1000)));
    await page.goto("/admin/health");
    const panel = deployPanel(page);
    await expect(panel.locator(".gt-readiness")).toHaveAttribute("data-mark", "high");
    await expect(panel.locator(".gt-readiness")).toContainText("≠ main · 1 behind");
    await expect(panel).toContainText("Yes — main has 1 commit this build lacks");
  });

  test("a build ahead of main runs unmerged code: ◆ ≠ main · 3 ahead, stale Yes — never a pass", async ({ page }) => {
    await page.unroute(BUILD);
    await page.route(BUILD, (r) => json(r, buildAnswer("ahead", 60 * 60 * 1000)));
    await page.goto("/admin/health");
    const panel = deployPanel(page);
    await expect(panel.locator(".gt-readiness")).toHaveAttribute("data-mark", "high");
    await expect(panel.locator(".gt-readiness")).toContainText("Deployed 7c41d0e ≠ main · 3 ahead");
    await expect(panel).toContainText("Yes — this build has 3 commits main lacks");
    await expect(panel).not.toContainText("No — main has nothing this build lacks");
    await expect(panel.locator('[data-mark="pass"]')).toHaveCount(0);
  });

  test("an uncompared build is cannot tell with the reason — never fresh", async ({ page }) => {
    await page.unroute(BUILD);
    await page.route(BUILD, (r) => json(r, buildAnswer("unknown", 60 * 1000)));
    await page.goto("/admin/health");
    const panel = deployPanel(page);
    await expect(panel.locator(".gt-readiness")).toHaveAttribute("data-mark", "notrun");
    await expect(panel).toContainText("Cannot tell — the compare API answered 403");
  });

  test("the build status failing to read is ▍ Failed, a different thing from a stale build", async ({ page }) => {
    await page.unroute(BUILD);
    await page.route(BUILD, (r) => r.fulfill({ status: 500, contentType: "application/json", body: '{"error":"forced"}' }));
    await page.goto("/admin/health");
    const panel = deployPanel(page);
    await expect(panel).toHaveAttribute("data-state", "failed");
    await expect(panel.locator(".gt-readiness")).toHaveCount(0);
  });
});

test.describe("proof 6 on the one dark palette, desktop and phone", () => {
  for (const vp of VIEWPORTS) {
    {
      test(`@ ${vp.width}x${vp.height}: marks with words, amber only on findings, readable controls, no overflow`, async ({ page }) => {
        await page.setViewportSize(vp);
        await signIn(page);
        await page.route(BUILD, (r) => json(r, buildAnswer("identical")));
        await page.route(HEALTH, (r) => json(r, report({ "git-host": "fail", payments: "warn" })));
        await page.goto("/admin/health");
        await page.evaluate(() => document.fonts.ready);
        await expect(page.locator("html"), "the admin has no theme switch to stamp").not.toHaveAttribute("data-theme", /.*/);
        await expect(deployPanel(page).locator(".gt-readiness")).toContainText("= main · 0 behind");

        const root = page.locator(".gt-health");
        fs.mkdirSync(SCREENS, { recursive: true });
        await page.screenshot({ path: path.join(SCREENS, `health-before-${vp.width}.png`), fullPage: true });

        await runSelfTest(page);
        await expect(row(page, "git-host")).toHaveAttribute("data-mark", "blocker");
        await expect(row(page, "payments")).toHaveAttribute("data-mark", "high");

        await expectAmberOnlyOnFindings(root, `/admin/health ${vp.width}`);
        await expectWordBesideEveryGlyph(root, `/admin/health ${vp.width}`);
        const controls = await page.evaluate(walkControlContrast, CONTROL_SELECTOR);
        expect(controls.length, "anti-vacuity: controls measured").toBeGreaterThan(3);
        expect(lowContrast("/admin/health", controls)).toEqual([]);
        expect(unmeasuredControls("/admin/health", controls)).toEqual([]);

        // Colour follows meaning (DESIGN.md): a passed mark is the blue mark, a blocker is the
        // found amber, a high-severity finding is the found amber too.
        const markColour = (sel: string) => page.locator(sel).first().evaluate((el) => getComputedStyle(el).color);
        expect(sameColour(await markColour('li[data-check="db"] svg.gt-mk'), "--blue-mark"), "a passed mark is blue").toBe(true);
        expect(sameColour(await markColour('li[data-check="git-host"] svg.gt-mk'), "--found"), "a blocker mark is the found amber").toBe(true);
        expect(designColour("--found")).not.toEqual(designColour("--blue-mark"));

        const spills = await root.evaluate((el) => {
          const out: string[] = [];
          const box = el.getBoundingClientRect();
          if (el.scrollWidth > el.clientWidth + 1) out.push(`.gt-health scrolls ${el.scrollWidth - el.clientWidth}px`);
          for (const child of el.querySelectorAll(".gt-panel, .gt-check, .gt-kv-row, .gt-selftest-bar")) {
            const r = child.getBoundingClientRect();
            if (r.right > box.right + 1 || r.left < box.left - 1) out.push(`${child.className} spills ${Math.round(r.right - box.right)}px`);
          }
          return out;
        });
        expect(spills, "health panels overflowing their container").toEqual([]);
        await page.screenshot({ path: path.join(SCREENS, `health-run-${vp.width}.png`), fullPage: true });
      });
    }
  }
});
