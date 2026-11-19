import { test, expect, type Page } from "@playwright/test";
import { TIERS } from "../app/lib/checkout-tiers";
import { TOTAL_MODULES } from "../app/lib/module-count";
import { SUPPORT_EMAIL } from "../app/lib/site-url";
import { appInstallUrl } from "../app/lib/github-app-permissions";
import { NAV_ACTIONS, scanAction } from "../app/components/site-nav";
import { scanErrorView } from "../app/lib/scan-error";
import { openMobileMenu } from "./helpers/onboarding";

// Rewritten 2026-10-07 for the onboarding matrix (website/playwright.config.ts,
// four projects): the old spec asserted a hero, an in-page #repo-url box and
// #features/#modules anchors the landing no longer has, so it failed on main
// before any project change. Copy and figures are imported from the data the
// page renders (tier table, module count, nav actions), never typed here.
//
// Re-pinned 2026-10-24: three pins had gone stale against main and failed in
// every project since (ledger watch-e2e-not-gated) — the header's scan action
// on "/" (an outline to #scan since onboarding PR 1, 2026-10-08), the scanner's
// invalid-URL copy (the client's own "Must be a github.com URL" went with
// onboarding PR 3, 2026-10-15; app/lib/scan-error.js "bad-url" renders) and og:url,
// which app/layout.tsx resolves against the CONFIGURED site URL, not the
// production default.

const isPhone = (page: Page) => (page.viewportSize()?.width ?? 1440) < 1024;

test.describe("Landing Page", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
  });

  test("loads with one top-level heading", async ({ page }) => {
    await expect(page).toHaveTitle(/GateTest/);
    await expect(page.locator("h1")).toHaveCount(1);
    await expect(page.locator("h1")).toBeVisible();
  });

  test("navbar renders with logo and a visible way to the scanner", async ({ page }) => {
    await expect(page.locator('header a[href="/"]').first()).toBeVisible();
    // The header's scan action is ONE definition (site-nav.ts scanAction):
    // on "/" it points at the hero's scan box, elsewhere at /playground.
    // Desktop: in the bar. Phone: inside the drawer.
    const scan = scanAction("/");
    if (isPhone(page)) await openMobileMenu(page);
    const action = page.locator(`header a[href="${scan.href}"]`).filter({ visible: true }).first();
    await expect(action).toBeVisible();
    await expect(action).toContainText(NAV_ACTIONS.primary.label);
    // Control: the action is not a dead link — on "/" its target is the scan box on the page.
    await expect(page.locator(scan.href.startsWith("#") ? scan.href : `main a[href="${scan.href}"]`).first()).toBeAttached();
  });

  // 2026-11-17 (glossy home page): this test asserted the pricing section and
  // the Quick and Full prices while the e2e server runs with sales paused (the
  // fail-closed default). That is the defect the sales pause exists to stop: a
  // paused production must show nothing paid. The page's pricing strip now sits
  // inside PaidOnly, so while paused it is absent. The open state is pinned
  // where it can be: tests/home-page-data.test.js (the strip is wrapped in
  // PaidOnly and takes every name and price from TIERS) and
  // tests/sales-pause.test.js; a server started with GATETEST_SALES_PAUSED=0
  // renders every tier from the table (screenshot in the PR).
  test("while sales are paused the page offers nothing paid: no pricing section, no tier name, no dollar amount", async ({ page }) => {
    // Control first: the page rendered, so an empty page cannot pass.
    await expect(page.getByLabel("Repository or website URL")).toBeVisible();
    await expect(page.locator("#pricing")).toHaveCount(0);
    const text = await page.locator("main").innerText();
    expect(text, "no price while sales are paused").not.toMatch(/\$\s?\d/);
    for (const tier of [TIERS.quick, TIERS.full, TIERS.scan_fix, TIERS.nuclear]) {
      expect(text, `${tier.name} is not offered while sales are paused`).not.toContain(tier.name);
    }
  });

  test("the hero offers the GitHub App install", async ({ page }) => {
    await expect(page.locator(`main a[href="${appInstallUrl()}"]`).first()).toBeVisible();
  });

  test("GitHub App setup link exists", async ({ page }) => {
    await expect(page.locator('a[href="/github/setup"]').first()).toBeAttached();
  });

  test("footer renders with legal links and the contact address", async ({ page }) => {
    const footer = page.getByRole("contentinfo");
    await footer.scrollIntoViewIfNeeded();
    await expect(footer).toBeVisible();
    await expect(footer.locator('a[href="/legal/privacy"]')).toBeVisible();
    await expect(footer.locator('a[href="/legal/terms"]')).toBeVisible();
    await expect(footer.locator(`a[href="mailto:${SUPPORT_EMAIL}"]`).first()).toBeVisible();
  });
});

test.describe("Scanner (/playground)", () => {
  test("rejects a URL that is not a GitHub repository", async ({ page }) => {
    await page.goto("/playground");
    await page.locator("#playground-repo-url").fill("https://example.com/repo");
    await page.locator("#playground-repo-url").press("Enter");
    // The page renders the scan-error view for a bad URL (app/lib/scan-error.js,
    // the one definition of that copy) in its own alert (by id: the router's
    // route announcer is a second role=alert on the page).
    await expect(page.locator('#playground-scan-error[role="alert"]')).toContainText(scanErrorView("bad-url").sentence);
  });
});

test.describe("Legal Pages", () => {
  test("terms of service loads", async ({ page }) => {
    await page.goto("/legal/terms");
    await expect(page).toHaveTitle(/Terms of Service/);
    await expect(page.getByRole("heading", { name: /Agreement to Terms/ })).toBeVisible();
  });

  test("privacy policy loads", async ({ page }) => {
    await page.goto("/legal/privacy");
    await expect(page).toHaveTitle(/Privacy Policy/);
    await expect(page.getByRole("heading", { name: /Who We Are/ })).toBeVisible();
  });
});

test.describe("SEO & Meta Tags", () => {
  test("meta description carries the generated module count", async ({ page }) => {
    await page.goto("/");
    const description = page.locator('meta[name="description"]');
    await expect(description).toHaveAttribute("content", new RegExp(`\\b${TOTAL_MODULES}\\b`));
  });

  test("has Open Graph tags", async ({ page, baseURL }) => {
    await page.goto("/");
    await expect(page.locator('meta[property="og:title"]')).toHaveAttribute("content", /GateTest/);
    // app/layout.tsx resolves openGraph.url "/" against metadataBase, the
    // CONFIGURED site URL (NEXT_PUBLIC_BASE_URL — the e2e env sets it to the
    // server's own address; production sets its domain). The pin is the
    // configured origin, whatever it is, never a typed domain.
    const ogUrl = await page.locator('meta[property="og:url"]').getAttribute("content");
    expect(ogUrl, "og:url is absolute").toMatch(/^https?:\/\/[^/]+/);
    expect(new URL(ogUrl ?? "").origin).toBe(new URL(baseURL ?? "").origin);
    await expect(page.locator('meta[property="og:type"]')).toHaveAttribute("content", "website");
  });

  test("has Twitter card tags", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator('meta[name="twitter:card"]')).toHaveAttribute("content", "summary_large_image");
  });
});

test.describe("GitHub Setup Page", () => {
  test("loads and shows install instructions", async ({ page }) => {
    await page.goto("/github/setup");
    await expect(page.getByRole("heading").first()).toBeVisible();
  });
});

test.describe("Admin Page", () => {
  test("shows login form when not authenticated", async ({ page }) => {
    await page.goto("/admin");
    await expect(page.getByRole("heading", { name: "Admin Access" })).toBeVisible();
  });
});

test.describe("Scan Status Page", () => {
  test("loads without crashing", async ({ page }) => {
    await page.goto("/scan/status");
    // Should load without errors (may show waiting state)
    await expect(page.locator("body")).toBeVisible();
  });
});
