import { test, expect as baseExpect, type Page, type Locator } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import hue from "../app/lib/admin-hue.js";
import { CONTROL_SELECTOR, walkControlContrast, lowContrast, unmeasuredControls } from "./admin-contrast";

// Admin PR #2 — "Primitives" (docs/admin-audit/05-synthesis.md §6, proof 2):
//   200 → ok; 503-not-configured and {checked:false} → cannot tell;
//   500, network, timeout → failed; a fixture page renders all three states
//   in both themes.
//
// The live panel on /admin/primitives reads LIVE through adminFetch; this
// journey answers that one endpoint every way it can be answered and asserts
// the SAME component lands in the right state. The fixture panels are then
// walked in White and Black at 1440×900 and 390×844.
//
// Signed in with a LOCAL test admin password only: start a server whose env
// has GATETEST_ADMIN_PASSWORD, export the same value here, and point BASE_URL
// at it. Never a real credential.

// A dev server on a shared machine compiles routes on first hit; give it room.
// The state assertions themselves stay strict — only the wait is longer.
const expect = baseExpect.configure({ timeout: 15_000 });
test.describe.configure({ timeout: 180_000 });
test.use({ navigationTimeout: 120_000, actionTimeout: 30_000 });

const PASSWORD = process.env.GATETEST_ADMIN_PASSWORD;
test.beforeEach(() => {
  // Cannot run is cannot tell: fail with the reason, never skip into green.
  expect(PASSWORD, "GATETEST_ADMIN_PASSWORD is not set — start a local server with a test admin password and export the same value").toBeTruthy();
});

const SCREENS = path.join(__dirname, "__screens__", "admin-primitives");
const LIVE = "**/api/admin/build-status";
const THEMES = [
  { name: "white", stored: "light", index: 0 },
  { name: "black", stored: "dark", index: 1 },
] as const;
const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
] as const;

async function signIn(page: Page) {
  const res = await page.request.post("/api/admin/auth", { data: { password: PASSWORD } });
  expect(res.status(), "local test admin sign-in").toBe(200);
}

const livePanel = (page: Page): Locator =>
  page.locator("section.gt-panel", { has: page.getByRole("heading", { name: "Live read", exact: true }) });
const fixturePanel = (page: Page, title: string): Locator =>
  page.locator("[data-fixture=read-states] section.gt-panel", { has: page.getByRole("heading", { name: title, exact: true }) });

/** A failure must never look like data: no data slot, no zero, no "healthy". */
async function expectNoFalseOk(panel: Locator) {
  await expect(panel.locator("[data-live=ok]")).toHaveCount(0);
  const text = (await panel.innerText()).replace(/\s+/g, " ");
  expect(text).not.toMatch(/\b0 rows\b|\bhealthy\b|no issues|\bOK\b/i);
}

test.describe("proof 2: one panel, every answer the endpoint can give", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize(VIEWPORTS[0]);
    await signIn(page);
  });

  test("200 → ok: the data and a read stamp", async ({ page }) => {
    await page.route(LIVE, (r) =>
      r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ deployedShortCommit: "7c41d0e", main: { checked: true, status: "identical" } }) }),
    );
    await page.goto("/admin/primitives");
    const panel = livePanel(page);
    await expect(panel).toHaveAttribute("data-state", "ok");
    await expect(panel.locator("[data-live=ok]")).toContainText("7c41d0e");
    await expect(panel.locator(".gt-read-stamp")).toContainText(/Read (just now|\d+s ago)/);
  });

  for (const c of [
    { name: "503 not configured", status: 503, body: { ok: false, error: "database not configured" }, reason: "database not configured" },
    { name: "200 {checked:false}", status: 200, body: { checked: false, reason: "deployed commit unknown" }, reason: "deployed commit unknown" },
  ]) {
    test(`${c.name} → cannot tell, with the reason and the endpoint`, async ({ page }) => {
      await page.route(LIVE, (r) => r.fulfill({ status: c.status, contentType: "application/json", body: JSON.stringify(c.body) }));
      await page.goto("/admin/primitives");
      const panel = livePanel(page);
      await expect(panel).toHaveAttribute("data-state", "cannot-tell");
      await expect(panel.locator(".gt-read-stamp")).toContainText("Cannot tell");
      await expect(panel.locator(".gt-cannot")).toContainText(`Cannot tell — ${c.reason}`);
      await expect(panel.locator(".gt-state-ep")).toContainText(`GET /api/admin/build-status → ${c.status}`);
      expect(await panel.evaluate((el) => getComputedStyle(el).borderTopStyle)).toBe("dashed");
      await expectNoFalseOk(panel);
    });
  }

  test("500 → failed: what, consequence, method, endpoint, status, request id, Retry", async ({ page }) => {
    await page.route(LIVE, (r) =>
      r.fulfill({ status: 500, contentType: "application/json", headers: { "x-request-id": "req_e2e_500" }, body: '{"error":"forced by admin-primitives.spec"}' }),
    );
    await page.goto("/admin/primitives");
    const panel = livePanel(page);
    await expect(panel).toHaveAttribute("data-state", "failed");
    const fail = panel.locator(".gt-fail");
    await expect(fail).toContainText("Failed — the build status");
    await expect(fail).toContainText("forced by admin-primitives.spec. No number is shown because none was read.");
    await expect(fail).toContainText("GET /api/admin/build-status → 500 · request id req_e2e_500");
    await expect(fail.getByRole("button", { name: "Retry" })).toBeVisible();
    expect(await fail.evaluate((el) => getComputedStyle(el).borderLeftWidth)).toBe("2px");
    await expectNoFalseOk(panel);
  });

  test("network error → failed, no response", async ({ page }) => {
    await page.route(LIVE, (r) => r.abort("connectionrefused"));
    await page.goto("/admin/primitives");
    const panel = livePanel(page);
    await expect(panel).toHaveAttribute("data-state", "failed");
    await expect(panel.locator(".gt-fail")).toContainText("Network error");
    await expect(panel.locator(".gt-fail")).toContainText("GET /api/admin/build-status → no response · no request id returned");
    await expectNoFalseOk(panel);
  });

  test("silence past the timeout → failed, says how long it waited; loading said so first", async ({ page }) => {
    await page.route(LIVE, async (r) => {
      await new Promise((res) => setTimeout(res, 9_000));
      await r.fulfill({ status: 200, contentType: "application/json", body: "{}" }).catch(() => {}); // error-ok — the page already aborted
    });
    await page.goto("/admin/primitives?timeout=2000");
    const panel = livePanel(page);
    await expect(panel).toHaveAttribute("data-state", "loading");
    await expect(panel.locator(".gt-loading")).toContainText(/Still loading \(\d+ s\)/);
    await expect(panel).toHaveAttribute("data-state", "failed", { timeout: 8_000 });
    await expect(panel.locator(".gt-fail")).toContainText("No answer within 2 s");
    await expectNoFalseOk(panel);
  });

  test("Retry after a failure reads again and lands in ok", async ({ page }) => {
    // The top bar reads the same endpoint, so key on the Retry click, not a call count.
    let failing = true;
    await page.route(LIVE, (r) => {
      return failing
        ? r.fulfill({ status: 500, contentType: "application/json", body: '{"error":"first read fails"}' })
        : r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ deployedShortCommit: "1e2f3a4", main: { checked: false } }) });
    });
    await page.goto("/admin/primitives");
    const panel = livePanel(page);
    await expect(panel).toHaveAttribute("data-state", "failed");
    failing = false;
    await panel.getByRole("button", { name: "Retry" }).click();
    await expect(panel).toHaveAttribute("data-state", "ok");
    await expect(panel.locator("[data-live=ok]")).toContainText("1e2f3a4");
    await expect(panel.locator("[data-live=ok]")).toContainText("cannot tell");
  });

  test("401 → failed with a sign-in link, never an empty panel", async ({ page }) => {
    await page.route(LIVE, (r) => r.fulfill({ status: 401, contentType: "application/json", body: '{"error":"unauthorized"}' }));
    await page.goto("/admin/primitives");
    const panel = livePanel(page);
    await expect(panel).toHaveAttribute("data-state", "failed");
    await expect(panel.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/admin");
  });
});

test.describe("copy controls report what happened", () => {
  test("Copied only when the clipboard took it; Copy failed when it refused", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await signIn(page);
    await page.goto("/admin/primitives");
    const btn = page.getByRole("button", { name: /^Copy commit SHA 4f1e9c2e/ });
    await btn.focus();
    await page.keyboard.press("Enter");
    await expect(btn).toHaveText("Copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("4f1e9c2e0b7a1d9c5e61a0b3c4d5e6f708192a3b");

    // Control: the same button with a clipboard that refuses.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.reject(new Error("Write permission denied.")) },
      });
    });
    await page.reload();
    const refused = page.getByRole("button", { name: /^Copy commit SHA 4f1e9c2e/ });
    await refused.click();
    await expect(refused).toHaveText("Copy failed");
    await expect(refused).toHaveAttribute("title", /Write permission denied/);
  });
});

type Painted = { rgba: [number, number, number, number]; prop: string; el: string };

/** Every painted colour on the page, normalised to sRGB bytes through a 1×1 canvas. */
function paintedColours(): Painted[] {
  const c = document.createElement("canvas");
  c.width = c.height = 1;
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  const out: Painted[] = [];
  const seen = new Set<string>();
  const add = (raw: string, prop: string, el: Element) => {
    if (!raw || raw === "none" || raw === "transparent") return;
    for (const tok of raw.match(/(?:rgba?|oklch|oklab|color)\([^()]*\)|#[0-9a-f]{3,8}\b/gi) || [raw]) {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = tok;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      if (a === 0) continue;
      const key = `${r},${g},${b},${a},${prop}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ rgba: [r, g, b, a], prop, el: `${el.tagName.toLowerCase()}.${String((el as HTMLElement).className || "").split(" ")[0]}` });
    }
  };
  for (const el of document.querySelectorAll("body *")) {
    if (el.getClientRects().length === 0) continue;
    const cs = getComputedStyle(el);
    add(cs.color, "color", el);
    add(cs.backgroundColor, "background-color", el);
    add(cs.backgroundImage, "background-image", el);
    for (const s of ["top", "right", "bottom", "left"]) {
      if (parseFloat(cs.getPropertyValue(`border-${s}-width`)) > 0) add(cs.getPropertyValue(`border-${s}-color`), "border", el);
    }
    if (el instanceof SVGElement) {
      add(cs.fill, "fill", el);
      add(cs.stroke, "stroke", el);
    }
  }
  return out;
}

test.describe("proof 2: the fixture page in White and Black, desktop and phone", () => {
  for (const vp of VIEWPORTS) {
    for (const theme of THEMES) {
      test(`${theme.name} @ ${vp.width}x${vp.height}: all three states, marks, no warm hue, no overflow`, async ({ page }) => {
        await page.setViewportSize(vp);
        await page.addInitScript((stored) => localStorage.setItem("gatetest-admin-theme", stored), theme.stored);
        await signIn(page);
        await page.goto("/admin/primitives");
        await page.evaluate(() => document.fonts.ready);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme.stored);

        const want: Array<[string, string]> = [
          ["Ok", "ok"],
          ["Ok, empty", "ok"],
          ["Failed", "failed"],
          ["Cannot tell", "cannot-tell"],
          ["Failed: timeout", "failed"],
          ["Failed, last known kept", "failed"],
        ];
        for (const [title, state] of want) await expect(fixturePanel(page, title), title).toHaveAttribute("data-state", state);
        await expect(fixturePanel(page, "Ok")).toContainText("Read 12s ago");
        await expect(fixturePanel(page, "Ok, empty")).toContainText("Verified: GET /api/admin/example?status=failed → 200, 0 rows");
        await expect(fixturePanel(page, "Failed")).toContainText("Failed — the scans table");
        await expect(fixturePanel(page, "Failed")).toContainText("GET /api/admin/example → 500 · request id req_8f2a91c1");
        await expect(fixturePanel(page, "Failed: timeout")).toContainText("No answer within 10 s");
        const lastKnown = fixturePanel(page, "Failed, last known kept");
        await expect(lastKnown.locator(".gt-lastknown")).toContainText("Last good read 4m ago — shown for reference, not current");

        // Marks: every kind beside its word; pass is the only accented mark.
        const accent = hue.parseColor(hue.ADMIN_THEME_TOKENS["--gt-admin-accent"][theme.index])!;
        const ink1 = hue.parseColor(hue.ADMIN_THEME_TOKENS["--gt-admin-ink-1"][theme.index])!;
        const markColours = await page.locator(".gt-mark-list li").evaluateAll((lis) =>
          lis.map((li) => ({ kind: li.getAttribute("data-kind"), word: li.textContent, color: getComputedStyle(li.querySelector("svg")!).color, hidden: li.querySelector("svg")!.getAttribute("aria-hidden") })),
        );
        expect(markColours.map((m) => m.kind)).toEqual(["blocker", "high", "medium", "low", "pass", "notrun", "failed"]);
        for (const m of markColours) {
          expect(m.word?.trim().length, `${m.kind} has a word`).toBeGreaterThan(0);
          expect(m.hidden, `${m.kind} mark is decorative`).toBe("true");
          const isAccent = JSON.stringify(hue.parseColor(m.color)) === JSON.stringify(accent);
          expect(isAccent, `${m.kind} accent`).toBe(m.kind === "pass");
        }
        expect(hue.parseColor(await page.locator('.gt-mark-list li[data-kind="blocker"] svg').evaluate((s) => getComputedStyle(s).color))).toEqual(ink1);
        expect(await page.locator('.gt-mark-list li[data-kind="blocker"] .gt-sev').evaluate((s) => getComputedStyle(s).fontWeight)).toBe("600");
        // Each mark's <use> resolves to a sprite symbol that exists.
        expect(await page.evaluate(() => [...document.querySelectorAll("svg.gt-mk use")].every((u) => document.querySelector(u.getAttribute("href")!)))).toBe(true);

        // State chrome: failed = 2px ink rule; cannot tell = dashed border; stat cells carry own state.
        const failRule = await fixturePanel(page, "Failed").locator(".gt-fail").evaluate((el) => ({ w: getComputedStyle(el).borderLeftWidth, c: getComputedStyle(el).borderLeftColor }));
        expect(failRule.w).toBe("2px");
        expect(hue.parseColor(failRule.c)).toEqual(ink1);
        expect(await fixturePanel(page, "Cannot tell").evaluate((el) => getComputedStyle(el).borderTopStyle)).toBe("dashed");
        await expect(page.locator('.gt-stat[data-state="failed"]')).toContainText("Failed");
        await expect(page.locator('.gt-stat[data-state="cannot-tell"]')).toContainText("Cannot tell");

        // No warm hue anywhere on the page; every control readable.
        const breaches = (await page.evaluate(paintedColours))
          .filter((p) => hue.breaksHueLaw({ r: p.rgba[0] / 255, g: p.rgba[1] / 255, b: p.rgba[2] / 255, a: p.rgba[3] / 255 }) === true)
          .map((p) => `${p.prop} on ${p.el}`);
        expect(breaches, "warm hues on /admin/primitives").toEqual([]);
        const controls = await page.evaluate(walkControlContrast, CONTROL_SELECTOR);
        expect(controls.length, "anti-vacuity: controls measured").toBeGreaterThan(3);
        expect(lowContrast("/admin/primitives", controls)).toEqual([]);
        expect(unmeasuredControls("/admin/primitives", controls)).toEqual([]);

        // Nothing in the primitives spills out of its own box at either width.
        const spills = await page.evaluate(() => {
          const out: string[] = [];
          const root = document.querySelector(".gt-prims")!;
          const box = root.getBoundingClientRect();
          if (root.scrollWidth > root.clientWidth + 1) out.push(`.gt-prims scrolls ${root.scrollWidth - root.clientWidth}px`);
          for (const el of root.querySelectorAll(".gt-panel, .gt-stat-strip, .gt-kv-row, .gt-copy-id, .gt-mark-list, .gt-row")) {
            const r = el.getBoundingClientRect();
            if (r.right > box.right + 1 || r.left < box.left - 1) out.push(`${el.className} spills ${Math.round(r.right - box.right)}px`);
            if ((el as HTMLElement).scrollWidth > (el as HTMLElement).clientWidth + 1) out.push(`${el.className} scrolls inside`);
          }
          return out;
        });
        expect(spills, "primitives overflowing their container").toEqual([]);
        // The page itself at 390: the shell has no phone layout until PR #4
        // (rail → drawer), so its overflow is recorded, not judged, here.
        const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        test.info().annotations.push({ type: "shell-overflow-px (PR #4)", description: String(pageOverflow) });

        fs.mkdirSync(SCREENS, { recursive: true });
        await page.screenshot({ path: path.join(SCREENS, `primitives-${theme.name}-${vp.width}.png`), fullPage: true });
      });
    }
  }
});
