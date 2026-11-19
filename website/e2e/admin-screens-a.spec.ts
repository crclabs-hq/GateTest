import { test, expect as baseExpect, type Page, type Route } from "@playwright/test";
import { expectAmberOnlyOnFindings } from "./helpers/admin-colour-law";
import { CONTROL_SELECTOR, walkControlContrast, lowContrast, unmeasuredControls } from "./admin-contrast";

// Admin screens A (Overview tabs, Triage, Compliance, Watchdog) on the glossy
// kit. Every case answers the page's endpoints with payloads of the real shape
// (the Overview via the Overview spec's own model), signs in with a LOCAL test
// admin password only, and checks what a reader sees: the state word beside
// every mark, amber only on a finding, readable controls, no sideways scroll.

const expect = baseExpect.configure({ timeout: 15_000 });
test.describe.configure({ timeout: 180_000 });
test.use({ navigationTimeout: 120_000, actionTimeout: 30_000 });

const PASSWORD = process.env.GATETEST_ADMIN_PASSWORD;
test.beforeEach(() => {
  expect(PASSWORD, "GATETEST_ADMIN_PASSWORD is not set — start a local server with a test admin password and export the same value").toBeTruthy();
});

const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
] as const;

const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
async function signIn(page: Page) {
  const res = await page.request.post("/api/admin/auth", { data: { password: PASSWORD } });
  expect(res.status(), "local test admin sign-in").toBe(200);
}

const SNAPSHOT = {
  generatedAt: "2026-11-17T01:00:00.000Z",
  notCheckedReason: null as string | null,
  retention: { auditLogYears: 7, scansDays: 90 },
  encryption: { atRest: "managed_by_neon", inTransit: "tls_required" },
  controls: [
    { id: "CC6.1", framework: "SOC2", name: "Logical access controls", status: "in_place", evidence: "src/admin-auth.js" },
    { id: "CC7.2", framework: "SOC2", name: "Incident response runbook", status: "manual", evidence: "docs/incident.md" },
    { id: "CC9.2", framework: "BOTH", name: "Vendor risk review", status: "open", evidence: "not yet written" },
  ],
  audit: { totalEvents: 1840, last30Days: 412, last24Hours: 19, distinctActorsLast30Days: 3, countsNotCheckedReason: null as string | null, chainOk: true as boolean | null, chainBrokenAt: undefined as number | undefined, chainNotCheckedReason: null as string | null },
  adminAuth: { lockedAccountsNow: 0, failedAttemptsLast24Hours: 2, notCheckedReason: null as string | null },
  schemaPresent: { audit_log: true, admin_auth_attempts: true, customer_memory: false },
  schemaNotChecked: {} as Record<string, string>,
};

test.describe("Compliance", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
  });

  test("manual is a neutral ring, an open-item control is the found square, an intact chain is the blue mark; amber only on the finding", async ({ page }) => {
    await page.route("**/api/admin/compliance", (r) => json(r, SNAPSHOT));
    await page.goto("/admin/compliance");
    const rows = page.locator(".gt-cp-controls .gt-a-tbl tbody tr");
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0).locator("span[data-mark=pass]")).toContainText("In place");
    await expect(rows.nth(1).locator("span[data-mark=notrun]")).toContainText("Manual");
    await expect(rows.nth(1).locator("[data-mark=blocker]")).toHaveCount(0);
    await expect(rows.nth(2).locator("span[data-mark=blocker]")).toContainText("Open item");
    const manual = await rows.nth(1).locator(".gt-sev").evaluate((el) => getComputedStyle(el.querySelector(".gt-mk")!).color);
    const todo = await rows.nth(2).locator(".gt-sev").evaluate((el) => getComputedStyle(el.querySelector(".gt-mk")!).color);
    expect(manual, "manual is not amber").not.toBe(todo);
    await expect(page.getByText("Hash chain intact across the recent 200-row probe window")).toBeVisible();
    await expectAmberOnlyOnFindings(page.locator(".gt-cp"), "/admin/compliance");
  });

  test("a count whose query failed is Cannot tell with the reason, never a zero; a broken chain is a finding", async ({ page }) => {
    const snap = {
      ...SNAPSHOT,
      audit: { ...SNAPSHOT.audit, countsNotCheckedReason: "audit read denied", chainOk: false, chainBrokenAt: 17 },
      adminAuth: { ...SNAPSHOT.adminAuth, notCheckedReason: "lockout read denied" },
    };
    await page.route("**/api/admin/compliance", (r) => json(r, snap));
    await page.goto("/admin/compliance");
    const plate = page.locator(".gt-cp-plate");
    await expect(plate.locator(".gt-stat")).toHaveCount(4);
    for (const s of await plate.locator(".gt-stat").all()) {
      await expect(s).toHaveAttribute("data-state", "cannot-tell");
      await expect(s).toContainText("audit read denied");
      await expect(s.locator(".gt-stat-v")).toHaveText("Cannot tell");
    }
    await expect(page.locator(".gt-cp")).not.toContainText("1,840");
    await expect(page.getByText("Not checked — lockout read denied")).toBeVisible();
    await expect(page.locator(".gt-cp-chain")).toHaveAttribute("data-state", "fail");
    await expect(page.locator(".gt-cp-chain span[data-mark=blocker]")).toContainText("broken at id 17");
    await expectAmberOnlyOnFindings(page.locator(".gt-cp"), "/admin/compliance (found)");
  });

  test("nothing readable: the banner says Not checked and every table row says what was not read", async ({ page }) => {
    const snap = { ...SNAPSHOT, notCheckedReason: "DATABASE_URL is not set", controls: [] };
    await page.route("**/api/admin/compliance", (r) => json(r, snap));
    await page.goto("/admin/compliance");
    await expect(page.getByRole("alert").filter({ hasText: "Not checked" })).toContainText("DATABASE_URL is not set");
    await expect(page.locator(".gt-cp .gt-a-nr")).not.toHaveCount(0);
    await expect(page.locator(".gt-cp")).toContainText("The snapshot lists no controls, so none was checked.");
  });

  test("a failed read is a Not read banner, not an empty page", async ({ page }) => {
    await page.route("**/api/admin/compliance", (r) => json(r, { error: "forced" }, 500));
    await page.goto("/admin/compliance");
    const banner = page.locator(".gt-a-banner[role=alert]");
    await expect(banner).toContainText("Not read.");
    await expect(banner).toContainText("forced");
    await expect(banner).toHaveAttribute("data-state", "fail");
  });
});

const TRIAGE = {
  ok: true,
  triagedAt: "2026-11-17T01:00:00.000Z",
  durationMs: 41_200,
  inputs: { repoUrl: "r", liveUrl: "l", serverUrl: "s" },
  verdict: { layer: "server", confidence: "high", headline: "The server answers 5xx on every probe", rationale: "Source is clean.", recommendedNext: "Restart the web unit." },
  layers: {
    source: { ok: true, totalIssues: 3, failedModules: 1, topFindings: [{ module: "errorSwallow", severity: "warning", detail: "empty catch" }], modulesBrief: [{ name: "errorSwallow", status: "failed", issues: 3 }] },
    server: { ok: false, totalIssues: 0, failedModules: 0, topFindings: [], error: "HTTP 502 from the upstream" },
    browser: { ok: true, totalIssues: 1, failedModules: 0, topFindings: [] },
  },
  markdown: "## Triage",
};

test.describe("Triage", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
    await page.route("**/api/admin/fleet-intelligence", (r) => json(r, { generatedAt: "2026-11-17T01:00:00.000Z", scansAnalyzed: 0, signatures: [] }));
  });

  test("before a run the verdict lights no layer and says so; the copy buttons are off", async ({ page }) => {
    await page.goto("/admin/triage");
    const verdict = page.locator(".gt-tr-verdict");
    await expect(verdict.locator(".gt-a-pill")).toHaveCount(6);
    await expect(verdict.locator('.gt-a-pill[data-on="true"]')).toHaveCount(0);
    await expect(verdict).toContainText("Run a triage to get one layer");
    await expect(verdict.getByRole("button", { name: "Copy all findings" })).toBeDisabled();
    await expect(page.locator(".gt-tr-fleet")).toContainText("No fleet data yet");
    await expect(page.locator(".gt-tr-fleet [data-mark=pass]")).toHaveCount(0);
    expect(await page.evaluate(() => getComputedStyle(document.querySelector(".gt-tr-fleet")!).backgroundColor), "no flat light slab").not.toBe("rgb(255, 255, 255)");
  });

  test("a run lights the one layer; a layer that failed to run is the failed bar and its words; the fleet panel failing says so", async ({ page }) => {
    await page.route("**/api/admin/triage", (r) => json(r, TRIAGE));
    await page.unroute("**/api/admin/fleet-intelligence");
    await page.route("**/api/admin/fleet-intelligence", (r) => json(r, { error: "forced" }, 500));
    await page.goto("/admin/triage");
    await page.fill("#repoUrl", "https://github.com/o/r");
    await page.fill("#liveUrl", "https://example.com");
    await page.getByRole("button", { name: "Run Triage" }).click();
    const verdict = page.locator(".gt-tr-verdict");
    await expect(verdict.locator('.gt-a-pill[data-on="true"]')).toHaveText("server");
    await expect(verdict.locator(".gt-a-pill", { hasText: "high confidence" })).toBeVisible();
    await expect(verdict).toContainText("The server answers 5xx on every probe");
    await expect(page.locator('section[aria-label="server layer"] span[data-mark=failed]')).toContainText("Failed to run");
    // A layer that failed to run counted nothing: no zeros. A layer that ran clean prints its counts.
    await expect(page.locator('section[aria-label="server layer"]')).not.toContainText("0 issues");
    await expect(page.locator('section[aria-label="server layer"]')).not.toContainText("failed modules");
    await expect(page.locator('section[aria-label="server layer"]')).toContainText("HTTP 502 from the upstream");
    await expect(page.locator('section[aria-label="browser layer"]')).toContainText("1 issues");
    await expect(page.locator('section[aria-label="source layer"] span[data-mark=pass]')).toContainText("Ran");
    await expect(page.locator('section[aria-label="source layer"] span[data-mark=blocker]')).toContainText("errorSwallow");
    await expect(page.locator(".gt-tr-fleet [role=alert]")).toContainText("No number is shown because none was read");
    await expectAmberOnlyOnFindings(page.locator(".gt-tr"), "/admin/triage (run)");
  });

  test("a rejected triage is a failed banner with the server's words", async ({ page }) => {
    await page.route("**/api/admin/triage", (r) => json(r, { error: "x", message: "repo not reachable" }, 502));
    await page.goto("/admin/triage");
    await page.fill("#repoUrl", "https://github.com/o/r");
    await page.fill("#liveUrl", "https://example.com");
    await page.getByRole("button", { name: "Run Triage" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Triage did not complete" })).toContainText("repo not reachable");
    await expect(page.locator('.gt-tr-verdict .gt-a-pill[data-on="true"]')).toHaveCount(0);
  });
});

test.describe("Overview tabs", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
  });

  test("a WAI-ARIA tablist: arrows wrap, Home and End jump, only the selected tab is tabbable, the panel is labelled by its tab", async ({ page }) => {
    await page.goto("/admin");
    const tabs = page.getByRole("tab");
    const n = await tabs.count();
    expect(n).toBe(10);
    await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
    await expect(page.locator('[role=tab][tabindex="0"]')).toHaveCount(1);
    await tabs.first().focus();
    await page.keyboard.press("ArrowRight");
    await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(tabs.nth(1)).toBeFocused();
    await page.keyboard.press("End");
    await expect(tabs.nth(n - 1)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowRight");
    await expect(tabs.first(), "arrows wrap from the last to the first").toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowLeft");
    await expect(tabs.nth(n - 1), "and from the first to the last").toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Home");
    await expect(tabs.first()).toBeFocused();
    await page.keyboard.press("ArrowRight");
    const id = await tabs.nth(1).getAttribute("id");
    // aria-controls only on the selected tab, and it names a panel that exists; inactive tabs name nothing.
    await expect(tabs.nth(1)).toHaveAttribute("aria-controls", /gt-tabpanel-/);
    await expect(page.locator("[role=tab][aria-controls]")).toHaveCount(1);
    const controls = await tabs.nth(1).getAttribute("aria-controls");
    await expect(page.locator(`[id="${controls}"]`)).toHaveCount(1);
    await expect(page.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", id!);
    await page.keyboard.press("a"); // a letter is not a tablist key
    await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  });

  for (const vp of VIEWPORTS) {
    test(`@ ${vp.width}x${vp.height}: the tab strip scrolls inside itself, fades the side with more tabs, keeps a keyboard-chosen tab in view, and the page never scrolls sideways`, async ({ page }) => {
      await page.setViewportSize(vp);
      await page.goto("/admin");
      const wrap = page.locator(".gt-tabs-wrap");
      const strip = page.locator(".gt-tabs");
      await expect(wrap).toBeVisible();
      const m = () => strip.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, sl: el.scrollLeft }));
      const first = await m();
      expect(first.sw, "ten tabs do not fit at this width: the strip scrolls").toBeGreaterThan(first.cw);
      expect(await page.locator(".gt-tab").evaluateAll((els) => new Set(els.map((e) => Math.round(e.getBoundingClientRect().top))).size), "one row, never wrapped").toBe(1);
      await expect(wrap).toHaveAttribute("data-more-right", "true");
      await expect(wrap).not.toHaveAttribute("data-more-left", /.*/);
      const tabs = page.getByRole("tab");
      await tabs.first().focus();
      await page.keyboard.press("End");
      const last = tabs.last();
      await expect(last).toHaveAttribute("aria-selected", "true");
      await expect(wrap).toHaveAttribute("data-more-left", "true");
      await expect(wrap).not.toHaveAttribute("data-more-right", /.*/);
      await expect
        .poll(() =>
          last.evaluate((el) => {
            const r = el.getBoundingClientRect();
            const s = el.parentElement!.getBoundingClientRect();
            return r.left >= s.left - 1 && r.right <= s.right + 1;
          }),
          { message: "the tab chosen by keyboard is fully inside the strip" },
        )
        .toBe(true);
      expect((await m()).sl).toBeGreaterThan(0);
      // A middle tab reached by arrow key: its focus ring (2px outline + 2px offset) sits inside the
      // strip and clear of the 36px edge fade, not flush under it.
      await tabs.first().focus();
      await page.keyboard.press("Home");
      for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowRight");
      const mid = tabs.nth(6);
      await expect(mid).toBeFocused();
      await expect
        .poll(
          () =>
            mid.evaluate((el) => {
              const r = el.getBoundingClientRect();
              const strip = el.parentElement!;
              const s = strip.getBoundingClientRect();
              const ring = 4; // outline 2px + offset 2px
              const fade = 36;
              const fadeLeft = strip.scrollLeft > 1 ? fade : 0;
              const fadeRight = strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1 ? fade : 0;
              return r.left - ring >= s.left + fadeLeft - 1 && r.right + ring <= s.right - fadeRight + 1 && r.top - ring >= s.top - 1 && r.bottom + ring <= s.bottom + 1;
            }),
          { message: "a middle tab chosen by keyboard has its whole focus ring inside the strip and clear of the fade" },
        )
        .toBe(true);
      const spill = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(spill, "the page itself never scrolls sideways").toBeLessThanOrEqual(1);
    });
  }

  test("the headline gradient is on the page title and the Overview verdict sentence, nothing else", async ({ page }) => {
    await page.goto("/admin");
    await expect(page.locator("#gt-verdict-h")).toBeVisible();
    const clipped = await page.evaluate(() =>
      [...document.querySelectorAll(".gt-admin-root *")].filter((el) => getComputedStyle(el).backgroundClip === "text").map((el) => (el.matches(".gt-admin-page h1") ? "title" : el.matches(".gt-verdict-h > span") ? "verdict" : el.tagName + "." + (el as HTMLElement).className)),
    );
    expect(clipped, "the page title takes the gradient").toContain("title");
    expect(clipped.filter((c) => c !== "title" && c !== "verdict"), "no other element takes the gradient").toEqual([]);
  });

  test("the Watchdog tab: a failing repo is the found square with FAILING, a stale one a neutral ring with STALE, a passing one the blue circle", async ({ page }) => {
    const run = (conclusion: string) => ({ conclusion, status: "completed", created_at: new Date(Date.now() - 86_400_000).toISOString(), html_url: "https://example.test/run", head_branch: "main", name: "CI" });
    const repo = (id: number, name: string, ci: string, latestRun: unknown, ageDays: number | null) => ({ id, full_name: name, name, html_url: `https://example.test/${name}`, private: false, pushed_at: new Date().toISOString(), pushedAgeDays: 1, default_branch: "main", latestRun, latestRunAgeDays: ageDays, ciStatus: ci });
    await page.route("**/api/admin/repos", (r) => json(r, { repos: [repo(1, "acme/api", "failing", run("failure"), 1), repo(2, "acme/web", "passing", run("success"), 2), repo(3, "acme/old", "stale", null, null)] }));
    await page.goto("/admin?tab=watchdog");
    await page.getByRole("button", { name: /All repos/ }).click();
    const row = (ci: string) => page.locator(`.gt-wd-row[data-ci="${ci}"]`);
    await expect(row("failing").locator("span[data-mark=blocker]")).toContainText("FAILING");
    await expect(row("failing")).toHaveAttribute("data-state", "fail");
    await expect(row("passing").locator("span[data-mark=pass]")).toContainText("PASSING");
    await expect(row("stale").locator("span[data-mark=low]")).toContainText("STALE");
    await expect(row("stale")).not.toHaveAttribute("data-state", "fail");
    await expect(row("failing")).toContainText("(yesterday)");
    await expectAmberOnlyOnFindings(page.locator(".gt-wd"), "/admin?tab=watchdog");
  });
});

test.describe("contrast and overflow on the glossy kit", () => {
  for (const vp of VIEWPORTS) {
    test(`@ ${vp.width}x${vp.height}: Compliance and Triage controls readable, no sideways scroll`, async ({ page }) => {
      await page.setViewportSize(vp);
      await signIn(page);
      await page.route("**/api/admin/compliance", (r) => json(r, SNAPSHOT));
      await page.route("**/api/admin/triage", (r) => json(r, TRIAGE));
      await page.route("**/api/admin/fleet-intelligence", (r) => json(r, { generatedAt: "2026-11-17T01:00:00.000Z", scansAnalyzed: 2, signatures: [{ module_name: "errorSwallow", occurrences: 4, affected_repos: 2, total_issues: 9 }] }));
      for (const route of ["/admin/compliance", "/admin/triage"]) {
        await page.goto(route);
        if (route === "/admin/triage") {
          await page.fill("#repoUrl", "https://github.com/o/r");
          await page.fill("#liveUrl", "https://example.com");
          await page.getByRole("button", { name: "Run Triage" }).click();
          await expect(page.locator(".gt-tr-layers")).toBeVisible();
        } else {
          await expect(page.locator(".gt-a-tbl").first()).toBeVisible();
        }
        await page.evaluate(() => document.fonts.ready);
        const controls = await page.evaluate(walkControlContrast, CONTROL_SELECTOR);
        expect(controls.length, `${route}: anti-vacuity, controls measured`).toBeGreaterThan(route === "/admin/triage" ? 3 : 0);
        expect(lowContrast(route, controls)).toEqual([]);
        expect(unmeasuredControls(route, controls)).toEqual([]);
        const spill = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(spill, `${route}: the page scrolls sideways`).toBeLessThanOrEqual(1);
      }
    });
  }
});
