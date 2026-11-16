import { test, expect, type Page } from "@playwright/test";

// Mission Control S0: GATETEST_CONSOLE picks what /admin is. The flag is read
// by the SERVER, so each state needs its own server: run this file once with
// GATETEST_CONSOLE unset and once with GATETEST_CONSOLE=1 (same value exported
// to this process; the config's server inherits it). A case for the other
// state is not registered at all (a skip would read as a pass).
//
// The legacy shell's landmark is AdminShell.tsx's
// <aside aria-label="Admin sections">, role complementary (it has been since
// e361df4f); the spec first asked for a navigation of that name, which never
// existed, and the admin sign-in 503 hid that until 2026-11-11.

const ON = process.env.GATETEST_CONSOLE === "1";
const PASSWORD = process.env.GATETEST_ADMIN_PASSWORD;

async function signIn(page: Page) {
  expect(PASSWORD, "GATETEST_ADMIN_PASSWORD is not set").toBeTruthy();
  const res = await page.request.post("/api/admin/auth", { data: { password: PASSWORD } });
  expect(res.status(), "local test admin sign-in").toBe(200);
}

if (!ON) test.describe("flag off", () => {

  test("/admin is the legacy admin", async ({ page }) => {
    await signIn(page);
    await page.goto("/admin");
    await expect(page.locator(".mc-root")).toHaveCount(0);
    await expect(page.getByRole("complementary", { name: "Admin sections" })).toBeVisible();
  });

  test("the console routes answer 404", async ({ page }) => {
    await signIn(page);
    const res = await page.goto("/admin/overview");
    expect(res?.status()).toBe(404);
  });
});

if (ON) test.describe("flag on", () => {

  test("/admin renders the console shell", async ({ page }) => {
    await signIn(page);
    await page.goto("/admin");
    await expect(page.getByRole("navigation", { name: "Console sections" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  });

  test("/admin/legacy is the old panel, unchanged", async ({ page }) => {
    await signIn(page);
    await page.goto("/admin/legacy");
    await expect(page.locator(".mc-root")).toHaveCount(0);
    await expect(page.getByRole("complementary", { name: "Admin sections" })).toBeVisible();
  });
});
