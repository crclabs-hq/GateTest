import { test, expect, type Page } from "@playwright/test";
import path from "node:path";

// Mission Control S0 shell, flag ON (server started with GATETEST_CONSOLE=1).
// axe-core is not a dependency of this repo and none may be added, so the
// accessibility checks here are the structural ones axe's serious rules start
// from: landmarks, accessible names, focus visibility. Run axe separately when
// it is available.

const ON = process.env.GATETEST_ADMIN_PASSWORD && process.env.GATETEST_CONSOLE === "1";

// Registered only against a server that has the console on and an admin session; elsewhere these
// cases do not exist (a skip would read as a pass).
const MOD = process.platform === "darwin" ? "Meta" : "Control";
const SHOTS = path.join(__dirname, "..", "..", "docs", "proofs", "console");

function registerShellSpecs() {
async function open(page: Page, url = "/admin") {
  const res = await page.request.post("/api/admin/auth", { data: { password: process.env.GATETEST_ADMIN_PASSWORD } });
  expect(res.status()).toBe(200);
  await page.goto(url);
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
}

test("every Overview tile says NOT CHECKED and why, with no figures", async ({ page }) => {
  await open(page);
  const tiles = page.locator(".mc-tile");
  expect(await tiles.count()).toBeGreaterThan(0);
  for (const t of await tiles.all()) {
    await expect(t).toHaveAttribute("data-state", "NOT CHECKED");
    await expect(t).toContainText("read model ships in Stage 1");
    await expect(t.locator(".mc-tile-value")).toHaveCount(0);
  }
  await page.screenshot({ path: path.join(SHOTS, "overview.png") });
});

test("status bar values are NOT CHECKED, each with its reason, until an event carries them", async ({ page }) => {
  await open(page);
  const bar = page.getByLabel("Status bar");
  for (const name of ["Deploy", "Health", "Queue", "Last tick"]) {
    await expect(bar).toContainText(new RegExp(`${name}: NOT CHECKED \\(no event carries it yet\\)`));
  }
});

test("Cmd/Ctrl+K opens the palette, filters and navigates", async ({ page }) => {
  await open(page);
  await page.keyboard.press(`${MOD}+k`);
  const box = page.getByRole("combobox", { name: "Type a command" });
  await expect(box).toBeFocused();
  await box.fill("secr");
  const options = page.getByRole("option");
  await expect(options.filter({ hasText: "Go to Secrets" })).toBeVisible();
  await expect(options.filter({ hasText: "Go to Fleet" })).toHaveCount(0);
  await page.screenshot({ path: path.join(SHOTS, "palette.png") });
  await box.press("Enter");
  await expect(page).toHaveURL(/\/admin\/secrets$/);
});

test("the palette is navigation only and says when actions arrive; it calls no actions route", async ({ page }) => {
  const calls: string[] = [];
  page.on("request", (r) => calls.push(new URL(r.url()).pathname));
  await open(page);
  await page.keyboard.press(`${MOD}+k`);
  await expect(page.getByRole("status").filter({ hasText: "actions arrive with Stage 1" })).toBeVisible();
  expect(calls.filter((c) => c === "/api/control/actions")).toEqual([]);
});

test("unbuilt pillars are disabled with their stage, in the nav and the palette, and never navigate", async ({ page }) => {
  await open(page);
  const nav = page.getByRole("navigation", { name: "Console sections" });
  await expect(nav.locator("a", { hasText: "Fleet" })).toHaveCount(0);
  await expect(nav.locator('[aria-disabled="true"]', { hasText: "Fleet" })).toContainText("Stage 2");
  await expect(nav.locator('[aria-disabled="true"]', { hasText: "Tenants" })).toContainText("Stage 3");
  await page.keyboard.press(`${MOD}+k`);
  const fleet = page.getByRole("option").filter({ hasText: "Go to Fleet" });
  await expect(fleet).toHaveAttribute("aria-disabled", "true");
  await page.getByRole("combobox", { name: "Type a command" }).fill("fleet");
  await page.getByRole("combobox", { name: "Type a command" }).press("Enter");
  await expect(page).toHaveURL(/\/admin$/);
});

test("g o navigates to Overview; g f (Stage 2) does nothing", async ({ page }) => {
  await open(page, "/admin/system");
  await page.keyboard.press("g");
  await page.keyboard.press("f");
  await expect(page).toHaveURL(/\/admin\/system$/);
  await page.keyboard.press("g");
  await page.keyboard.press("o");
  await expect(page).toHaveURL(/\/admin$/);
});

test("? opens the help overlay", async ({ page }) => {
  await open(page);
  await page.keyboard.press("?");
  await expect(page.getByRole("heading", { name: "Keyboard shortcuts" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: "Keyboard shortcuts" })).toBeHidden();
});

test("the confirm dialog needs the phrase typed before it enables", async ({ page }) => {
  await open(page, "/admin/system");
  await page.getByRole("button", { name: "Specimen action" }).click();
  const confirm = page.getByRole("dialog").getByRole("button", { name: "Specimen action" });
  await expect(confirm).toBeDisabled();
  const input = page.getByRole("dialog").getByRole("textbox");
  await input.fill("confirm");
  await expect(confirm).toBeDisabled();
  await input.fill("CONFIRM");
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(page.getByText("Confirmation passed. No action was taken.")).toBeVisible();
});

test("the action button states its role before the click", async ({ page }) => {
  await open(page, "/admin/system");
  await expect(page.getByText("Requires owner")).toBeVisible();
});

test("a sparkline with no data renders the empty state, not a line", async ({ page }) => {
  await open(page, "/admin/system");
  await expect(page.getByRole("img", { name: "Specimen series: no data" })).toBeVisible();
  await expect(page.locator("svg.mc-spark")).toHaveCount(0);
});

test("structure: landmarks, names and a visible focus ring", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("main")).toHaveCount(1);
  for (const el of await page.locator(".mc-root button, .mc-root a, .mc-root input").all()) {
    const name = (await el.getAttribute("aria-label")) || (await el.innerText()).trim();
    expect(name.length, "interactive element without an accessible name").toBeGreaterThan(0);
  }
  await page.keyboard.press("Tab");
  const outline = await page.evaluate(() => getComputedStyle(document.activeElement as Element).outlineStyle);
  expect(outline).not.toBe("none");
});

for (const width of [320, 1440, 2560]) {
  test(`no horizontal overflow or tile shift at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow).toBe(false);
    const heights = await page.locator(".mc-tile").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
    expect(new Set(heights).size).toBe(1);
  });
}
}

if (ON) registerShellSpecs();
