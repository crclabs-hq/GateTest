import { test, expect as baseExpect, type Page, type Locator } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import * as M from "../app/lib/admin-overview-model";
import { buildNextActions } from "../app/lib/admin-next-actions";
import { STUCK_RUNNING_MINUTES } from "../app/lib/scan-queue-store";
import { deadHrefs, expectNoBannedHues, expectNone, hrefsIn } from "./helpers/design-law";
import { CONTROL_SELECTOR, walkControlContrast, lowContrast, unmeasuredControls } from "./admin-contrast";

// Admin PR #3 — "Overview honest, rule zero, Next actions"
// (docs/admin-audit/05-synthesis.md §6, proof 3):
//   500 → Failed with endpoint; DB unset → cannot tell, no zero; no worker
//   activity → "Cannot tell whether the gate is running", no ●; AI key unset
//   → Next action links /admin/secrets/AI_API_KEY.
//
// The Overview reads ONE endpoint. Each case answers it with a payload built
// by the SAME model the server uses (lib/admin-overview-model.ts, lib/admin-
// next-actions.ts), so a fixture cannot drift from what the server can say.
// One case reads the live endpoint unanswered and checks the page against it.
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

const SCREENS = path.join(__dirname, "__screens__", "admin-overview");
const ENDPOINT = "**/api/admin/overview";
const THEMES = [
  { name: "white", stored: "light" },
  { name: "black", stored: "dark" },
] as const;
const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
] as const;

// ── fixtures, built by the server's own model ─────────────────────────────
const NOW = Date.now();
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();
const INGRESS = { gitHubApp: true, gluecron: true };
const CATALOGUE: M.CatalogueEntry[] = [
  { name: "ANTHROPIC_API_KEY", id: "AI_API_KEY", tier: "required", why: "AI review, auto-fix, and the watch cron all throw without it" },
  { name: "DATABASE_URL", id: "DATABASE_URL", tier: "required", why: "no scan results persist" },
  { name: "RESEND_API_KEY", id: "RESEND_API_KEY", tier: "important", why: "API-key emails can't send" },
  { name: "CRON_SECRET", id: "CRON_SECRET", tier: "important", why: "background cron jobs exit early" },
];
const secrets = (unset: string[] = []) => M.secretsFromCatalogue(CATALOGUE, (n) => (unset.includes(n) ? "missing" : "set"));
const liveQueue = (over: Partial<M.QueueFacts> = {}): M.QueueFacts => ({
  lastActivityAt: ago(240),
  lastDeliveryAt: ago(900),
  waiting: 0,
  running: 0,
  oldestWaitingSeconds: null,
  oldestRunningSeconds: null,
  doneInWindow: 41,
  deadInWindow: 0,
  ...over,
});
/** The server's call: the queue store's own stuck threshold, never a second number. */
const worker = (q: M.QueueFacts) => M.classifyWorker(q, NOW, STUCK_RUNNING_MINUTES * 60);
const DB_UNSET = M.cannotTellRead<never>(
  "DATABASE_URL is not set — this deployment has no scan store to read",
  "Set DATABASE_URL; the first read after that decides it.",
  { verb: "Set DATABASE_URL", href: "/admin/secrets/DATABASE_URL" },
);

function panels(over: Partial<M.OverviewPanels> = {}, unset: string[] = []): M.OverviewPanels {
  const s = secrets(unset);
  const q = liveQueue();
  return {
    readiness: M.okRead(M.readinessFromSecrets(s)),
    queue: M.okRead(q),
    worker: worker(q),
    deliveries: M.classifyDeliveries(q.lastDeliveryAt, INGRESS, NOW),
    scans: M.okRead({ today: 7, thisWeek: 84, totalScans: 1312, completedScans: 1240, billedUsd: 18_455, avgScore: 82, totalCustomers: 37 }),
    integrations: M.okRead({
      gitHubAppConfigured: true,
      gluecronConfigured: true,
      marketplace: M.classifyListener({ activeInstalls: 3, lastEventAt: ago(34 * 86400) }, NOW),
      tallrig: M.okRead({ lastEventType: "deploy.succeeded", lastEventAt: ago(5400) }),
    }),
    secrets: M.okRead(s),
    ...over,
  };
}
const facts = (p: M.OverviewPanels): M.OverviewFacts => ({ generatedAt: new Date(NOW).toISOString(), windowHours: 24, panels: p, actions: buildNextActions(p) });

async function answer(page: Page, body: unknown, status = 200, requestId = "req_e2e_overview") {
  await page.route(ENDPOINT, (r) =>
    r.fulfill({ status, contentType: "application/json", headers: { "x-request-id": requestId }, body: typeof body === "string" ? body : JSON.stringify(body) }),
  );
}
async function signIn(page: Page) {
  const res = await page.request.post("/api/admin/auth", { data: { password: PASSWORD } });
  expect(res.status(), "local test admin sign-in").toBe(200);
}

const verdict = (page: Page) => page.locator("section.gt-verdict");
const headline = (page: Page) => page.locator("#gt-verdict-h");
const panel = (page: Page, title: string): Locator => page.locator("section.gt-panel", { has: page.getByRole("heading", { name: title, exact: true }) });
const cell = (page: Page, word: string): Locator => page.locator(".gt-ov-ready .gt-stat", { has: page.locator(".gt-stat-l", { hasText: word }) });

test.describe("proof 3: the Overview never shows more than it read", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize(VIEWPORTS[0]);
    await signIn(page);
  });

  test("500 → Failed with endpoint: headline, evidence line, no number, no pass mark", async ({ page }) => {
    await answer(page, '{"error":"forced by admin-overview.spec"}', 500, "req_e2e_ov500");
    await page.goto("/admin");
    await expect(headline(page)).toHaveText("Cannot confirm the gate");
    const fail = page.locator(".gt-ov > .gt-fail");
    await expect(fail).toContainText("Failed — could not read the Overview");
    await expect(fail).toContainText("forced by admin-overview.spec. No number is shown because none was read.");
    await expect(fail).toContainText("GET /api/admin/overview → 500 · request id req_e2e_ov500");
    await expect(fail.getByRole("button", { name: "Retry" })).toBeVisible();
    for (const t of ["Scans", "Integrations", "Secrets"]) await expect(panel(page, t)).toHaveAttribute("data-state", "failed");
    await expect(page.locator(".gt-ov [data-mark=pass]")).toHaveCount(0);
    await expect(page.locator(".gt-ov .gt-ov-big, .gt-ov .gt-nx")).toHaveCount(0);
  });

  test("DB unset → cannot tell with the action that decides it, and no zero", async ({ page }) => {
    await answer(page, facts(panels({ queue: DB_UNSET, worker: DB_UNSET, deliveries: DB_UNSET, scans: DB_UNSET })));
    await page.goto("/admin");
    await expect(headline(page)).toHaveText("Cannot tell whether the gate is running — DATABASE_URL is not set — this deployment has no scan store to read");
    const scans = panel(page, "Scans");
    await expect(scans).toHaveAttribute("data-state", "cannot-tell");
    await expect(scans.locator(".gt-cannot")).toContainText("Cannot tell — DATABASE_URL is not set");
    await expect(scans.getByRole("link", { name: "Set DATABASE_URL" })).toHaveAttribute("href", "/admin/secrets/DATABASE_URL");
    await expect(scans.locator(".gt-ov-big")).toHaveCount(0);
    expect((await scans.locator(".gt-panel-b").innerText()).replace(/\s+/g, " ")).not.toMatch(/(^|[^\d.])0([^\d.]|$)|\$0/);
    for (const w of ["Worker", "Queue", "Git-host deliveries"]) {
      await expect(cell(page, w), w).toHaveAttribute("data-state", "cannot-tell");
      await expect(cell(page, w).locator(".gt-stat-v")).toHaveText("Cannot tell");
    }
    await expect(page.locator(".gt-nx > li").first().getByRole("link")).toHaveAttribute("href", "/admin/secrets/DATABASE_URL");
  });

  test("no worker activity → \"Cannot tell whether the gate is running\", and no ●", async ({ page }) => {
    const q = liveQueue({ lastActivityAt: null });
    await answer(page, facts(panels({ queue: M.okRead(q), worker: worker(q) })));
    await page.goto("/admin");
    await expect(headline(page)).toHaveText("Cannot tell whether the gate is running — no scan has ever been claimed on this database");
    await expect(verdict(page)).toHaveAttribute("data-verdict", "cannot-tell");
    await expect(verdict(page).locator("[data-mark=pass]")).toHaveCount(0);
    await expect(verdict(page).locator("[data-mark=notrun]")).toHaveCount(1);
    await expect(cell(page, "Worker")).toHaveAttribute("data-state", "cannot-tell");
    await expect(cell(page, "Worker").locator("[data-mark=pass]")).toHaveCount(0);
    await expect(page.locator(".gt-nx > li").first()).toHaveAttribute("data-gate-path", "true");
    await expect(page.locator(".gt-nx > li").first()).toContainText("Cannot tell whether the worker is running");
  });

  test("AI key unset → Next action links /admin/secrets/AI_API_KEY; key 1 opens that secret", async ({ page }) => {
    await answer(page, facts(panels({}, ["ANTHROPIC_API_KEY"])));
    await page.goto("/admin");
    const action = page.locator('.gt-nx > li[data-action="secret:AI_API_KEY"]');
    await expect(action).toContainText("AI_API_KEY missing");
    await expect(action.locator("[data-mark=blocker]")).toHaveCount(1);
    await expect(action.getByRole("link", { name: /Set secret/ })).toHaveAttribute("href", "/admin/secrets/AI_API_KEY");
    await expect(cell(page, "Required secrets")).toContainText("Not ready");
    await expect(cell(page, "Required secrets")).toContainText("AI_API_KEY missing");
    await expect(page.locator(".gt-ov")).not.toContainText("ANTHROPIC");
    await page.locator("body").press("1");
    await expect(page).toHaveURL(/\/admin\/secrets\/AI_API_KEY$/);
    await expect(page.locator('[data-secret-focus="AI_API_KEY"]')).toContainText("Showing AI_API_KEY");
    await expect(page.locator("tr.gs-row[data-focused]")).toHaveCount(1);
    await expect(page.locator("tr.gs-row[data-focused]")).toBeFocused();
  });

  test("everything read → \"Gate held\" with the one pass mark; the stats bar is gone", async ({ page }) => {
    const p = panels();
    p.integrations = M.okRead({ ...(p.integrations as { value: M.IntegrationFacts }).value, marketplace: M.okRead({ activeInstalls: 3, lastEventAt: ago(86400) }) });
    await answer(page, facts(p));
    await page.goto("/admin");
    await expect(headline(page)).toHaveText("Gate held");
    await expect(verdict(page).locator("[data-mark=pass]")).toHaveCount(1);
    await expect(page.locator(".gt-nx-none")).toContainText("Nothing to do");
    await expect(page.getByText("Total Scans", { exact: true })).toHaveCount(0);
    await expect(panel(page, "Scans")).toContainText("Billed (scans)");
    await expect(panel(page, "Scans")).not.toContainText("Revenue");
  });

  // Review of Gluecron #6490, probe cases A–C: each of these read "● Gate held".
  const integrationsWith = (marketplace: M.IntegrationFacts["marketplace"], tallrig?: M.IntegrationFacts["tallrig"]) =>
    M.okRead<M.IntegrationFacts>({
      gitHubAppConfigured: true,
      gluecronConfigured: true,
      marketplace,
      tallrig: tallrig ?? M.okRead({ lastEventType: "deploy.succeeded", lastEventAt: ago(5400) }),
    });

  test("an Integrations sub-read failed → no pass mark, a partial verdict, and the panel chrome says Failed", async ({ page }) => {
    await answer(page, facts(panels({ integrations: integrationsWith(M.failedRead("marketplace_purchases query failed: boom"), M.failedRead("the Tallrig event ledger could not be read: EACCES")) })));
    await page.goto("/admin");
    await expect(headline(page)).toHaveText("Gate running");
    await expect(verdict(page).locator("[data-mark=pass]")).toHaveCount(0);
    await expect(verdict(page)).toContainText("Partial verdict: 1 panel is not ok (Integrations).");
    const integrations = panel(page, "Integrations");
    await expect(integrations).toHaveAttribute("data-state", "failed");
    await expect(integrations.locator(".gt-read-stamp")).toContainText("Failed");
    await expect(integrations.locator(".gt-read-stamp")).not.toContainText("Read ");
    await expect(integrations.locator(".gt-fail")).toContainText("Marketplace webhook read failed — marketplace_purchases query failed: boom");
    // What did read is still shown, labelled as parts, beneath the state.
    await expect(integrations.locator(".gt-partread")).toContainText("GitHub App");
    await expect(integrations.locator("[data-mark=pass]")).toHaveCount(0);
  });

  test("a listener that has never had an event → Integrations cannot tell, and no pass mark", async ({ page }) => {
    await answer(page, facts(panels({ integrations: integrationsWith(M.classifyListener({ activeInstalls: 0, lastEventAt: null }, NOW)) })));
    await page.goto("/admin");
    await expect(headline(page)).toHaveText("Gate running");
    await expect(verdict(page).locator("[data-mark=pass]")).toHaveCount(0);
    await expect(panel(page, "Integrations")).toHaveAttribute("data-state", "cannot-tell");
    await expect(panel(page, "Integrations").locator(".gt-cannot")).toContainText("Marketplace webhook: no event has ever arrived");
  });

  test("a worker that died mid-job (a running row held 3 h, 40 waiting) → \"Gate is not running\"", async ({ page }) => {
    const p = panels();
    p.integrations = integrationsWith(M.okRead({ activeInstalls: 3, lastEventAt: ago(86400) }));
    const q = liveQueue({ lastActivityAt: ago(3 * 3600), waiting: 40, running: 1, oldestWaitingSeconds: 3 * 3600 - 60, oldestRunningSeconds: 3 * 3600 });
    p.queue = M.okRead(q);
    p.worker = worker(q);
    await answer(page, facts(p));
    await page.goto("/admin");
    await expect(headline(page)).toHaveText("Gate is not running");
    await expect(verdict(page).locator("[data-mark=blocker]")).toHaveCount(1);
    await expect(verdict(page).locator("[data-mark=pass]")).toHaveCount(0);
    await expect(page.locator(".gt-nx > li").first()).toContainText("held in running for 180 min");
  });

  test("a 200 that is not an Overview payload is failed, never a blank page", async ({ page }) => {
    await answer(page, { ok: true, hello: "world" });
    await page.goto("/admin");
    await expect(headline(page)).toHaveText("Cannot confirm the gate");
    await expect(page.locator(".gt-ov > .gt-fail")).toContainText("The response was not an Overview payload");
  });

  test("the live endpoint, unanswered: the page shows exactly the states the server read", async ({ page }) => {
    const res = await page.request.get("/api/admin/overview");
    expect(res.status()).toBe(200);
    expect(res.headers()["x-request-id"]).toMatch(/^ov_/);
    const live = (await res.json()) as M.OverviewFacts;
    expect(M.isOverviewFacts(live)).toBe(true);
    await page.goto("/admin");
    await expect(headline(page)).not.toHaveText(/Loading/);
    for (const [title, key] of [["Scans", "scans"], ["Integrations", "integrations"], ["Secrets", "secrets"]] as const) {
      await expect(panel(page, title), title).toHaveAttribute("data-state", M.panelState(live.panels, key));
    }
    if (live.panels.scans.state !== "ok") await expect(panel(page, "Scans").locator(".gt-ov-big")).toHaveCount(0);
    const anyNotOk = M.PANEL_KEYS.some((k) => M.panelState(live.panels, k) !== "ok");
    if (anyNotOk) await expect(verdict(page).locator("[data-mark=pass]")).toHaveCount(0);
    test.info().annotations.push({ type: "live verdict", description: (await headline(page).innerText()).trim() });
  });
});

test.describe("proof 3: White and Black, desktop and phone", () => {
  for (const vp of VIEWPORTS) {
    for (const theme of THEMES) {
      test(`${theme.name} @ ${vp.width}x${vp.height}: no warm hue, readable controls, live links, no overflow`, async ({ page }) => {
        await page.setViewportSize(vp);
        await page.addInitScript((stored) => localStorage.setItem("gatetest-admin-theme", stored), theme.stored);
        await signIn(page);
        const q = liveQueue({ lastActivityAt: ago(26 * 3600), lastDeliveryAt: ago(26 * 3600) });
        await answer(page, facts(panels({ queue: M.okRead(q), worker: worker(q), deliveries: M.classifyDeliveries(q.lastDeliveryAt, INGRESS, NOW) }, ["ANTHROPIC_API_KEY", "RESEND_API_KEY"])));
        await page.goto("/admin");
        await page.evaluate(() => document.fonts.ready);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme.stored);
        await expect(headline(page)).toContainText("Cannot tell whether the gate is running");

        const ov = page.locator(".gt-ov");
        await expectNoBannedHues(ov, `/admin overview (${theme.name})`);
        const controls = await page.evaluate(walkControlContrast, CONTROL_SELECTOR);
        expect(controls.length, "anti-vacuity: controls measured").toBeGreaterThan(3);
        expect(lowContrast("/admin", controls)).toEqual([]);
        expect(unmeasuredControls("/admin", controls)).toEqual([]);

        // Every number and action links somewhere that answers.
        const hrefs = await hrefsIn(page, ".gt-ov");
        expect(hrefs.length, "anti-vacuity: the Overview links").toBeGreaterThan(5);
        expectNone(await deadHrefs(page, hrefs, { knownExternal: [], knownDead: [] }), "dead links on the Overview");

        // The shell has no phone layout until PR #4: its fixed 240 px rail leaves
        // the page 54 px at 390, where nothing can lay out. Record that, then set
        // the rail aside (what PR 4's drawer does) and judge the Overview's OWN
        // layout at a true phone width.
        const shellOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        test.info().annotations.push({ type: "shell-overflow-px (PR #4)", description: String(shellOverflow) });
        if (vp.width < 768) {
          await page.addStyleTag({ content: ".gt-admin-sidebar { display: none !important; }" });
          expect(await page.locator(".gt-ov").evaluate((el) => el.clientWidth), "the Overview gets a phone-width column").toBeGreaterThan(280);
        }
        const spills = await page.evaluate(() => {
          const out: string[] = [];
          const root = document.querySelector(".gt-ov")!;
          const box = root.getBoundingClientRect();
          for (const el of root.querySelectorAll(".gt-verdict, .gt-ov-actions, .gt-ov-ready, .gt-panel, .gt-stat-strip, .gt-nx > li")) {
            const r = el.getBoundingClientRect();
            if (r.right > box.right + 1 || r.left < box.left - 1) out.push(`${el.className} spills ${Math.round(r.right - box.right)}px`);
            if ((el as HTMLElement).scrollWidth > (el as HTMLElement).clientWidth + 1) out.push(`${el.className} scrolls inside`);
          }
          return out;
        });
        expect(spills, "Overview parts overflowing their container").toEqual([]);

        fs.mkdirSync(SCREENS, { recursive: true });
        await page.screenshot({ path: path.join(SCREENS, `overview-${theme.name}-${vp.width}.png`), fullPage: true });
      });
    }
  }
});
