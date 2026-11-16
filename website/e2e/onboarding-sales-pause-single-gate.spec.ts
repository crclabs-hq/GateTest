/**
 * Onboarding PR 5 — one sales-pause check for every paid prompt
 * (docs/onboarding-audit/05-synthesis.md §3 Paid, §7 PR 5).
 *
 * GET /api/sales-status is stubbed, so the journey proves the pages, not the
 * server switch (tests/sales-pause.test.js pins that). Three answers:
 *   paused  — no page renders a price, "Unlock", "See pricing", "Sign in to
 *             fix" or "charged upfront"; the paused line shows where the
 *             prompt was;
 *   open    — the same prompts come back (so the paused run is not vacuous);
 *   unknown — the status read fails: still nothing paid, and the line says
 *             "cannot tell" instead of "paused".
 *
 * Every view runs in white and black at 1440×900 and 390×844. Under the
 * onboarding project matrix (white-1440 … black-390), each project runs only
 * its own combination; under the single default project, all four run.
 *
 * Fixtures only: scan results, the signed-in session and the sales answer are
 * all stubbed in the browser. Nothing here reaches a live host or Stripe.
 *
 * /dashboard sits behind the sign-in gate in proxy.ts, so its view needs a
 * session cookie signed with the dev server's SESSION_SECRET. Run the dev
 * server with a throwaway local value and pass the same value here as
 * E2E_SESSION_SECRET; without it the dashboard view is skipped (and the run
 * says so), never faked.
 */
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { THEME_STORAGE_KEY } from "../app/components/ThemeToggle";
import { CUSTOMER_COOKIE_NAME, signCustomerSession } from "../app/lib/customer-session";
import { SALES_PAUSED_LINE, SALES_PAUSED_MESSAGE, SALES_UNKNOWN_LINE } from "../app/lib/sales-pause";
import { encodeShareData } from "../app/lib/web-scan-share";

const SPEC = "onboarding-sales-pause-single-gate";
const SESSION_SECRET = process.env.E2E_SESSION_SECRET || "";

type Theme = "white" | "black";
type Width = 1440 | 390;
type Answer = "paused" | "open" | "unknown";

const COMBOS: { theme: Theme; width: Width }[] = [
  { theme: "white", width: 1440 },
  { theme: "black", width: 1440 },
  { theme: "white", width: 390 },
  { theme: "black", width: 390 },
];
const VIEWPORT: Record<Width, { width: number; height: number }> = { 1440: { width: 1440, height: 900 }, 390: { width: 390, height: 844 } };
const SCHEME: Record<Theme, "light" | "dark"> = { white: "light", black: "dark" };

/** A price is "$" then a digit. A bare "$" also appears in `${{ secrets.X }}` workflow snippets, which sell nothing. */
const SELLING: { label: string; re: RegExp }[] = [
  { label: "a price", re: /\$\s?\d/ },
  { label: "Unlock", re: /\bUnlock\b/ },
  { label: "See pricing", re: /See pricing/i },
  { label: "Sign in to fix", re: /Sign in to fix/i },
  { label: "charged upfront", re: /charged upfront/i },
];

// ─── fixtures ────────────────────────────────────────────────────────────

const WEB_RESULT = {
  targetUrl: "https://fixture.example",
  scannedAt: "2026-10-08T00:00:00.000Z",
  duration: 4200,
  healthScore: { score: 71, grade: "C", summary: "Fixture: three issues shown, two more in the full report." },
  totalFindings: 5,
  totalClusters: 5,
  errorCount: 1,
  warningCount: 4,
  infoCount: 0,
  preview: true,
  findings: [
    { severity: "error", title: "Missing Content-Security-Policy header", body: "", module: "webHeaders", ruleKey: "webHeaders:csp" },
    { severity: "warning", title: "Cookie without SameSite", body: "", module: "cookieSecurity", ruleKey: "cookieSecurity:samesite" },
    { severity: "warning", title: "Image without alt text", body: "", module: "accessibility", ruleKey: "accessibility:img-alt" },
  ],
  runtime: null,
  paywall: { remainingCount: 2, fullReportPriceUsd: 29, fullReportCadence: "one-shot", ctaUrl: "/checkout?tier=web_scan" },
};

const PREVIEW_TRUNCATED = {
  ok: true,
  repo: "fixture/repo",
  durationMs: 3100,
  moduleSummary: [{ module: "secrets", status: "failed", issues: 7 }],
  findings: Array.from({ length: 5 }, (_, i) => ({ module: "secrets", severity: "error", file: `src/f${i}.js`, line: i + 1, message: `fixture finding ${i + 1}` })),
  total: 7,
  truncated: true,
  nextStep: { message: "Showing the top 5 of 7. Run the CLI locally to see every finding, or scan again on /playground." },
};

// `modulesRun` is the API's own list of what ran; PreviewResults counts it
// for the "[PASS] N modules" line (the typed "all 4 modules" was retired by
// onboarding PR 12 — the count comes from the engine, never from copy).
const PREVIEW_CLEAN = { ...PREVIEW_TRUNCATED, moduleSummary: [{ module: "secrets", status: "passed", issues: 0 }], findings: [], total: 0, truncated: false, modulesRun: ["syntax", "secrets", "codeQuality"] };

// ─── the views: where each paid prompt lives, and what proves it when open ─

interface View {
  name: string;
  url: () => string;
  /** Stubs this view needs besides the sales answer. */
  stub?: (page: Page) => Promise<void>;
  /** Something free that is always on the page once it has rendered. */
  ready: (page: Page) => Promise<void>;
  /** The paid prompt, visible only while sales are open. */
  openProof: (page: Page) => Promise<void>;
  /** The gate shows its line here when closed (false: the prompt just disappears). */
  note: boolean;
  /** Which SELLING labels apply (the /pricing table keeps its prices by design: only its lede is gated). */
  selling?: string[];
}

async function stubPreview(page: Page, body: object) {
  await page.route("**/api/scan/preview", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) })
      : route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ modulesRun: ["syntax", "secrets", "codeQuality"] }) }));
}

const VIEWS: View[] = [
  {
    name: "web-result",
    url: () => `/web?s=${encodeShareData(WEB_RESULT)}`,
    ready: async (page) => { await expect(page.getByRole("heading", { name: "Top issues — free preview" })).toBeVisible(); },
    openProof: async (page) => {
      await expect(page.getByRole("link", { name: /Unlock for \$29/ })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Honest pricing" })).toBeAttached();
    },
    note: true,
  },
  {
    name: "scan-preview-truncated",
    url: () => "/scan/preview?repo=https://github.com/fixture/repo",
    stub: (page) => stubPreview(page, PREVIEW_TRUNCATED),
    ready: async (page) => { await expect(page.getByText("2 more issues not shown")).toBeVisible({ timeout: 60_000 }); },
    openProof: async (page) => { await expect(page.getByRole("link", { name: /See full results — from \$29/ })).toBeVisible(); },
    note: true,
  },
  {
    name: "scan-preview-clean",
    url: () => "/scan/preview?repo=https://github.com/fixture/repo",
    stub: (page) => stubPreview(page, PREVIEW_CLEAN),
    ready: async (page) => { await expect(page.getByText("[PASS] 3 modules — no issues found")).toBeVisible({ timeout: 60_000 }); },
    openProof: async (page) => { await expect(page.getByRole("link", { name: /Run full scan — \$99/ })).toBeVisible(); },
    note: false,
  },
  {
    name: "github-setup",
    url: () => "/github/setup",
    ready: async (page) => { await expect(page.getByText("See results in your PR")).toBeVisible(); },
    openProof: async (page) => { await expect(page.getByText("Go deeper (optional, paid)")).toBeVisible(); },
    note: false,
  },
  {
    name: "github-installed",
    url: () => "/github/installed",
    ready: async (page) => { await expect(page.getByText("What happens next")).toBeVisible(); },
    openProof: async (page) => { await expect(page.getByText(/From \$199 per scan/)).toBeVisible(); },
    note: false,
  },
  {
    name: "dashboard",
    url: () => "/dashboard",
    stub: async (page) => {
      test.skip(!SESSION_SECRET, "E2E_SESSION_SECRET is not set: /dashboard needs a session signed with the dev server's SESSION_SECRET");
      const customer = { login: "fixture-user", email: "fixture@example.com" };
      const base = test.info().project.use.baseURL || "http://localhost:3000";
      await page.context().addCookies([
        { name: CUSTOMER_COOKIE_NAME, value: signCustomerSession(customer.login, customer.email, SESSION_SECRET, undefined, true), url: base },
      ]);
      await page.route("**/api/auth/me", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(customer) }));
      await page.route("**/api/dashboard", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ scans: [], customer }) }));
    },
    ready: async (page) => { await expect(page.getByText("No scans yet")).toBeVisible(); },
    openProof: async (page) => {
      await expect(page.getByRole("link", { name: "Scan Your First Repo" })).toHaveAttribute("href", "/#pricing");
      await expect(page.getByRole("link", { name: "New Scan" })).toHaveAttribute("href", "/#pricing");
    },
    note: false,
  },
  {
    name: "checkout",
    url: () => "/checkout?tier=full",
    ready: async (page) => { await expect(page.getByRole("link", { name: /Back to GateTest/ })).toBeVisible(); },
    openProof: async (page) => {
      await expect(page.getByText("$99", { exact: true })).toBeVisible();
      await expect(page.getByLabel("Which repository should we scan?")).toBeVisible();
    },
    note: true,
  },
  {
    name: "pricing-lede",
    url: () => "/pricing",
    ready: async (page) => { await expect(page.getByRole("heading", { name: "GateTest pricing" })).toBeVisible(); },
    // Since 804731d5 (2026-11-13) /pricing is rendered on the server from the
    // switch (lib/sales-state.ts), not from the browser's /api/sales-status
    // read, and this e2e server runs with the switch at its default, paused.
    // So a client answer of "open" must NOT reopen the lede: the page keeps
    // saying paused and never says "charged upfront". (The server-open
    // rendering is pinned by tests/scan-cta.test.js.)
    openProof: async (page) => {
      await expect(page.getByText(SALES_PAUSED_LINE).first()).toBeVisible();
      await expect(page.getByText(/charged upfront/)).toHaveCount(0);
    },
    note: false,
    selling: ["charged upfront"],
  },
];

// ─── pages that carry no paid prompt ─────────────────────────────────────
//
// /quickstart was a VIEW here when this spec landed (onboarding PR 5,
// 8b17a4ff, 2026-10-08): it rendered a SalesGate with "See pricing →" and a
// "Config & suppression" link, and the view pinned both. The same day,
// onboarding PR 8 (985c69a4, GitHub PR #997) rewrote the page on purpose —
// first result, connect, baseline, first PR, the key as an optional last
// step — and that rewrite removed the SalesGate and its paid prompt and
// renders the next-step link as "Config and suppression". The view then
// failed 8× (every combo × paused/open) on main from 2026-10-23 until this
// change: its `ready` waited for a link that no longer exists, and its
// `openProof` for a prompt the product no longer makes. A page without a
// paid prompt is not a sales-pause view, so it is not pinned as one. What
// it IS pinned to: it sells nothing, even with sales open, and no gate
// region is rendered. If a paid prompt returns to /quickstart it must be
// gated — this test fails, and the page moves back into VIEWS.

interface UngatedPage {
  name: string;
  url: string;
  /** Something the page always renders once it has: the steps list by its own label (also pinned by onboarding-one-baseline-vocabulary). */
  ready: (page: Page) => Promise<void>;
}

const UNGATED: UngatedPage[] = [
  {
    name: "quickstart",
    url: "/quickstart",
    ready: async (page) => { await expect(page.getByRole("list", { name: "Quickstart steps" })).toBeVisible(); },
  },
];

// ─── helpers ─────────────────────────────────────────────────────────────

/** Serve GET /api/sales-status with one answer; count the asks so "never checked" cannot pass. */
async function stubSales(page: Page, answer: Answer): Promise<() => number> {
  let n = 0;
  await page.route("**/api/sales-status", (route) => {
    n += 1;
    if (answer === "unknown") return route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
    const body = answer === "paused" ? { paused: true, message: SALES_PAUSED_MESSAGE } : { paused: false };
    return route.fulfill({ status: 200, contentType: "application/json", headers: { "Cache-Control": "no-store" }, body: JSON.stringify(body) });
  });
  return () => n;
}

async function openThemed(page: Page, url: string, theme: Theme) {
  const dataTheme = SCHEME[theme];
  await page.emulateMedia({ colorScheme: dataTheme });
  await page.addInitScript(([k, v]) => { try { localStorage.setItem(k, v); } catch { /* private mode: the media emulation still applies */ } }, [THEME_STORAGE_KEY, dataTheme] as const);
  // DOM ready, not "load": the gate and every prompt are client-rendered and
  // asserted below with their own waits; "load" also waits on fonts and
  // images a cold dev server can take minutes to serve.
  // A cold `next dev` can replace the first navigation with a full reload
  // once it finishes compiling (ERR_ABORTED); one retry absorbs that.
  const res = await page.goto(url, { waitUntil: "domcontentloaded" })
    .catch((e: Error) => (/ERR_ABORTED/.test(e.message) ? page.goto(url, { waitUntil: "domcontentloaded" }) : Promise.reject(e)));
  expect(res?.status() ?? 0, `${url} answered HTTP ${res?.status()}`).toBeLessThan(400);
  await expect(page.locator("html")).toHaveAttribute("data-theme", dataTheme);
}

async function visibleText(page: Page): Promise<string> {
  return page.evaluate(() => document.body.innerText);
}

/** The shared §7 assertions on the gate's own output (the `[data-sales-gate]` lines). */
async function gateRegionChecks(page: Page, theme: Theme) {
  const report = await page.evaluate((black) => {
    const parse = (c: string) => (c.match(/[\d.]+/g) || []).map(Number);
    const hueOf = ([r, g, b]: number[]) => {
      const R = r / 255, G = g / 255, B = b / 255, max = Math.max(R, G, B), min = Math.min(R, G, B), d = max - min;
      if (d === 0) return { h: 0, s: 0 };
      const l = (max + min) / 2, s = d / (1 - Math.abs(2 * l - 1));
      let h = max === R ? ((G - B) / d) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
      h *= 60; if (h < 0) h += 360;
      return { h, s };
    };
    const banned = (c: string) => {
      const v = parse(c);
      if (v.length < 3 || (v.length > 3 && v[3] === 0)) return false;
      const { h, s } = hueOf(v);
      if (s < 0.25) return false;
      return h < 65 || h >= 330 || (h >= 80 && h < 170); // red/orange/amber/yellow, or green
    };
    const lum = (c: string) => { const [r, g, b] = parse(c).map((x) => x / 255); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const notes = Array.from(document.querySelectorAll<HTMLElement>("[data-sales-gate]"));
    const problems: string[] = [];
    for (const note of notes) {
      const glyph = note.querySelector('[aria-hidden="true"]')?.textContent?.trim() || "";
      const words = (note.innerText || "").replace(glyph, "").trim();
      if (!glyph || words.split(/\s+/).length < 3) problems.push(`glyph "${glyph}" without words`);
      for (const el of [note, ...Array.from(note.querySelectorAll<HTMLElement>("*"))]) {
        const cs = getComputedStyle(el);
        for (const prop of ["color", "background-color", "border-top-color"] as const) {
          if (banned(cs.getPropertyValue(prop))) problems.push(`${el.tagName.toLowerCase()} ${prop} ${cs.getPropertyValue(prop)}`);
        }
        const bg = parse(cs.backgroundColor);
        if (black && bg.length >= 3 && !(bg.length > 3 && bg[3] === 0) && lum(cs.backgroundColor) > 0.2) {
          problems.push(`light background ${cs.backgroundColor} in black`);
        }
      }
    }
    // Controls the closed state adds (checkout's "Run the free scan") meet 24 px.
    for (const a of Array.from(document.querySelectorAll<HTMLElement>("[data-sales-gate] ~ a, [data-sales-gate] a"))) {
      const r = a.getBoundingClientRect();
      if (r.width < 24 || r.height < 24) problems.push(`tap target ${a.innerText} ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    // The footer's line is server-rendered from the switch on every page (804731d5);
    // `pageStates` is the page's own gate notes, the ones the browser's answer drives.
    const own = notes.filter((n) => !n.closest("footer"));
    return { count: notes.length, states: notes.map((n) => n.dataset.salesGate), pageStates: own.map((n) => n.dataset.salesGate), problems };
  }, theme === "black");
  expect(report.problems, report.problems.join("\n")).toEqual([]);
  return report;
}

async function expectNoHorizontalScroll(page: Page, where: string) {
  const o = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  expect(o.sw, `${where}: page scrolls sideways (${o.sw} > ${o.cw})`).toBeLessThanOrEqual(o.cw);
}

function saveScreen(page: Page, testInfo: TestInfo, name: string) {
  const dir = path.join(__dirname, "__screens__", SPEC);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.png`);
  return page.screenshot({ path: file, fullPage: true, animations: "disabled" }).then(() => testInfo.attach(name, { path: file, contentType: "image/png" }));
}

// ─── the journey ─────────────────────────────────────────────────────────

for (const { theme, width } of COMBOS) {
  const combo = `${theme}-${width}`;
  test.describe(combo, () => {
    test.use({
      viewport: VIEWPORT[width],
      colorScheme: SCHEME[theme],
      ...(width === 390 ? { isMobile: true, hasTouch: true } : {}),
    });

    test.beforeEach(async ({ page }, testInfo) => {
      const m = /^(white|black)-(1440|390)$/.exec(testInfo.project.name);
      test.skip(!!m && testInfo.project.name !== combo, `the ${testInfo.project.name} project runs its own combination`);
      // Fixtures only: nothing leaves the local server, and nothing may start a checkout.
      await page.route(/^https?:\/\/(?!localhost[:/]|127\.0\.0\.1[:/])/, (route) => route.abort());
      await page.route("**/api/checkout", (route) => route.abort());
    });

    for (const view of VIEWS) {
      for (const answer of ["paused", "open"] as const) {
        test(`${view.name} · sales ${answer}`, async ({ page }, testInfo) => {
          const asks = await stubSales(page, answer);
          const checkoutPosts: string[] = [];
          page.on("request", (r) => { if (r.url().includes("/api/checkout")) checkoutPosts.push(r.url()); });
          if (view.stub) await view.stub(page);

          await openThemed(page, view.url(), theme);
          await view.ready(page);
          await expect.poll(asks, { message: "the page never asked /api/sales-status" }).toBeGreaterThan(0);
          // Let the gate's answer render (the sales stub answers at once).
          await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);

          if (answer === "open") {
            await view.openProof(page);
          } else {
            const text = await visibleText(page);
            const labels = view.selling ?? SELLING.map((s) => s.label);
            for (const s of SELLING.filter((x) => labels.includes(x.label))) {
              const hit = text.match(s.re);
              expect(hit, `${view.name} (${combo}) shows ${s.label} while paused: "${hit?.[0]}"`).toBeNull();
            }
            if (view.note) await expect(page.getByText(SALES_PAUSED_LINE).first()).toBeVisible();
            expect(checkoutPosts, "a paused page must not start a checkout").toEqual([]);
            if (view.name === "dashboard") {
              await expect(page.getByRole("link", { name: "Scan Your First Repo" })).toHaveAttribute("href", "/playground");
            }
          }

          const gate = await gateRegionChecks(page, theme);
          if (answer === "paused" && view.note) expect(gate.states.every((s) => s === "paused")).toBe(true);
          await expectNoHorizontalScroll(page, `${view.name} ${combo}`);
          await saveScreen(page, testInfo, `${combo}-${view.name}-${answer}`);
        });
      }
    }

    // No paid prompt at all: nothing to pause, nothing sold while open.
    for (const view of UNGATED) {
      test(`${view.name} · no paid prompt (ungated since onboarding PR 8, 985c69a4)`, async ({ page }, testInfo) => {
        await stubSales(page, "open");
        const checkoutPosts: string[] = [];
        page.on("request", (r) => { if (r.url().includes("/api/checkout")) checkoutPosts.push(r.url()); });
        await openThemed(page, view.url, theme);
        await view.ready(page);
        await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
        const text = await visibleText(page);
        for (const s of SELLING) {
          const hit = text.match(s.re);
          expect(hit, `${view.name} (${combo}) shows ${s.label} without a sales gate: "${hit?.[0]}"`).toBeNull();
        }
        expect(checkoutPosts, "an ungated page must not start a checkout").toEqual([]);
        // The footer carries the server-rendered pause line on every page (804731d5,
        // Footer.tsx); "no paid prompt" is about the page's own content.
        await expect(page.locator("main [data-sales-gate]"), "no gate region on a page with no paid prompt").toHaveCount(0);
        await expectNoHorizontalScroll(page, `${view.name} ${combo}`);
        await saveScreen(page, testInfo, `${combo}-${view.name}-ungated`);
      });
    }

    // Cannot tell: the status read fails. Still nothing paid, and the line says so.
    for (const name of ["web-result", "checkout"]) {
      const view = VIEWS.find((v) => v.name === name)!;
      test(`${view.name} · sales status unreadable`, async ({ page }, testInfo) => {
        const asks = await stubSales(page, "unknown");
        await openThemed(page, view.url(), theme);
        await view.ready(page);
        await expect.poll(asks).toBeGreaterThan(0);
        await expect(page.getByText(SALES_UNKNOWN_LINE).first()).toBeVisible();
        const text = await visibleText(page);
        for (const s of SELLING) expect(text.match(s.re), `${view.name} shows ${s.label} when it cannot tell`).toBeNull();
        const gate = await gateRegionChecks(page, theme);
        expect(gate.pageStates.length, "the page's own gate note is missing").toBeGreaterThan(0);
        expect(gate.pageStates.every((s) => s === "unknown")).toBe(true);
        await expectNoHorizontalScroll(page, `${view.name} ${combo}`);
        await saveScreen(page, testInfo, `${combo}-${view.name}-unknown`);
      });
    }
  });
}
