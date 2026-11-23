/**
 * Onboarding PR 6: "Sign-in that keeps the scan you just ran"
 * (docs/onboarding-audit/05-synthesis.md §1 "Sign in" door, §3 "Sign in", §7).
 *
 * The journey, in white and black at 1440 and 390 (the four projects):
 * a free-scan result → "Save this scan" → /login headed "Save this scan" and
 * naming the scan → GitHub sign-in → back on the SAME result, saved, with the
 * avatar in the header → /api/dashboard lists the scan for that account.
 *
 * OAuth is mocked end to end: the browser half (github.com/login/oauth/
 * authorize) with page.route below, the server half and the database by
 * e2e/fixtures/upstream-fakes.cjs, which playwright.config.ts preloads into
 * the dev server. The result is a share token signed with the server's own
 * test secret, exactly as /api/playground/scan/stream signs one.
 *
 * Run: cd website && PLAYWRIGHT_PORT=3460 npx playwright test e2e/onboarding-signin-saves-the-scan.spec.ts --workers=1
 */
import crypto from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { E2E_SESSION_SECRET } from "./fixtures/e2e-env";
import { expectNoHorizontalScroll, expectTapTargets, gotoInTheme, openMobileMenu, projectOf, saveScreen, settle, TAP_TARGET_MIN } from "./helpers/onboarding";
import { expectNoBannedHues, expectNoLightSurfacesInBlack, expectWordBesideEveryGlyph } from "./helpers/design-law";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { signShare } = require("../app/lib/share-token") as { signShare: (r: unknown) => string | null };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { GITHUB_USER } = require("./fixtures/upstream-fakes.cjs") as { GITHUB_USER: { login: string; email: string } };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ERROR_COPY, UNAVAILABLE } = require("../app/lib/sign-in-providers") as { ERROR_COPY: Record<string, string>; UNAVAILABLE: { id: string; label: string; note: string }[] };

// The git host's sign-in row: its label and reason come from the one home, app/lib/sign-in-providers.js.
const GIT_HOST_ROW = UNAVAILABLE.find((u) => u.id === "gluecron")!;

const SPEC = "onboarding-signin-saves-the-scan";

/** A result shaped like the one the playground stream signs, with a fresh scan id. */
function signedResult(): { scanId: string; token: string; repo: string } {
  process.env.SESSION_SECRET = E2E_SESSION_SECRET; // the share key the server derives too
  delete process.env.GATETEST_SHARE_SIGNING_KEY;
  const scanId = `scn_${crypto.randomBytes(9).toString("hex")}`;
  const repo = "https://github.com/expressjs/express";
  const scannedAt = new Date().toISOString();
  const result = {
    status: "complete", repo_url: repo, tier: "quick",
    modules: [
      { name: "syntax", status: "passed", checks: 40, issues: 0, duration: 120 },
      { name: "secrets", status: "passed", checks: 40, issues: 0, duration: 90 },
    ],
    totalModules: 122, freeModules: 4, totalIssues: 0, duration: 210,
    healthScore: 100, grade: "A", gradeColor: "#111827",
    blockingCount: 0, warningCount: 0, infoCount: 0, countLabel: "0 blocking · 0 warnings",
    gradeSummary: "0 blocking, 0 warnings in 40 of 40 files",
    scanId, scannedAt, commitSha: "a1b2c3d", branch: "master",
    resultHeader: `expressjs/express @ a1b2c3d · ${scannedAt} · report ${scanId}`,
    scopeLabel: "40 of 40 source files read",
    coverage: { filesAnalysed: 40, filesInRepo: 40, source: "archive", truncated: false, engineMs: 210, fetchMs: 300, wallMs: 600, scanned: 40, total: 40, partial: false },
    topFindings: [], upgradeNote: "This is 2 of 122 modules.",
  };
  const token = signShare(result);
  if (!token) throw new Error("no share token: the spec could not sign the fixture result");
  return { scanId, token, repo };
}

/**
 * The browser half of GitHub OAuth. Playwright cannot route the authorize
 * page itself (it is the target of a redirect, and only the first request
 * of a redirect chain is routable), so the real /api/auth/github runs via
 * route.fetch (its state and next cookies land in this context), and its
 * redirect to github.com is answered with the redirect GitHub would send
 * back: our callback with that state. github.com is never contacted.
 */
async function mockGitHubAuthorize(page: Page, baseURL: string, opts: { breakState?: boolean } = {}) {
  await page.route(/\/api\/auth\/github(\?|$)/, async (route) => {
    const real = await route.fetch({ maxRedirects: 0 });
    const location = real.headers()["location"] || "";
    expect(location, "the initiate route sends the browser to GitHub's consent page").toMatch(/^https:\/\/github\.com\/login\/oauth\/authorize\?/);
    expect(new URL(location).searchParams.get("client_id")).toBe("e2e-github-client-id");
    const state = new URL(location).searchParams.get("state") || "";
    const back = `${baseURL}/api/auth/callback?code=e2e-code&state=${opts.breakState ? "not-the-state" : encodeURIComponent(state)}`;
    await route.fulfill({ status: 302, headers: { location: back } });
  });
}

const loginCard = (page: Page) => page.locator("h1").locator("xpath=..");

// `next dev` compiles each route on first request (login, the callback, the
// dashboard API); on a loaded machine one journey can take minutes cold.
test.describe.configure({ timeout: 480_000 });
// What a page fetches after it loads (share verification, the saved check)
// gets the same allowance: a slow answer is not a wrong one.
const settled = expect.configure({ timeout: 90_000 });

test.beforeEach(async ({ request }) => {
  // The server must be the fixture server (playwright.config.ts webServer.env):
  // GitHub configured, everything else answered locally. Fail, never skip.
  const providers = await (await request.get("/api/auth/providers")).json();
  expect(providers, "start the dev server with e2e/fixtures/e2e-env.ts (GitHub sign-in must be configured)").toMatchObject({ github: true, gitlab: false, gluecron: false });
});

test("Save this scan, sign in, land back on the same result; the dashboard holds it", async ({ page, baseURL }, testInfo) => {
  const { theme, width } = projectOf(testInfo);
  const { scanId, token, repo } = signedResult();
  await mockGitHubAuthorize(page, baseURL!);

  // 1. The result.
  await gotoInTheme(page, `/playground?s=${token}`, theme);
  await settled(page.getByText(`report ${scanId}`)).toBeVisible();
  const save = page.locator("[data-save-state='idle']");
  await settled(save.getByRole("button", { name: "Save this scan" })).toBeVisible();
  await expectNoBannedHues(save, "save control");
  await expectWordBesideEveryGlyph(save, "save control");
  if (theme === "black") await expectNoLightSurfacesInBlack(save, "save control");
  await expectNoHorizontalScroll(page, "result");
  await saveScreen(page, testInfo, SPEC, "1-result");

  // 2. Save → /login, headed for this scan, carrying next back to it.
  await save.getByRole("button", { name: "Save this scan" }).click();
  await page.waitForURL(/\/login\?/, { waitUntil: "domcontentloaded" });
  expect(new URL(page.url()).searchParams.get("next")).toBe(`/playground?saved=${scanId}`);
  await settle(page);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Save this scan");
  await expect(page.getByTestId("sign-in-sentence")).toHaveText(`Signing in creates your account. Scan ${scanId} comes with you.`);
  await expect(page.getByText(/no separate sign-up/i)).toHaveCount(0);
  await expect(page.getByText(/GitLab/)).toHaveCount(0);

<<<<<<< Updated upstream
  // The git host (Merjax): listed, unavailable, with its reason; not a link, not focusable.
  const glue = page.locator("[data-state='unavailable']").filter({ hasText: GIT_HOST_ROW.label });
  await expect(glue).toContainText(`${GIT_HOST_ROW.label}: not available`);
  await expect(glue).toContainText(GIT_HOST_ROW.note);
=======
  // Gluecron: listed, unavailable, with its reason; not a link, not focusable.
  const glue = page.locator("[data-state='unavailable']").filter({ hasText: "Gluecron" });
  await expect(glue).toContainText("Merjax: not available");
  await expect(glue).toContainText("Merjax sign-in is not switched on yet.");
>>>>>>> Stashed changes
  await expect(glue.locator("a, button, [tabindex]")).toHaveCount(0);
  const focusLandsOnGitHostRow = await glue.evaluate((row) => {
    const focusable = Array.from(document.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea, [tabindex]"));
    return focusable.some((f) => row.contains(f) && f.tabIndex >= 0);
  });
  expect(focusLandsOnGitHostRow, "the git host row holds a focusable element").toBe(false);

  const card = loginCard(page);
  await expectNoBannedHues(card, "/login card");
  await expectWordBesideEveryGlyph(card, "/login card");
  if (theme === "black") await expectNoLightSurfacesInBlack(card, "/login card");
  await expectTapTargets(page, TAP_TARGET_MIN.wcag, "/login");
  await expectNoHorizontalScroll(page, "/login");
  await saveScreen(page, testInfo, SPEC, "2-login");

  // 3. Sign in with GitHub (mocked) → back on the same result, saved.
  await page.getByRole("link", { name: "Sign in with GitHub" }).click();
  await page.waitForURL(new RegExp(`/playground\\?saved=${scanId}$`), { waitUntil: "domcontentloaded" });
  await settle(page);
  await settled(page.getByText(`report ${scanId}`)).toBeVisible();
  const saved = page.locator("[data-save-state='saved']");
  await settled(saved).toContainText("Saved to your dashboard");
  await expectNoBannedHues(saved, "saved state");
  await expectWordBesideEveryGlyph(saved, "saved state");
  if (theme === "black") await expectNoLightSurfacesInBlack(saved, "saved state");
  const cookieNames = (await page.context().cookies()).map((c) => c.name);
  expect(cookieNames, "the claim cookie is removed after sign-in, not left empty").not.toContain("gatetest_claim");

  // 4. The header shows the signed-in account, not "Sign in".
  if (width === 1440) {
    // Desktop: the monogram is an account menu (AccountLink.tsx AccountMenu), not a link.
    const accountMenuButton = page.getByRole("banner").getByRole("button", { name: `Signed in as ${GITHUB_USER.login}. Open the account menu`, exact: true });
    await expect(accountMenuButton).toBeVisible();
    await accountMenuButton.click();
    await expect(page.getByRole("menuitem", { name: "Dashboard", exact: true })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Dashboard", exact: true })).toHaveAttribute("href", "/dashboard");
  } else {
    // Phone: the drawer keeps the direct dashboard link.
    const accountName = `Signed in as ${GITHUB_USER.login}. Open your dashboard`;
    const drawer = await openMobileMenu(page);
    await expect(drawer.getByRole("link", { name: accountName })).toBeVisible();
    await expect(drawer.getByRole("link", { name: "Sign in", exact: true })).toHaveCount(0);
  }
  await saveScreen(page, testInfo, SPEC, "3-saved");

  // 5. The dashboard API lists it for this account, as a free scan. The
  // request carries the Origin a same-origin browser fetch sends (the
  // dashboard page's own POST does): since bd1c1b60 every cookie-authenticated
  // mutating route refuses a POST without it (403 cross_origin).
  const res = await page.request.post("/api/dashboard", { headers: { origin: new URL(baseURL!).origin } });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { scans: Array<{ id: string; repo_url: string; tier: string; status: string }> };
  const row = body.scans.find((s) => s.id.startsWith(`claim_${scanId}_`));
  expect(row, `dashboard rows: ${body.scans.map((s) => s.id).join(", ")}`).toBeTruthy();
  expect(row).toMatchObject({ repo_url: repo, tier: "free", status: "completed" });
});

test("a failed sign-in is an alert on /login and keeps next back to the result", async ({ page, baseURL }, testInfo) => {
  const { theme } = projectOf(testInfo);
  const { scanId, token } = signedResult();
  await mockGitHubAuthorize(page, baseURL!, { breakState: true });

  await gotoInTheme(page, `/playground?s=${token}`, theme);
  await page.getByRole("button", { name: "Save this scan" }).click();
  await page.waitForURL(/\/login\?/, { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "Sign in with GitHub" }).click();
  await page.waitForURL(/\/login\?error=invalid_state/, { waitUntil: "domcontentloaded" });
  await settle(page);

  const url = new URL(page.url());
  expect(url.searchParams.get("next"), "the failure kept next").toBe(`/playground?saved=${scanId}`);
  // In the card: Next's own route announcer is also role=alert, and empty.
  // AuthMessage (components/SignInParts.tsx) puts the word "Error" beside its glyph, then the copy.
  await expect(loginCard(page).getByRole("alert")).toHaveText(`Error${ERROR_COPY.invalid_state}`);
  // Trying again still lands back on the result, and the scan still comes along.
  await expect(page.getByRole("link", { name: "Sign in with GitHub" })).toHaveAttribute(
    "href", `/api/auth/github?next=${encodeURIComponent(`/playground?saved=${scanId}`)}`);
  await expect(page.getByTestId("sign-in-sentence")).toContainText(`Scan ${scanId} comes with you.`);
  const card = loginCard(page);
  await expectNoBannedHues(card, "/login error");
  if (theme === "black") await expectNoLightSurfacesInBlack(card, "/login error");
  await expectNoHorizontalScroll(page, "/login error");
  await saveScreen(page, testInfo, SPEC, "4-login-error");
});

test("Create an account says the same one sentence, never 'no separate sign-up', and lists the git host (Merjax) as unavailable", async ({ page }, testInfo) => {
  const { theme } = projectOf(testInfo);
  const { scanId, token } = signedResult();
  await gotoInTheme(page, `/playground?s=${token}`, theme);
  await page.getByRole("button", { name: "Save this scan" }).click();
  await page.waitForURL(/\/login\?/, { waitUntil: "domcontentloaded" });

  await page.goto(`/login/password/register?next=${encodeURIComponent(`/playground?saved=${scanId}`)}`);
  await settle(page);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Create an account");
  await expect(page.getByTestId("sign-in-sentence")).toHaveText(`Signing in creates your account. Scan ${scanId} comes with you.`);
  await expect(page.getByText(/no separate sign-up/i)).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Sign in with GitHub instead/ })).toBeVisible();
<<<<<<< Updated upstream
  const glue = page.locator("[data-state='unavailable']").filter({ hasText: GIT_HOST_ROW.label });
  await expect(glue).toContainText(GIT_HOST_ROW.note);
=======
  const glue = page.locator("[data-state='unavailable']").filter({ hasText: "Gluecron" });
  await expect(glue).toContainText("Merjax sign-in is not switched on yet.");
>>>>>>> Stashed changes
  await expect(glue.locator("a, button, [tabindex]")).toHaveCount(0);
  const card = loginCard(page);
  await expectNoBannedHues(card, "register card");
  await expectWordBesideEveryGlyph(card, "register card");
  if (theme === "black") await expectNoLightSurfacesInBlack(card, "register card");
  await expectNoHorizontalScroll(page, "register");
  await saveScreen(page, testInfo, SPEC, "5-register");
});
