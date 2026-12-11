import { test, expect, type Page } from "@playwright/test";

// /admin/launch on the control plane (ADR-015 A18), flag ON (server started with GATETEST_CONSOLE=1).
// Retargets the retired hn-launch cases: a failed job says Failed and never claims "no new comments",
// and an unread thread says Not read. The read model is a page.route stub, so no database is involved.

const ON = process.env.GATETEST_ADMIN_PASSWORD && process.env.GATETEST_CONSOLE === "1";
const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });
const metrics = { state: "not_checked", reason: "fixture" };
const read = (jobs: unknown[]) => json({ state: "ok", data: { jobs, metrics } });

async function open(page: Page, jobs: unknown[]) {
  const res = await page.request.post("/api/admin/auth", { data: { password: process.env.GATETEST_ADMIN_PASSWORD } });
  expect(res.status()).toBe(200);
  await page.route("**/api/control/launch", (r) => r.fulfill(read(jobs)));
  await page.goto("/admin/launch");
  await expect(page.getByRole("heading", { level: 1, name: "Launch" })).toBeVisible();
}

if (ON) {
  test("Launch: a failed poll says Failed and never claims there are no new comments", async ({ page }) => {
    await open(page, [{ id: 1, kind: "launch_poll", state: "failed", result: null, lastError: "Hacker News did not answer: upstream", createdAt: new Date().toISOString() }]);
    await expect(page.getByRole("status").filter({ hasText: "Failed: Hacker News did not answer" })).toBeVisible();
    await expect(page.locator("body")).not.toContainText("No new comments to reply to");
  });

  test("Launch: a thread never polled says Not read, and polling needs a story and a step-up", async ({ page }) => {
    await open(page, []);
    await expect(page.locator("body")).toContainText("Not read: this thread has not been polled yet");
    await expect(page.getByRole("button", { name: "Poll thread" })).toBeDisabled();
    await expect(page.locator("body")).toContainText("Requires operator and step-up");
  });

  test("Launch: a finished poll with nothing new may say so, and a queued job shows Working", async ({ page }) => {
    const done = { id: 2, kind: "launch_poll", state: "done", lastError: null, createdAt: new Date().toISOString(), result: { drafts: [], polledAt: "now", storyMeta: { title: "A fixture story" }, stats: { totalCommentsInThread: 3, overPerPollCap: 0 } } };
    await open(page, [done]);
    await expect(page.getByText("No new comments to reply to")).toBeVisible();
    await page.unroute("**/api/control/launch");
    await page.route("**/api/control/launch", (r) => r.fulfill(read([{ ...done, id: 3, state: "queued", result: null }, done])));
    await page.reload();
    await expect(page.getByText("Working: a launch job is queued or running.")).toBeVisible();
    await expect(page.getByText("No new comments to reply to")).toHaveCount(0);
  });
}
