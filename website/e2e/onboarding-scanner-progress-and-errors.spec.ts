/**
 * Onboarding PR 3: "scanner progress and errors"
 * (docs/onboarding-audit/05-synthesis.md §3 Progress / Errors, §7 PR 3).
 *
 * Proof, in white and black at 1440 and 390 (the four matrix projects):
 *   - aria-valuenow never exceeds the modules finished and never decreases;
 *     the locked catalogue never moves it (it read 118 of 122 before any
 *     module finished until this PR);
 *   - the module names are the progressbar's accessible description;
 *   - an error fixture shows one sentence, its code and a next step, and no
 *     `{` anywhere on the page (every SSE error printed its raw JSON);
 *   - "Sign in to fix" shows only while sales are open, and is a 24 px target;
 *   - no price or checkout link while the sales switch is loading or
 *     unreadable (500): the cannot-tell line instead (review of #6505);
 *   - the playground copy fixes (glyphs not emoji, no "battle-tested",
 *     the retention line instead of "We store nothing", a repository-only
 *     label, one badge statement).
 *
 * The scan stream is a fixture the test drives event by event: an init
 * script answers fetch("/api/playground/scan/stream") with a ReadableStream
 * the spec writes into, so the page is observed between events, exactly as
 * a slow scan arrives. No live host is touched.
 *
 * Run: cd website && PLAYWRIGHT_PORT=3470 npx playwright test e2e/onboarding-scanner-progress-and-errors.spec.ts --workers=1
 */
import { expect, test, type Page } from "@playwright/test";
import { expectNoHorizontalScroll, expectTapTargets, gotoInTheme, mockSalesStatusPaused, projectOf, saveScreen, TAP_TARGET_MIN } from "./helpers/onboarding";
import { expectNoBannedHues, expectNoLightSurfacesInBlack, expectWordBesideEveryGlyph } from "./helpers/design-law";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const scanError = require("../app/lib/scan-error") as {
  scanErrorView: (code: string, opts?: { retryAt?: string }) => { code: string; sentence: string; retry: boolean; local: boolean };
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { SHARE_RETENTION } = require("../app/lib/share-retention") as { SHARE_RETENTION: string };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const salesPause = require("../app/lib/sales-pause") as { SALES_UNKNOWN_LINE: string };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { TIERS } = require("../app/lib/scan-modules/types") as { TIERS: Record<string, string[]> };

const SPEC = "onboarding-scanner-progress-and-errors";
const REPO = "https://github.com/expressjs/express";
const FREE = TIERS.quick;
const CATALOGUE = 122;
const START = { totalModules: CATALOGUE, freeModules: FREE.length, modules: FREE, repoUrl: REPO };

/** A completed result shaped like the stream's `complete` event, with one finding and a signed-out viewer. */
const COMPLETE = {
  status: "complete", repo_url: REPO, tier: "quick",
  modules: [
    { name: "syntax", status: "passed", checks: 12, issues: 0, duration: 40 },
    { name: "lint", status: "failed", checks: 30, issues: 3, duration: 55, severity: "warning" },
  ],
  totalModules: CATALOGUE, freeModules: FREE.length, totalIssues: 3, duration: 95,
  healthScore: null, grade: "-", gradeColor: "",
  blockingCount: 0, warningCount: 3, infoCount: 0, countLabel: "0 blocking, 3 warnings (fixture)",
  resultHeader: "expressjs/express @ fixture · report fixture-3", scopeLabel: "fixture scope",
  topFindings: [{ module: "lint", message: "lib/router.js:12 no-var", severity: "warning" }],
  upgradeNote: "", shareToken: null,
  viewer: { signedIn: false, canSignIn: true, canFix: false },
};

type Pushable = string | Record<string, unknown>;
interface StubState {
  requests: number;
  ended: string[];
  history: Array<{ now: number; ended: number }>;
  push: ((event: string, data: Pushable) => void) | null;
  close: (() => void) | null;
}
type StubWindow = Window & { __scan: StubState; __scanHttp?: { status: number; body: string; headers?: Record<string, string> } };

/**
 * Runs in the page before any of its scripts. Answers the scan stream with a
 * stream the spec controls, and records every aria-valuenow the progressbar
 * shows beside how many distinct modules had finished at that moment.
 */
function installStreamStub() {
  const w = window as unknown as StubWindow;
  const realFetch = window.fetch.bind(window);
  const enc = new TextEncoder();
  w.__scan = { requests: 0, ended: [], history: [], push: null, close: null };
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.includes("/api/playground/scan/stream")) return realFetch(input, init);
    w.__scan.requests += 1;
    if (w.__scanHttp) {
      const h = w.__scanHttp;
      return Promise.resolve(new Response(h.body, { status: h.status, headers: h.headers }));
    }
    let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
    w.__scan.push = (event, data) => {
      if (event === "module:end" && typeof data === "object" && typeof data.name === "string" && !w.__scan.ended.includes(data.name)) {
        w.__scan.ended.push(data.name);
      }
      ctrl?.enqueue(enc.encode(`event: ${event}\ndata: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`));
    };
    w.__scan.close = () => ctrl?.close();
    return Promise.resolve(new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }));
  };
  const record = () => {
    for (const el of Array.from(document.querySelectorAll('[role="progressbar"]'))) {
      const now = Number(el.getAttribute("aria-valuenow"));
      const last = w.__scan.history[w.__scan.history.length - 1];
      if (!last || last.now !== now) w.__scan.history.push({ now, ended: w.__scan.ended.length });
    }
  };
  new MutationObserver(record).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-valuenow"] });
}

const push = (page: Page, event: string, data: Pushable) =>
  page.evaluate(([e, d]) => (window as unknown as StubWindow).__scan.push?.(e as string, d as Pushable), [event, data] as const);
const closeStream = (page: Page) => page.evaluate(() => (window as unknown as StubWindow).__scan.close?.());
const requests = (page: Page) => page.evaluate(() => (window as unknown as StubWindow).__scan.requests);

async function startScan(page: Page): Promise<void> {
  const before = await requests(page);
  await page.getByLabel("GitHub repository URL to scan", { exact: true }).fill(REPO);
  await page.getByRole("button", { name: /Scan Now/ }).click();
  await expect.poll(() => requests(page), { message: "the page asked for exactly one stream" }).toBe(before + 1);
}

async function mockSalesStatusOpen(page: Page): Promise<void> {
  await page.route("**/api/sales-status", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", headers: { "Cache-Control": "no-store" }, body: JSON.stringify({ paused: false }) }));
}

/** The design law on the whole content region, for the states this PR owns. */
async function expectDesignLaw(page: Page, theme: "white" | "black", where: string): Promise<void> {
  const main = page.locator("main");
  await expectNoBannedHues(main, where);
  await expectWordBesideEveryGlyph(main, where);
  if (theme === "black") await expectNoLightSurfacesInBlack(main, where);
  await expectTapTargets(page, TAP_TARGET_MIN.wcag, where);
  await expectNoHorizontalScroll(page, where);
}

/**
 * The result state: every target at least 24 px and no sideways scroll (the
 * gated fix prompts appear here). The hue law is not asserted on the result
 * yet: its module cards still use the green / amber pass-warn palette, which
 * predates this PR and is reported for its own change.
 */
async function expectResultTargets(page: Page, where: string): Promise<void> {
  await expectTapTargets(page, TAP_TARGET_MIN.wcag, where);
  await expectNoHorizontalScroll(page, where);
}

// `next dev` compiles /playground on first request; a loaded machine needs time.
test.describe.configure({ timeout: 300_000 });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(installStreamStub);
});

test("progress counts finished modules only, never decreases, and is described by the module names", async ({ page }, testInfo) => {
  const { theme } = projectOf(testInfo);
  await mockSalesStatusPaused(page);
  await gotoInTheme(page, "/playground", theme);
  await startScan(page);

  await push(page, "start", START);
  const bar = page.getByRole("progressbar", { name: "Modules finished" });
  await expect(bar).toHaveAttribute("aria-valuenow", "0");
  await expect(bar).toHaveAttribute("aria-valuemax", String(FREE.length));
  await expect(bar).toHaveAttribute("aria-valuetext", `0 of ${FREE.length} modules done`);
  await expect(bar).toHaveAccessibleDescription(new RegExp(FREE.join("[\\s\\S]*")));

  // The locked catalogue arrives first. It is not the free suite: it never moves the bar.
  for (let i = 0; i < CATALOGUE - FREE.length; i++) await push(page, "module:locked", { name: `locked${i}`, category: "fixture" });
  await push(page, "module:end", { name: FREE[0], status: "passed", checks: 12, issues: 0, duration: 40, severity: "error" });
  await expect(bar).toHaveAttribute("aria-valuenow", "1");
  // A repeated end for the same module is not a second module.
  await push(page, "module:end", { name: FREE[0], status: "passed", checks: 12, issues: 0, duration: 40, severity: "error" });
  await push(page, "module:end", { name: FREE[1], status: "failed", checks: 30, issues: 3, duration: 55, severity: "warning" });
  await expect(bar).toHaveAttribute("aria-valuenow", "2");
  await expect(page.locator(`[data-module="${FREE[1]}"]`)).toContainText("3 warnings");
  await expect(page.locator(`[data-module="${FREE[2]}"]`)).toContainText("running");
  await expect(page.locator("[data-scan-progress]")).toContainText(`${CATALOGUE - FREE.length} modules are not in the free suite`);
  await expect(page.locator("[data-scan-progress]")).not.toContainText("%");

  await expectDesignLaw(page, theme, "running scan");
  await saveScreen(page, testInfo, SPEC, "1-running");

  // A module that threw is "failed to run", never "passed".
  await push(page, "module:end", { name: FREE[2], status: "failed", checks: 0, issues: 1, duration: 5, severity: "error" });
  await push(page, "module:end", { name: FREE[3], status: "passed", checks: 9, issues: 0, duration: 20, severity: "warning" });
  await expect(bar).toHaveAttribute("aria-valuenow", String(FREE.length));
  await expect(page.locator(`[data-module="${FREE[2]}"]`)).toContainText("failed to run");

  const history = await page.evaluate(() => (window as unknown as StubWindow).__scan.history);
  expect(history.length, "the progressbar was observed").toBeGreaterThan(1);
  for (let i = 0; i < history.length; i++) {
    expect(history[i].now, `step ${i}: valuenow ${history[i].now} > ${history[i].ended} finished`).toBeLessThanOrEqual(history[i].ended);
    if (i > 0) expect(history[i].now, `step ${i}: valuenow decreased`).toBeGreaterThanOrEqual(history[i - 1].now);
  }

  // Complete: the result replaces the progress. Sales are paused, so no fix prompt.
  await push(page, "complete", COMPLETE);
  await closeStream(page);
  await expect(page.getByRole("heading", { level: 2, name: COMPLETE.countLabel })).toBeVisible();
  await expect(bar).toHaveCount(0);
  await expect(page.getByText("lib/router.js:12 no-var")).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in to fix" })).toHaveCount(0);
  await expect(page.getByText("Fix This PR")).toHaveCount(0);
  // One badge statement.
  await expect(page.getByText("This free scan does not update it.")).toHaveCount(1);
  await expect(page.getByText(/updates after every scan/)).toHaveCount(0);
  await expect(page.getByText(/\$\d{2,3}\b/)).toHaveCount(0);
  await expectResultTargets(page, "result, sales paused");
  await saveScreen(page, testInfo, SPEC, "2-result-paused");
});

test("control: with sales open, the signed-out visitor is offered Sign in to fix", async ({ page }, testInfo) => {
  const { theme } = projectOf(testInfo);
  await mockSalesStatusOpen(page);
  await gotoInTheme(page, "/playground", theme);
  await startScan(page);
  await push(page, "start", START);
  await push(page, "complete", COMPLETE);
  await closeStream(page);
  await expect(page.getByRole("heading", { level: 2, name: COMPLETE.countLabel })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in to fix" })).toBeVisible();
  // Control for the cannot-tell cases below: with sales open the prices show.
  await expect(page.getByRole("link", { name: "Full Scan — $99" })).toBeVisible();
  // The result state is where the gated prompts appear: every target ≥ 24 px.
  await expectResultTargets(page, "result, sales open");
  await saveScreen(page, testInfo, SPEC, "2-result-open");
});

/** Shows the result with the sales switch in a state that is neither open nor paused. */
async function resultWithSalesSwitch(page: Page, theme: "white" | "black", answer: "500" | "never"): Promise<void> {
  await page.route("**/api/sales-status", (route) =>
    answer === "500"
      ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) })
      : new Promise<void>(() => { /* never answered: the switch stays "loading" */ }));
  await gotoInTheme(page, "/playground", theme);
  await startScan(page);
  await push(page, "start", START);
  await push(page, "complete", COMPLETE);
  await closeStream(page);
  await expect(page.getByRole("heading", { level: 2, name: COMPLETE.countLabel })).toBeVisible();
}

async function expectNothingSold(page: Page): Promise<void> {
  await expect(page.getByText(/\$\d{2,3}\b/), "no price while the switch cannot be read").toHaveCount(0);
  await expect(page.locator('a[href^="/checkout"]'), "no checkout link while the switch cannot be read").toHaveCount(0);
  await expect(page.getByRole("link", { name: "Sign in to fix" })).toHaveCount(0);
  await expect(page.getByText("Fix This PR")).toHaveCount(0);
}

test("sales switch unreadable (500): no price, the cannot-tell line instead", async ({ page }, testInfo) => {
  const { theme } = projectOf(testInfo);
  await resultWithSalesSwitch(page, theme, "500");
  await expect(page.locator('[data-sales-gate="unknown"]')).toBeVisible();
  await expect(page.locator('[data-sales-gate="unknown"]')).toContainText(salesPause.SALES_UNKNOWN_LINE);
  await expectNothingSold(page);
  await expectResultTargets(page, "result, sales cannot tell");
  await saveScreen(page, testInfo, SPEC, "2-result-cannot-tell");
});

test("sales switch never answers (loading): no price", async ({ page }, testInfo) => {
  const { theme } = projectOf(testInfo);
  await resultWithSalesSwitch(page, theme, "never");
  await expectNothingSold(page);
});

const ERROR_FIXTURES: Array<{ name: string; data: Pushable; code: string; retryAt?: string }> = [
  { name: "private-or-missing", code: "private-or-missing", data: { code: "private-or-missing", error: 'Cannot access acme/private ({"status":404})' } },
  { name: "host-credential", code: "host-credential", data: { code: "host-credential", error: '{"error":"GateTest\'s git-host credential was rejected (401)"}' } },
  { name: "rate-limit", code: "rate-limit", retryAt: "2026-10-15T10:00:00Z", data: { code: "rate-limit", error: "x", retryAt: "2026-10-15T10:00:00Z" } },
  { name: "timeout", code: "timeout", data: { code: "timeout", error: "x" } },
  // A server that predates the code, and a payload that is not even JSON: never printed.
  { name: "legacy-raw-json", code: "scan-failed", data: { error: '{"message":"Cannot access acme/app (boom)"}' } },
  { name: "not-json", code: "scan-failed", data: "not json {oops}" },
];

test("each error is one sentence, its code on the panel and a next step; the page never shows a brace", async ({ page }, testInfo) => {
  const { theme } = projectOf(testInfo);
  await mockSalesStatusPaused(page);
  await gotoInTheme(page, "/playground", theme);
  const alert = page.locator("#playground-scan-error");

  for (const fx of ERROR_FIXTURES) {
    await startScan(page);
    await push(page, "start", START);
    await push(page, "error", fx.data);
    const view = scanError.scanErrorView(fx.code, { retryAt: fx.retryAt });
    await expect(alert, fx.name).toHaveAttribute("role", "alert");
    await expect(alert, fx.name).toContainText(view.sentence);
    // The code is carried on the panel for support, never printed (ScanErrorPanel).
    await expect(page.locator("main [data-scan-error]"), fx.name).toHaveAttribute("data-scan-error", view.code);
    await expect(page.locator("main [data-scan-error]").locator(alert), `${fx.name}: the alert is inside the coded panel`).toHaveCount(1);
    const text = await page.locator("main").innerText();
    expect(text.includes(`code: ${view.code}`), `${fx.name}: the page prints its code:\n${text}`).toBe(false);
    expect((await page.locator("main [data-scan-error]").innerText()).includes("code:"), `${fx.name}: the panel prints a code`).toBe(false);
    expect(text.includes("{"), `${fx.name}: the page shows a brace:\n${text}`).toBe(false);
    if (view.local) await expect(page.getByRole("button", { name: "Copy local scan command" }), fx.name).toBeVisible();
    await expect(page.getByRole("button", { name: "Try again" }), fx.name).toHaveCount(view.retry ? 1 : 0);
    await expect(page.getByLabel("GitHub repository URL to scan", { exact: true })).toHaveAttribute("aria-describedby", "playground-scan-error");
    if (["private-or-missing", "host-credential", "rate-limit", "timeout"].includes(fx.name)) {
      await expectDesignLaw(page, theme, `error ${fx.name}`);
      await saveScreen(page, testInfo, SPEC, `3-error-${fx.name}`);
    }
  }

  // The next step works: Try again opens one new stream for the same repository.
  const before = await requests(page);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => requests(page)).toBe(before + 1);
  await push(page, "start", START);
  await expect(page.getByRole("progressbar", { name: "Modules finished" })).toBeVisible();
  await expect(alert).toHaveCount(0);

  // A stream that ends with no result is stream-ended, not a silent nothing.
  await closeStream(page);
  await expect(alert).toContainText(scanError.scanErrorView("stream-ended").sentence);

  // A proxy's error page before any event: the status picks the code, its body is never shown.
  await page.evaluate(() => { (window as unknown as StubWindow).__scanHttp = { status: 504, body: "<html>{gateway}</html>" }; });
  await startScan(page);
  await expect(alert).toContainText(scanError.scanErrorView("timeout").sentence);
  expect((await page.locator("main").innerText()).includes("{")).toBe(false);
});

test("a URL that is not a GitHub repository is refused in place, before any request", async ({ page }, testInfo) => {
  const { theme } = projectOf(testInfo);
  await mockSalesStatusPaused(page);
  await gotoInTheme(page, "/playground", theme);
  const input = page.getByLabel("GitHub repository URL to scan", { exact: true });
  await input.fill("https://example.com/");
  await page.getByRole("button", { name: /Scan Now/ }).click();
  const alert = page.locator("#playground-scan-error");
  await expect(alert).toContainText(scanError.scanErrorView("bad-url").sentence);
  await expect(page.locator("main [data-scan-error]")).toHaveAttribute("data-scan-error", "bad-url");
  await expect(alert).not.toContainText("bad-url");
  await expect(input).toHaveAttribute("aria-invalid", "true");
  await expect(input).toHaveAttribute("aria-describedby", "playground-scan-error");
  expect(await requests(page), "no scan was requested").toBe(0);
  await expectDesignLaw(page, theme, "bad url");
});

test("the playground copy: glyphs not emoji, no banned words, the retention line, a repository-only label", async ({ page }, testInfo) => {
  const { theme } = projectOf(testInfo);
  await mockSalesStatusPaused(page);
  await gotoInTheme(page, "/playground", theme);
  const main = page.locator("main");
  const text = await main.innerText();
  for (const banned of ["⚡", "🎯", "🔒", "battle-tested", "We store nothing", "Nothing stored", "Live ·", "website URL"]) {
    expect(text.includes(banned), `"${banned}" is still on /playground`).toBe(false);
  }
  await expect(page.getByLabel("GitHub repository URL to scan", { exact: true })).toBeVisible();
  await expect(main.getByRole("heading", { name: `Link works for ${SHARE_RETENTION}`, exact: true })).toBeVisible();
  await expectDesignLaw(page, theme, "/playground before a scan");
  await saveScreen(page, testInfo, SPEC, "0-start");
});
