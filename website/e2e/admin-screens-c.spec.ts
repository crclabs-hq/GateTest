import { test, expect as baseExpect, type Page } from "@playwright/test";
import { expectAmberOnlyOnFindings } from "./helpers/admin-colour-law";

// Admin screens, glossy finish, group C: Integrations, Secrets, Ops app (Launch moved to the console: its cases are at the end of this file).
//
// Every API answer is a page.route stub, so no database, master key or vendor
// is involved, and the fixture holds NO secret: a listing carries names and
// fingerprints only; the one "value" is a sentinel string this spec types
// itself. Signed in with the LOCAL test admin password only, exactly as
// admin-primitives.spec.ts (start a server whose env has
// GATETEST_ADMIN_PASSWORD, export the same value). Never a real credential.

const expect = baseExpect.configure({ timeout: 15_000 });
test.describe.configure({ timeout: 180_000 });
test.use({ navigationTimeout: 120_000, actionTimeout: 30_000 });

const PASSWORD = process.env.GATETEST_ADMIN_PASSWORD;
test.beforeEach(() => {
  // Cannot run is cannot tell: fail with the reason, never skip into green.
  expect(PASSWORD, "GATETEST_ADMIN_PASSWORD is not set — start a local server with a test admin password and export the same value").toBeTruthy();
});

const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
] as const;
const SENTINEL = "SENTINEL-NOT-A-SECRET-0000";
const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

async function signIn(page: Page) {
  const res = await page.request.post("/api/admin/auth", { data: { password: PASSWORD }, timeout: 120_000 });
  expect(res.status(), "local test admin sign-in").toBe(200);
}

const row = (name: string, o: Record<string, unknown> = {}) => ({
  name, tier: "required", why: "", state: "set", source: "store", shadowed: false, running: "live",
  fingerprint: "a1b2c3d4e5f60718", updatedAt: ago(90), updatedBy: "admin", liveness: "unchecked", reserved: false, ...o,
});
const LISTING = {
  storeReady: true, keyVersion: 1, unitEnvPath: "/var/lib/gatetest/unit-env/platform.env",
  applyState: { lastAppliedAt: ago(60), applied: true },
  items: [row("STRIPE_SECRET_KEY"), row("ANTHROPIC_API_KEY", { tier: "important" })],
};

/** The secrets API as a stub. Records every request body so the spec can prove where a typed value went. */
async function stubSecrets(page: Page, seen: { listings: string[]; writes: string[] }) {
  let fresh = false;
  await page.route("**/api/admin/step-up", (r) => { fresh = true; return r.fulfill(json({ ok: true, via: "password", freshUntil: new Date(Date.now() + 900_000).toISOString() })); });
  await page.route("**/api/admin/secrets**", (r) => {
    const req = r.request();
    const p = new URL(req.url()).pathname;
    if (p === "/api/admin/secrets" && req.method() === "GET") {
      const body = JSON.stringify(LISTING);
      seen.listings.push(body);
      return r.fulfill({ status: 200, contentType: "application/json", body });
    }
    if (p.endsWith("/audit")) return r.fulfill(json({ entries: [], chain: { ok: true, count: 0 } }));
    if (p.endsWith("/history")) return r.fulfill(json({ versions: [] }));
    if (!fresh && req.method() !== "GET") return r.fulfill(json({ error: "step_up_required" }, 403));
    if (req.method() !== "GET") seen.writes.push(req.postData() ?? "");
    return r.fulfill(json({ ok: true, fingerprint: "0123456789abcdef", apply: { applied: true } }));
  });
}

const sheet = (page: Page) => page.locator("dialog.gs-dialog[open]").last();
const rowOf = (page: Page, name: string) => page.locator("tr.gs-row", { has: page.locator(".gs-name", { hasText: name }) });

test.describe("Secrets: sheets trap focus, close on Escape, and no value leaves the page", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize(VIEWPORTS[0]);
    await signIn(page);
  });

  test("a set dialog is a glass sheet; Tab and Shift+Tab never leave it; Escape closes it and focus returns to the trigger", async ({ page }) => {
    await stubSecrets(page, { listings: [], writes: [] });
    await page.goto("/admin/secrets");
    const trigger = rowOf(page, "ANTHROPIC_API_KEY").getByRole("button", { name: /^Replace/ });
    await trigger.click();
    await expect(sheet(page)).toBeVisible();

    const look = await sheet(page).evaluate((el) => {
      const cs = getComputedStyle(el);
      return { backdrop: cs.backdropFilter || cs.getPropertyValue("-webkit-backdrop-filter"), image: cs.backgroundImage, radius: cs.borderTopLeftRadius, box: el.getBoundingClientRect().toJSON() };
    });
    expect(look.backdrop, "the sheet blurs what is behind it").toMatch(/blur/);
    expect(look.image, "the sheet is the glass gradient").toMatch(/linear-gradient/);
    expect(parseFloat(look.radius), "the panel radius").toBe(22);
    const centre = look.box.x + look.box.width / 2;
    expect(Math.abs(centre - 1440 / 2), "centred, not stuck top-left").toBeLessThan(2);

    const inside = () => sheet(page).evaluate((d) => d.contains(document.activeElement));
    for (let i = 0; i < 9; i++) {
      await page.keyboard.press("Tab");
      expect(await inside(), `Tab ${i + 1} stays inside the sheet`).toBe(true);
    }
    for (let i = 0; i < 9; i++) {
      await page.keyboard.press("Shift+Tab");
      expect(await inside(), `Shift+Tab ${i + 1} stays inside the sheet`).toBe(true);
    }
    // The focus ring is visible on whatever holds focus, and the sheet's edge is lit while focus is inside.
    const ring = await page.evaluate(() => {
      const a = document.activeElement as HTMLElement;
      const cs = getComputedStyle(a);
      return { width: cs.outlineWidth, style: cs.outlineStyle };
    });
    expect(ring.style).not.toBe("none");
    expect(parseFloat(ring.width)).toBeGreaterThanOrEqual(2);

    await page.keyboard.press("Escape");
    await expect(page.locator("dialog.gs-dialog[open]")).toHaveCount(0);
    await expect(trigger, "focus returns to the control that opened the sheet").toBeFocused();
  });

  test("the audit drawer is the same sheet pinned right, and Escape closes it", async ({ page }) => {
    await stubSecrets(page, { listings: [], writes: [] });
    await page.goto("/admin/secrets");
    await page.getByRole("button", { name: "Audit log" }).click();
    await expect(sheet(page)).toBeVisible();
    const box = await sheet(page).evaluate((el) => el.getBoundingClientRect().toJSON());
    expect(Math.round(box.x + box.width), "flush with the right edge").toBe(1440);
    expect(Math.round(box.height), "full height").toBe(900);
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog.gs-dialog[open]")).toHaveCount(0);
  });

  test("delete: the confirm stays off until the name is typed; the destructive style is a rounded rectangle with a 2 px outline, not a pill", async ({ page }) => {
    await stubSecrets(page, { listings: [], writes: [] });
    await page.goto("/admin/secrets");
    const rowDelete = rowOf(page, "ANTHROPIC_API_KEY").getByRole("button", { name: /^Delete/ });
    const rowLook = await rowDelete.evaluate((el) => { const cs = getComputedStyle(el); return { radius: cs.borderTopLeftRadius, width: cs.borderTopWidth }; });
    expect(rowLook.width).toBe("2px");
    expect(parseFloat(rowLook.radius), "not the 999px pill every other button is").toBeLessThan(40);
    const pill = await rowOf(page, "ANTHROPIC_API_KEY").getByRole("button", { name: /^Verify/ }).evaluate((el) => getComputedStyle(el).borderTopLeftRadius);
    expect(parseFloat(pill), "anti-vacuity: the ordinary button IS the pill").toBeGreaterThan(40);

    await rowDelete.click();
    const confirm = sheet(page).getByRole("button", { name: "Delete", exact: true });
    await expect(confirm).toBeDisabled();
    await sheet(page).getByRole("textbox").fill("ANTHROPIC_API_KEY");
    await expect(confirm).toBeEnabled();
    await expect(confirm, "the word is on the button").toHaveText("Delete");
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog.gs-dialog[open]")).toHaveCount(0);
  });

  test("step-up is asked before a change, reads whole, and Escape cancels it", async ({ page }) => {
    await stubSecrets(page, { listings: [], writes: [] });
    await page.goto("/admin/secrets");
    await rowOf(page, "STRIPE_SECRET_KEY").getByRole("button", { name: /^Reveal/ }).click();
    const step = page.getByRole("dialog", { name: "Confirm it is you" });
    await expect(step).toBeVisible();
    await expect(step).toContainText("It stays fresh for 15 minutes.");
    await expect(step, "no stray letter before the sentence").not.toContainText(/recovery code\. A\b/);
    await page.keyboard.press("Escape");
    await expect(step).toHaveCount(0);
  });

  test("a typed value goes to the write request only: never into the listing, the page text, or the markup after saving", async ({ page }) => {
    const seen = { listings: [] as string[], writes: [] as string[] };
    await stubSecrets(page, seen);
    await page.goto("/admin/secrets");
    await rowOf(page, "ANTHROPIC_API_KEY").getByRole("button", { name: /^Replace/ }).click();
    await sheet(page).locator('input[type="password"]').fill(SENTINEL);
    await sheet(page).getByRole("button", { name: "Save" }).click();
    // The write asks for step-up; confirm it, the call is retried once.
    await page.getByRole("dialog", { name: "Confirm it is you" }).locator("input").fill("local-only-not-a-credential");
    await page.getByRole("dialog", { name: "Confirm it is you" }).getByRole("button", { name: "Continue" }).click();
    await expect(page.locator("dialog.gs-dialog[open]")).toHaveCount(0);
    await expect(page.getByText(/ANTHROPIC_API_KEY saved\. Fingerprint/)).toBeVisible();

    expect(seen.writes.some((w) => w.includes(SENTINEL)), "anti-vacuity: the value did reach the write request").toBe(true);
    for (const body of seen.listings) expect(body, "a listing never carries a value").not.toContain(SENTINEL);
    expect(await page.content(), "the markup holds no value after saving").not.toContain(SENTINEL);
    expect(await page.locator("body").innerText()).not.toContain(SENTINEL);
  });
});

// /admin/launch on the control plane (ADR-015 A18), with GATETEST_CONSOLE unset AND set to 1: the page answers in both states. Retargets the retired hn-launch cases: a failed job says Failed, never "no new comments"; an unread thread says Not read.
const LAUNCH_ON = process.env.GATETEST_ADMIN_PASSWORD;
const SWITCH_ON = process.env.GATETEST_CONSOLE === "1";
const launchMetrics = { state: "not_checked", reason: "fixture" };
const readLaunch = (jobs: unknown[]) => json({ state: "ok", data: { jobs, metrics: launchMetrics } });

async function openLaunch(page: Page, jobs: unknown[]) {
  const res = await page.request.post("/api/admin/auth", { data: { password: process.env.GATETEST_ADMIN_PASSWORD } });
  expect(res.status()).toBe(200);
  await page.addInitScript(() => window.localStorage.setItem("gatetest:hn-launch:storyId", "43210000"));
  await page.route("**/api/control/launch", (r) => r.fulfill(readLaunch(jobs)));
  await page.goto("/admin/launch");
  await expect(page.getByRole("heading", { level: 1, name: "Launch" })).toBeVisible();
}

test.describe("Integrations, Ops app and Launch keep every honest state", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize(VIEWPORTS[0]);
    await signIn(page);
  });

  test("Integrations: rows with a finding for a failed job only; an unreadable ledger is cannot tell, not zero rows", async ({ page }) => {
    let down = false;
    await page.route("**/api/admin/integrations/tallrig", (r) =>
      r.fulfill(down ? json({ ok: false, notChecked: true, error: "event ledger not readable" }, 503) : json({
        ok: true, generatedAt: ago(0),
        events: [
          { dedupeKey: "a", type: "deploy.finished", keyId: "k1", sha: "9b42cb60aa", shaSource: "git", name: "web", receivedAt: ago(12) },
          { dedupeKey: "c", type: "job.failed", keyId: "k2", sha: null, shaSource: null, name: "backup", receivedAt: ago(300) },
        ],
      })),
    );
    await page.goto("/admin/integrations/tallrig");
    await expect(page.getByRole("region", { name: "Tallrig push events" })).toBeVisible();
    await expect(page.locator(".gt-pill[data-finding]")).toHaveCount(1);
    await expect(page.locator(".gt-pill[data-finding]")).toHaveText("job.failed");
    await expectAmberOnlyOnFindings(page.locator(".gt-scr"), "/admin/integrations/tallrig");
    expect(await page.locator("main").count(), "the shell owns the only <main>").toBe(1);

    down = true;
    await page.reload();
    const note = page.locator(".gt-note");
    await expect(note).toHaveAttribute("data-state", "cannot-tell");
    await expect(note).toContainText("Not checked — HTTP 503: event ledger not readable");
    await expect(note).toContainText("No event list is shown because none was read");
    await expect(page.locator("table.gt-ruled")).toHaveCount(0);
  });

  test("Ops app: Revoke is destructive and named, a refused revoke is an alert", async ({ page }) => {
    await page.route("**/api/admin/step-up", (r) => r.fulfill(json({ ok: true, via: "password", freshUntil: new Date(Date.now() + 900_000).toISOString() })));
    await page.route("**/api/admin/ops-devices**", (r) => {
      if (r.request().method() === "GET") return r.fulfill(json({ devices: [{ id: "d1", name: "Test phone A", createdAt: ago(60), lastSeenAt: null, revokedAt: null, expiresAt: ago(-600), pushRegistered: false }] }));
      return r.fulfill(json({ error: "nope" }, 500));
    });
    await page.goto("/admin/devices");
    const revoke = page.getByRole("button", { name: "Revoke Test phone A" });
    await expect(revoke).toBeVisible();
    await expect(page.getByRole("cell", { name: "never" })).toBeVisible();
    await revoke.click();
    await expect(page.getByRole("alert").filter({ hasText: "Could not revoke (HTTP 500)." })).toBeVisible();
  });

  if (LAUNCH_ON) {
    test("Launch: the legacy sidebar names it when the switch is off; the console draws its own entry when on", async ({ page }) => {
      await openLaunch(page, []);
      await expect(page.locator(SWITCH_ON ? ".mc-nav" : ".gt-admin-nav").getByRole("link", { name: /^Launch/ })).toHaveCount(1);
    });

    test("Launch: a failed poll says Failed and never claims there are no new comments", async ({ page }) => {
      await openLaunch(page, [{ id: 1, kind: "launch_poll", state: "failed", storyId: 43210000, result: null, lastError: "Hacker News did not answer: upstream", createdAt: new Date().toISOString() }]);
      await expect(page.getByRole("status").filter({ hasText: "Failed: Hacker News did not answer" })).toBeVisible();
      await expect(page.locator("body")).not.toContainText("No new comments to reply to");
      await expect(page.locator("body")).not.toContainText("Working: a launch job is queued or running.");
    });

    test("Launch: a thread never polled says Not read, and polling needs a story and a step-up", async ({ page }) => {
      await openLaunch(page, []);
      await expect(page.locator("body")).toContainText("Not read: this thread has not been polled yet");
      await page.getByLabel("HN item id or URL").fill("");
      await expect(page.getByRole("button", { name: "Poll thread" })).toBeDisabled();
      await expect(page.locator("body")).toContainText("Requires operator and step-up");
    });
  }
});

test.describe("each screen fits its column at desktop and phone width", () => {
  for (const vp of VIEWPORTS) {
    test(`@ ${vp.width}: no screen of this group scrolls sideways inside its own box`, async ({ page }) => {
      await page.setViewportSize(vp);
      await signIn(page);
      await stubSecrets(page, { listings: [], writes: [] });
      await page.route("**/api/admin/integrations/tallrig", (r) => r.fulfill(json({ ok: true, generatedAt: ago(0), events: [{ dedupeKey: "a", type: "deploy.finished", keyId: "k1", sha: "9b42cb60aa", shaSource: "git", name: "a-long-service-name-for-the-wrap", receivedAt: ago(1) }] })));
      await page.route("**/api/admin/ops-devices**", (r) => r.fulfill(json({ devices: [{ id: "d1", name: "Test phone A", createdAt: ago(60), lastSeenAt: null, revokedAt: null, expiresAt: ago(-600), pushRegistered: true }] })));
      for (const [url, ready] of [
        ["/admin/integrations/tallrig", "table.gt-ruled"],
        ["/admin/secrets", "table.gs-table"],
        ["/admin/devices", "table.gt-ruled"],
      ] as const) {
        await page.goto(url);
        await page.locator(ready).first().waitFor();
        const over = await page.evaluate(() => {
          const root = document.querySelector(".gt-scr") as HTMLElement;
          const bad: string[] = [];
          for (const el of root.querySelectorAll<HTMLElement>(".gt-panel, .gt-plate, .gs-table-wrap, .gs-status, .gt-note")) {
            if (el.scrollWidth > el.clientWidth + 1) bad.push(`${el.className} scrolls ${el.scrollWidth - el.clientWidth}px`);
          }
          return bad;
        });
        expect(over, `${url} @ ${vp.width}`).toEqual([]);
      }
    });
  }
});

if (LAUNCH_ON) {
  test("Launch: a finished poll with nothing new may say so, and a queued job shows Working", async ({ page }) => {
    const done = { id: 2, kind: "launch_poll", state: "done", storyId: 43210000, lastError: null, createdAt: new Date().toISOString(), result: { drafts: [], polledAt: "now", storyMeta: { title: "A fixture story" }, stats: { totalCommentsInThread: 3, overPerPollCap: 0 } } };
    await openLaunch(page, [done]);
    await expect(page.getByText("No new comments to reply to")).toBeVisible();
    await page.getByLabel("HN item id or URL").fill("99999999");
    await expect(page.getByText("No new comments to reply to")).toHaveCount(0);
    await expect(page.locator("body")).toContainText("Not read: this thread has not been polled yet");
    await page.unroute("**/api/control/launch");
    await page.route("**/api/control/launch", (r) => r.fulfill(readLaunch([{ ...done, id: 3, state: "queued", result: null }, done])));
    await page.reload();
    await expect(page.getByText("Working: a launch job is queued or running.")).toBeVisible();
    await expect(page.getByText("No new comments to reply to")).toHaveCount(0);
  });
}
