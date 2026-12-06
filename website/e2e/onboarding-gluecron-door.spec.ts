/**
 * Onboarding PR 9: the Gluecron door (docs/onboarding-audit/05-synthesis.md
 * §1 "Install Gluecron", §2, §7 PR 9).
 *
 * Proof, in white and black at 1440 and 390 (the four matrix projects):
 *   1. the header's "Install Gluecron" stays on-site and opens /connect/merjax
 *      (desktop bar at 1440, the phone drawer at 390);
 *   2. the page shows the door as unavailable, with its word, and Notify me —
 *      and no install button, and no link off to gluecron.com;
 *   3. a stubbed submit confirms ONLY after the server said ok, with the
 *      topic the store accepts; a refused submit says nothing was stored and
 *      never shows raw JSON.
 * The removal half of the proof ("a removal fixture deletes the row") is a
 * unit proof against the real store: tests/notify-store.test.js and
 * tests/notify-removal-route.test.js.
 *
 * /api/notify is answered by page.route: no row is written anywhere.
 *
 * Run: cd website && PLAYWRIGHT_PORT=3470 npx playwright test e2e/onboarding-gluecron-door.spec.ts --workers=1
 */
import { expect, test, type Page, type Route } from "@playwright/test";
import {
  expectNoHorizontalScroll,
  expectTapTargets,
  gotoInTheme,
  mockSalesStatusPaused,
  openMobileMenu,
  projectOf,
  saveScreen,
  settle,
  TAP_TARGET_MIN,
} from "./helpers/onboarding";
import {
  CONTENT,
  deadHrefs,
  expectNoBannedHues,
  expectNoLightSurfacesInBlack,
  expectNone,
  expectWordBesideEveryGlyph,
  hrefsIn,
} from "./helpers/design-law";
import { GLUECRON_DOOR, GLUECRON_DOOR_PATH, GLUECRON_NOTIFY_TOPIC } from "../app/lib/gluecron-door";

const SPEC = "onboarding-gluecron-door";
const EMAIL = "door-e2e@example.com";

// `next dev` compiles each route on first request; a cold page plus a themed
// reload can take minutes on a loaded machine.
test.describe.configure({ timeout: 240_000 });

/** Answer POST /api/notify with `status` and `body`, recording what the page sent. */
async function stubNotify(page: Page, status: number, body: unknown): Promise<{ sent: () => Array<Record<string, unknown>> }> {
  const sent: Array<Record<string, unknown>> = [];
  await page.route("**/api/notify", async (route: Route) => {
    if (route.request().method() !== "POST") return route.continue();
    sent.push(JSON.parse(route.request().postData() || "{}"));
    return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  });
  return { sent: () => sent };
}

/** The design law on the page's own content (main). */
async function expectDesignLaw(page: Page, theme: "white" | "black", where: string) {
  const main = page.locator(CONTENT);
  await expectNoBannedHues(main, where);
  await expectWordBesideEveryGlyph(main, where);
  if (theme === "black") await expectNoLightSurfacesInBlack(main, where);
  await expectTapTargets(page, TAP_TARGET_MIN.wcag, where);
  await expectNoHorizontalScroll(page, where);
}

test("the header offers no Install Merjax action (GT-D.2)", async ({ page }, testInfo) => {
  const { theme, width } = projectOf(testInfo);
  await mockSalesStatusPaused(page);
  await gotoInTheme(page, "/", theme);

  // On a phone the header's actions are the whole menu dialog: its CTA sits below the nav (NavMobileSheet).
  if (width !== 1440) await openMobileMenu(page);
  const scope = width === 1440 ? page.getByRole("banner") : page.getByRole("dialog", { name: "Menu", exact: true });
  await expect(scope.getByRole("link", { name: "Install Merjax" })).toHaveCount(0);
  await expect(scope.locator(`a[href="${GLUECRON_DOOR_PATH}"]`)).toHaveCount(0);
  await expect(scope.getByText("Not available yet")).toHaveCount(0);
  // The remaining header install action is the scan link; it stays on-site.
  const install = scope.getByRole("link", { name: "Scan free" });
  await expect(install).toBeVisible();
  let href = await install.evaluate((a) => (a as HTMLAnchorElement).href);
  expect(new URL(href).origin, "the header action is same-origin").toBe(new URL(page.url()).origin);
  await expect(install).not.toHaveAttribute("target", "_blank");

  // The door page stays reachable directly, with its honest heading.
  await gotoInTheme(page, GLUECRON_DOOR_PATH, theme);
  await page.waitForURL((u) => u.pathname === GLUECRON_DOOR_PATH, { waitUntil: "domcontentloaded" });
  await settle(page);
  href = page.url();
  expect(new URL(href).pathname).toBe(GLUECRON_DOOR_PATH);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(GLUECRON_DOOR.title);
});

test("the door is unavailable, offers Notify me, and has no install button", async ({ page }, testInfo) => {
  const { theme } = projectOf(testInfo);
  await mockSalesStatusPaused(page);
  await gotoInTheme(page, GLUECRON_DOOR_PATH, theme);
  const main = page.locator(CONTENT);

  await expect(page.getByRole("heading", { level: 1 })).toHaveText(GLUECRON_DOOR.title);
  const state = page.getByTestId("door-state");
  await expect(state).toHaveAttribute("data-state", "unavailable");
  await expect(state.locator("[data-glyph='unavailable']")).toHaveText(GLUECRON_DOOR.stateWord);
  await expect(main).toContainText(GLUECRON_DOOR.cannotSee);

  // Notify me, with the line that says what the address is for.
  await expect(page.getByLabel(GLUECRON_DOOR.notify.label)).toBeVisible();
  await expect(main.getByRole("button", { name: "Notify me" })).toBeEnabled();
  await expect(main).toContainText(GLUECRON_DOOR.notify.note);

  // No install control and no way off to gluecron.com from the page itself.
  await expect(main.getByRole("button", { name: /install/i })).toHaveCount(0);
  await expect(main.getByRole("link", { name: /install/i })).toHaveCount(0);
  const hrefs = await hrefsIn(page);
  expect(hrefs.filter((h) => /(?:gluecron|merjax)\.com/i.test(h)), "no link to merjax.com in the page body").toEqual([]);
  // Every link that is there works: the two doors open today, on this server.
  expectNone(await deadHrefs(page, hrefs, { knownExternal: [], knownDead: [] }), "dead links on the door page");
  for (const door of GLUECRON_DOOR.today.doors) {
    await expect(main.getByRole("link", { name: door.label, exact: true })).toHaveAttribute("href", door.href);
  }

  await expectDesignLaw(page, theme, `${GLUECRON_DOOR_PATH} idle`);
  await saveScreen(page, testInfo, SPEC, "1-door");
});

test("a stubbed submit confirms only after the server says ok", async ({ page }, testInfo) => {
  const { theme } = projectOf(testInfo);
  await mockSalesStatusPaused(page);
  const notify = await stubNotify(page, 200, { ok: true });
  await gotoInTheme(page, GLUECRON_DOOR_PATH, theme);
  const main = page.locator(CONTENT);

  await page.getByLabel(GLUECRON_DOOR.notify.label).fill(EMAIL);
  await main.getByRole("button", { name: "Notify me" }).click();

  const status = main.getByRole("status");
  await expect(status).toHaveText(GLUECRON_DOOR.notify.recorded);
  await expect(status.locator("[data-glyph='pass']")).toHaveCount(1);
  expect(notify.sent(), "one POST with the address and the door's topic").toEqual([{ email: EMAIL, topic: GLUECRON_NOTIFY_TOPIC }]);
  await expect(main.getByRole("button", { name: "Notify me" })).toBeDisabled();
  await expect(main.getByRole("alert")).toHaveCount(0);

  await expectDesignLaw(page, theme, `${GLUECRON_DOOR_PATH} recorded`);
  await saveScreen(page, testInfo, SPEC, "2-recorded");
});

test("a refused submit says nothing was stored, never raw JSON, and never 'recorded'", async ({ page }, testInfo) => {
  const { theme } = projectOf(testInfo);
  await mockSalesStatusPaused(page);
  // The route's own 503 shape, as /api/notify sends it when persistence is down.
  const notify = await stubNotify(page, 503, { ok: false, error: "could not save signup — please try again" });
  await gotoInTheme(page, GLUECRON_DOOR_PATH, theme);
  const main = page.locator(CONTENT);

  await page.getByLabel(GLUECRON_DOOR.notify.label).fill(EMAIL);
  await main.getByRole("button", { name: "Notify me" }).click();

  const alert = main.getByRole("alert");
  await expect(alert).toContainText("nothing was stored");
  await expect(alert.locator("[data-glyph='failed']")).toHaveCount(1);
  await expect(alert).not.toContainText("{");
  await expect(main.getByRole("status")).not.toContainText(GLUECRON_DOOR.notify.recorded);
  expect(notify.sent()).toHaveLength(1);
  // The visitor can try again: the field and the button are still live.
  await expect(main.getByRole("button", { name: "Notify me" })).toBeEnabled();

  await expectDesignLaw(page, theme, `${GLUECRON_DOOR_PATH} refused`);
  await saveScreen(page, testInfo, SPEC, "3-refused");
});

test("a 200 that does not say ok is not a success", async ({ page }, testInfo) => {
  const { theme } = projectOf(testInfo);
  await mockSalesStatusPaused(page);
  await stubNotify(page, 200, { ok: false });
  await gotoInTheme(page, GLUECRON_DOOR_PATH, theme);
  const main = page.locator(CONTENT);

  await page.getByLabel(GLUECRON_DOOR.notify.label).fill(EMAIL);
  await main.getByRole("button", { name: "Notify me" }).click();
  await expect(main.getByRole("alert")).toContainText("nothing was stored");
  await expect(main.getByRole("status")).not.toContainText(GLUECRON_DOOR.notify.recorded);
});

test("a 200 whose body is not JSON (a proxy page) is not a success", async ({ page }, testInfo) => {
  const { theme } = projectOf(testInfo);
  await mockSalesStatusPaused(page);
  await page.route("**/api/notify", (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "<html><body>Bad gateway</body></html>" }));
  await gotoInTheme(page, GLUECRON_DOOR_PATH, theme);
  const main = page.locator(CONTENT);

  await page.getByLabel(GLUECRON_DOOR.notify.label).fill(EMAIL);
  await main.getByRole("button", { name: "Notify me" }).click();
  await expect(main.getByRole("alert")).toContainText("nothing was stored");
  await expect(main.getByRole("alert")).not.toContainText("Bad gateway");
  await expect(main.getByRole("status")).not.toContainText(GLUECRON_DOOR.notify.recorded);
});

// PR #6496 review: before React hydrates, a native submit was a GET to this
// page with the address in the query string (proxy logs, history, Referer)
// and no outcome shown. With scripts off the page never hydrates, so this is
// the pre-hydration form held still: it must send nothing, keep the address
// out of every URL, and say why it cannot send. The control is the three
// hydrated submits above, which do send.
test.describe("before hydration", () => {
  test.use({ javaScriptEnabled: false });

  test("a submit before hydration sends nothing and never puts the address in a URL", async ({ page }) => {
    const urls: string[] = [];
    page.on("request", (req) => urls.push(req.url()));
    const res = await page.goto(GLUECRON_DOOR_PATH, { waitUntil: "domcontentloaded" });
    expect(res?.status() ?? 0).toBeLessThan(400);
    const main = page.locator(CONTENT);
    const field = page.getByLabel(GLUECRON_DOOR.notify.label);
    const button = main.getByRole("button", { name: "Notify me" });

    await expect(button, "the button cannot be pressed until the page can send").toBeDisabled();
    await expect(field, "the field has no name, so a native submit carries no address").not.toHaveAttribute("name");
    // Playwright's text matchers skip <noscript>; read the markup the browser was served.
    expect(await main.locator("noscript").innerHTML()).toContain("This form needs JavaScript. Nothing is sent without it.");

    await field.fill(EMAIL);
    await field.press("Enter");
    const navigatedWithQuery = await page
      .waitForURL((u) => u.search !== "", { timeout: 3_000, waitUntil: "commit" })
      .then(() => true, () => false);
    expect(navigatedWithQuery, `no submit navigation; landed on ${page.url()}`).toBe(false);
    expect(new URL(page.url()).search).toBe("");
    const leaked = urls.filter((u) => u.includes("door-e2e") || /[?&]email=/.test(u));
    expect(leaked, "no request URL carries the address").toEqual([]);
  });
});
