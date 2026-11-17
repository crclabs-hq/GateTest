import { test, expect as baseExpect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import hue from "../app/lib/admin-hue.js";
import { designColour, expectAmberOnlyOnFindings, sameColour } from "./helpers/admin-colour-law";

// Secrets gap s2 (2026-10-16): the panel says whether each STORED value is
// the one the running process holds — per row (live / waiting for the
// restart / shadowed) and in the header ("N of M stored values are in the
// running process") in three states: ok, waiting, cannot tell.
//
// The listing is answered with page.route, so no database, master key or
// vendor is involved: this journey judges what the panel RENDERS for each
// answer the server can give, including an older server that sends no
// `running` field (must read "cannot tell", never a pass).
//
// Signed in with a LOCAL test admin password only, exactly as
// admin-primitives.spec.ts: start a server whose env has
// GATETEST_ADMIN_PASSWORD, export the same value here. Never a real credential.

const expect = baseExpect.configure({ timeout: 15_000 });
test.describe.configure({ timeout: 180_000 });
test.use({ navigationTimeout: 120_000, actionTimeout: 30_000 });

const PASSWORD = process.env.GATETEST_ADMIN_PASSWORD;
test.beforeEach(() => {
  // Cannot run is cannot tell: fail with the reason, never skip into green.
  expect(PASSWORD, "GATETEST_ADMIN_PASSWORD is not set — start a local server with a test admin password and export the same value").toBeTruthy();
});

const SCREENS = path.join(__dirname, "__screens__", "admin-secrets-running");
const LISTING = "**/api/admin/secrets";
const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
] as const;

type Row = { name: string; running?: string; shadowWinner?: string; source?: string };

/** A listing body in the server's shape (lib/secrets/panel.js buildListing). Fingerprints only, never a value. */
function listing(rows: Row[], storeReady = true) {
  return {
    storeReady,
    keyVersion: 1,
    unitEnvPath: "/var/lib/gatetest/unit-env/platform.env",
    applyState: { lastAppliedAt: "2026-10-16T09:00:00.000Z", applied: true },
    items: rows.map((r) => ({
      name: r.name,
      tier: "custom",
      why: "",
      state: "set",
      source: r.source ?? (r.running === "not_stored" ? "env" : "store"),
      shadowed: r.running === "shadowed",
      ...(r.shadowWinner ? { shadowWinner: r.shadowWinner } : {}),
      ...(r.running === undefined ? {} : { running: r.running }),
      ...(r.running === "not_stored" ? {} : { fingerprint: "a1b2c3d4e5f60718", updatedAt: "2026-10-16T08:59:00.000Z", updatedBy: "admin" }),
      liveness: "unchecked",
      reserved: false,
    })),
  };
}

const WAITING = listing([
  { name: "A_TOKEN", running: "live" },
  { name: "B_TOKEN", running: "shadowed", shadowWinner: "app-env-file" },
  { name: "STRIPE_SECRET_KEY", running: "pending_restart" },
  { name: "BOX_ONLY_TOKEN", running: "not_stored" },
]);
const ALL_LIVE = listing([
  { name: "A_TOKEN", running: "live" },
  { name: "STRIPE_SECRET_KEY", running: "live" },
]);
/** What production (an older build) answers today: no `running` field at all. */
const OLD_SERVER = listing([{ name: "A_TOKEN" }, { name: "STRIPE_SECRET_KEY" }]);

async function signIn(page: Page) {
  // A cold dev server compiles the auth route on first hit; the wait is long, the assertion strict.
  const res = await page.request.post("/api/admin/auth", { data: { password: PASSWORD }, timeout: 120_000 });
  expect(res.status(), "local test admin sign-in").toBe(200);
}

async function openPanel(page: Page, body: unknown) {
  await page.route(LISTING, (r) =>
    r.request().method() === "GET" ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) }) : r.continue(),
  );
  await page.goto("/admin/secrets");
}

const card = (page: Page) => page.locator("[data-running-state]");
const row = (page: Page, name: string) => page.locator("tr.gs-row", { has: page.locator(".gs-name", { hasText: name }) });

test.describe("the running-process card: three states", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize(VIEWPORTS[0]);
    await signIn(page);
  });

  test("waiting: 1 of 3, each row says why, and the shadow names the .env.local line", async ({ page }) => {
    await openPanel(page, WAITING);
    await expect(card(page)).toHaveAttribute("data-running-state", "waiting");
    await expect(card(page)).toContainText("1 of 3 stored values are in the running process");
    await expect(card(page)).toContainText("1 waiting for the restart · 1 shadowed by another value");
    await expect(row(page, "A_TOKEN").locator("[data-running]")).toHaveText("In the running process");
    await expect(row(page, "STRIPE_SECRET_KEY").locator("[data-running]")).toHaveText("Waiting for the restart");
    await expect(row(page, "B_TOKEN").locator("[data-running]")).toHaveText("Not running — another value is");
    // A name the store does not hold has no running line of the panel's.
    await expect(row(page, "BOX_ONLY_TOKEN").locator("[data-running]")).toHaveCount(0);
    await expect(page.locator(".gs-callout")).toHaveText("Shadowed: the .env.local line wins at runtime");
    await expect(page.locator("body")).not.toContainText("app-env-file");
    await expect(page.locator("body")).not.toContainText(/restarts (automatically|itself)/);
  });

  test("rotation waiting for its restart reads waiting; a process-env shadow names no origin (review of #6541)", async ({ page }) => {
    // What the server now sends for a rotated key whose restart is missing
    // (pending_restart, source store), beside a real process-env shadow.
    await openPanel(page, listing([
      { name: "A_TOKEN", running: "pending_restart", source: "store" },
      { name: "B_TOKEN", running: "shadowed", shadowWinner: "process-env", source: "both" },
    ]));
    await expect(card(page)).toContainText("0 of 2 stored values are in the running process");
    await expect(card(page)).toContainText("1 waiting for the restart · 1 shadowed by another value");
    await expect(row(page, "A_TOKEN").locator("[data-running]")).toHaveText("Waiting for the restart");
    await expect(page.locator(".gs-callout")).toHaveText("Shadowed: a different value wins at runtime");
    await expect(page.locator("body")).not.toContainText("outside the store");
  });

  test("ok: every stored value is running — the only blue mark is pass", async ({ page }) => {
    await openPanel(page, ALL_LIVE);
    await expect(card(page)).toHaveAttribute("data-running-state", "ok");
    await expect(card(page)).toContainText("2 of 2 stored values are in the running process");
    await expect(card(page).locator('svg.gt-mk[data-mark="pass"]')).toHaveCount(1);
  });

  test("cannot tell: a server that sends no running field is never read as a pass", async ({ page }) => {
    await openPanel(page, OLD_SERVER);
    await expect(card(page)).toHaveAttribute("data-running-state", "cannot_tell");
    await expect(card(page)).toContainText("Cannot tell which stored values are in the running process — the server did not report it");
    await expect(card(page).locator('svg.gt-mk[data-mark="pass"]')).toHaveCount(0);
    await expect(row(page, "A_TOKEN").locator("[data-running]")).toHaveText("Cannot tell if it is running");
  });

  test("cannot tell: the store could not be read", async ({ page }) => {
    await openPanel(page, listing([{ name: "A_TOKEN", running: "not_stored" }], false));
    await expect(card(page)).toHaveAttribute("data-running-state", "cannot_tell");
    await expect(card(page)).toContainText("the store could not be read");
  });
});

test.describe("the one dark palette, desktop and phone", () => {
  for (const vp of VIEWPORTS) {
    {
      test(`@ ${vp.width}x${vp.height}: marks coloured by meaning, amber only on findings, no overflow`, async ({ page }) => {
        await page.setViewportSize(vp);
        await signIn(page);
        await openPanel(page, WAITING);
        await page.evaluate(() => document.fonts.ready);
        await expect(page.locator("html"), "the admin has no theme switch to stamp").not.toHaveAttribute("data-theme", /.*/);
        await expect(card(page)).toHaveAttribute("data-running-state", "waiting");

        // Marks are shapes from the one console sprite, decorative, each beside a word.
        const marks = await page.locator(".gs-wrap svg.gt-mk").evaluateAll((svgs) =>
          svgs.map((s) => ({
            kind: s.getAttribute("data-mark"),
            hidden: s.getAttribute("aria-hidden"),
            word: (s.parentElement?.textContent ?? "").trim(),
            resolves: Boolean(document.querySelector(s.querySelector("use")?.getAttribute("href") ?? "#none")),
          })),
        );
        expect(marks.map((m) => m.kind).sort()).toEqual(["high", "medium", "medium", "pass"]);
        for (const m of marks) {
          expect(m.hidden, `${m.kind} mark is decorative`).toBe("true");
          expect(m.word.length, `${m.kind} has a word beside it`).toBeGreaterThan(0);
          expect(m.resolves, `${m.kind} resolves to a sprite symbol`).toBe(true);
        }

        await expectAmberOnlyOnFindings(page.locator(".gs-wrap"), `/admin/secrets ${vp.width}`);
        // Each mark's colour is its meaning's token: passed blue, high the found amber, medium the warn mark.
        const tokenFor: Record<string, string> = { pass: "--blue-mark", high: "--found", medium: "--warn" };
        const painted = await page.locator(".gs-wrap svg.gt-mk").evaluateAll((svgs) => svgs.map((s) => ({ kind: s.getAttribute("data-mark") ?? "", color: getComputedStyle(s).color })));
        expect(painted.length, "anti-vacuity: marks measured").toBeGreaterThan(0);
        for (const m of painted) expect(sameColour(m.color, tokenFor[m.kind]), `${m.kind} mark colour ${m.color}`).toBe(true);
        expect(hue.isGreen(designColour("--blue-mark"))).toBe(false);

        // What this PR adds never spills or scrolls inside its own box: the
        // running card wraps its sentence, each running line stays in its cell.
        const spills = await page.evaluate(() => {
          const out: string[] = [];
          const cardEl = document.querySelector("[data-running-state]") as HTMLElement;
          if (cardEl.scrollWidth > cardEl.clientWidth + 1) out.push(`running card scrolls ${cardEl.scrollWidth - cardEl.clientWidth}px`);
          for (const el of document.querySelectorAll<HTMLElement>("[data-running]")) {
            const cell = el.closest("td")!.getBoundingClientRect();
            const r = el.getBoundingClientRect();
            if (r.right > cell.right + 1) out.push(`${el.dataset.running} line spills its cell by ${Math.round(r.right - cell.right)}px`);
          }
          return out;
        });
        expect(spills, "running-state elements overflowing their own box").toEqual([]);
        // The page as a whole at 390: the admin shell keeps its rail on phones
        // until admin PR #4 (rail → drawer), so the status grid's 14rem minimum
        // cannot fit beside it. Recorded, not judged — same as admin-primitives.spec.ts.
        const wrapOverflow = await page.evaluate(() => {
          const root = document.querySelector(".gs-wrap") as HTMLElement;
          return root.scrollWidth - root.clientWidth;
        });
        test.info().annotations.push({ type: "gs-wrap-overflow-px (shell, PR #4)", description: String(wrapOverflow) });

        fs.mkdirSync(SCREENS, { recursive: true });
        await page.screenshot({ path: path.join(SCREENS, `secrets-running-${vp.width}.png`), fullPage: true });
      });
    }
  }
});
