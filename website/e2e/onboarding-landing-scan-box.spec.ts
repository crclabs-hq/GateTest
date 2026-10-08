import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

/**
 * Onboarding PR 1b — "Hero scan box, one primary action, no dead links on /"
 * (docs/onboarding-audit/05-synthesis.md §3 Landing, §7 PR 1b).
 *
 * Runs in White and Black (emulated prefers-color-scheme, no stored choice)
 * at 1440x900 and 390x844. Every journey runs on fixtures: the scan stream
 * is a recorded SSE body, never a live clone.
 *
 * Point BASE_URL at a built site (`next build && next start`) so "every
 * href returns 200" is a statement about the build that ships.
 */

const THEMES = [
  { name: "white", colorScheme: "light" as const },
  { name: "black", colorScheme: "dark" as const },
];
const VIEWPORTS = [
  { name: "1440", width: 1440, height: 900 },
  { name: "390", width: 390, height: 844 },
];
const SCREENS = path.join(__dirname, "__screens__", "onboarding-landing-scan-box");
const PRIVATE_REPO = /(github\.com|githubusercontent\.com)\/crclabs-hq\/gatetest/i;
const PRIMARY = ".v2-btn-primary, .btn-cta, .btn-primary";

// The fixture SSE the playground reads: start, two finished modules, complete.
const FIXTURE_RESULT = {
  status: "complete",
  repo_url: "https://github.com/expressjs/express",
  tier: "quick",
  modules: [
    { name: "syntax", status: "passed", checks: 12, issues: 0, duration: 40 },
    { name: "lint", status: "failed", checks: 30, issues: 2, duration: 55, severity: "warning" },
  ],
  totalModules: 4,
  freeModules: 4,
  totalIssues: 2,
  duration: 95,
  healthScore: null,
  grade: "-",
  gradeColor: "",
  blockingCount: 0,
  warningCount: 2,
  infoCount: 0,
  countLabel: "0 blocking, 2 warnings (fixture)",
  resultHeader: "expressjs/express @ fixture · report fixture-1",
  scopeLabel: "fixture: 2 of 4 modules",
  topFindings: [],
  upgradeNote: "",
  shareToken: null,
};
const SSE = [
  ["start", { totalModules: 4, freeModules: 4 }],
  ["module:end", FIXTURE_RESULT.modules[0]],
  ["module:end", FIXTURE_RESULT.modules[1]],
  ["complete", FIXTURE_RESULT],
]
  .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  .join("");

/** Hues the design law bans, in degrees: red, orange, amber, yellow, green. */
function bannedHue(rgba: string): string | null {
  const m = rgba.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/);
  if (!m) return null;
  const [r, g, b] = [m[1], m[2], m[3]].map((v) => Number(v) / 255);
  const a = m[4] === undefined ? 1 : Number(m[4]);
  if (a < 0.1) return null;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  if (d === 0) return null;
  const s = d / (1 - Math.abs(2 * l - 1));
  if (s < 0.25 || l < 0.12 || l > 0.92) return null; // greys, near-black, near-white
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  // 165-200 is teal/cyan: the site's single accent (owner restyle parked, §8).
  if (h >= 345 || h < 15) return "red";
  if (h < 40) return "orange";
  if (h < 55) return "amber";
  if (h < 75) return "yellow";
  if (h < 165) return "green";
  return null;
}

async function computedColours(page: Page) {
  return page.evaluate(() => {
    const out: { el: string; prop: string; value: string }[] = [];
    const describe = (el: Element) =>
      `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}.${String(el.getAttribute("class") || "").split(/\s+/).slice(0, 3).join(".")}`;
    for (const el of Array.from(document.querySelectorAll("body *"))) {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (r.width === 0 || r.height === 0 || cs.visibility === "hidden" || cs.display === "none") continue;
      const props: [string, string][] = [["color", cs.color], ["background-color", cs.backgroundColor]];
      if (parseFloat(cs.borderTopWidth) > 0) props.push(["border-color", cs.borderTopColor]);
      if (el instanceof SVGElement) props.push(["fill", cs.fill], ["stroke", cs.stroke]);
      for (const [prop, value] of props) out.push({ el: describe(el), prop, value });
    }
    return out;
  });
}

async function visibleTargets(page: Page) {
  return page.evaluate(() => {
    const out: { el: string; w: number; h: number }[] = [];
    for (const el of Array.from(document.querySelectorAll("a[href], button, input, select, textarea, [role=button], summary"))) {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (r.width === 0 || r.height === 0 || cs.visibility === "hidden") continue;
      out.push({ el: `${el.tagName.toLowerCase()} "${(el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 40)}"`, w: Math.round(r.width), h: Math.round(r.height) });
    }
    return out;
  });
}

for (const theme of THEMES) {
  for (const vp of VIEWPORTS) {
    test.describe(`/ in ${theme.name} at ${vp.name}`, () => {
      test.use({ colorScheme: theme.colorScheme, viewport: { width: vp.width, height: vp.height } });

      test("scan box above the fold, one primary, no warm or green colour, 24px targets, no sideways scroll", async ({ page }) => {
        await page.goto("/", { waitUntil: "networkidle" });
        await expect(page.locator("html")).not.toHaveAttribute("data-theme", /./);

        const input = page.getByLabel("Repository or website URL");
        await expect(input).toBeVisible();
        const box = await input.boundingBox();
        expect(box, "the input has a box").not.toBeNull();
        expect(box!.y + box!.height, "the input sits in the first viewport").toBeLessThanOrEqual(vp.height);

        const primaries = page.locator(PRIMARY).filter({ visible: true });
        await expect(primaries).toHaveCount(1);
        await expect(primaries.first()).toHaveText(/^\s*Scan\s*$/);
        await expect(page.getByRole("link", { name: "Install the GitHub App" })).toBeVisible();
        await expect(page.getByRole("button", { name: "Copy the npx command" })).toBeVisible();

        const scroll = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(scroll, "no horizontal scroll").toBeLessThanOrEqual(0);

        const small = (await visibleTargets(page)).filter((t) => t.w < 24 || t.h < 24);
        expect(small, "every visible target is at least 24px").toEqual([]);

        const warm = (await computedColours(page))
          .map((c) => ({ ...c, hue: bannedHue(c.value) }))
          .filter((c) => c.hue);
        expect(warm, "no red, orange, amber, yellow or green").toEqual([]);

        fs.mkdirSync(SCREENS, { recursive: true });
        await page.screenshot({ path: path.join(SCREENS, `${theme.name}-${vp.name}.png`) });
      });

      test("the expressjs/express chip starts a scan that reaches the result heading (fixture SSE)", async ({ page }) => {
        let streamed = 0;
        await page.route("**/api/playground/scan/stream", async (route) => {
          streamed++;
          expect(route.request().postDataJSON()).toEqual({ repo_url: "https://github.com/expressjs/express" });
          await route.fulfill({ status: 200, headers: { "Content-Type": "text/event-stream" }, body: SSE });
        });
        await page.goto("/", { waitUntil: "networkidle" });
        await page.getByRole("link", { name: "expressjs/express" }).click();
        await expect(page).toHaveURL(/\/playground\?repo=https%3A%2F%2Fgithub\.com%2Fexpressjs%2Fexpress$/);
        await expect(page.getByRole("heading", { level: 2, name: FIXTURE_RESULT.countLabel })).toBeVisible();
        expect(streamed, "exactly one scan request").toBe(1);
        await page.screenshot({ path: path.join(SCREENS, `${theme.name}-${vp.name}-result.png`) });
      });

      test("typing a website routes to /web and an unusable entry says why without leaving", async ({ page }) => {
        await page.route("**/api/web/scan/stream", (route) => route.fulfill({ status: 503, body: "{}" }));
        await page.route("**/api/web/scan", (route) => route.fulfill({ status: 503, body: "{}" }));
        await page.goto("/", { waitUntil: "networkidle" });
        const input = page.getByLabel("Repository or website URL");
        await input.fill("localhost:3000");
        await input.press("Enter");
        // Next's route announcer is also role="alert"; the hero's own message is the one the input names.
        const alert = page.locator("#hero-scan-error");
        await expect(alert).toHaveAttribute("role", "alert");
        await expect(alert).toHaveText("Use a public address, like https://example.com.");
        await expect(input).toHaveAttribute("aria-describedby", "hero-scan-error");
        await expect(input).toHaveAttribute("aria-invalid", "true");
        await expect(page).toHaveURL(/\/$/);
        await input.fill("example.com");
        await input.press("Enter");
        await expect(page).toHaveURL(/\/web\?url=https%3A%2F%2Fexample\.com%2F$/);
      });
    });
  }
}

// A colour check that reports silence needs its own positive control (Doctrine #3).
test("the banned-hue classifier catches the hues it bans and spares ink, greys and the teal accent", () => {
  expect(bannedHue("rgb(220, 38, 38)")).toBe("red"); // the old --danger
  expect(bannedHue("rgb(217, 119, 6)")).toBe("orange"); // the old --warning
  expect(bannedHue("rgb(251, 191, 36)")).toBe("amber"); // the old dark --v2-warn
  expect(bannedHue("rgb(5, 150, 105)")).toBe("green"); // the old --success
  expect(bannedHue("rgb(52, 211, 153)")).toBe("green"); // the old dark --v2-ok
  expect(bannedHue("rgb(15, 118, 110)")).toBeNull(); // --accent, light
  expect(bannedHue("rgb(20, 184, 166)")).toBeNull(); // --accent, dark
  expect(bannedHue("rgb(17, 24, 39)")).toBeNull(); // ink
  expect(bannedHue("rgba(220, 38, 38, 0)")).toBeNull(); // transparent
});

test.describe("every href on /", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("returns 200 on this build and none points at the private repository", async ({ page, request }) => {
    await page.goto("/", { waitUntil: "networkidle" });
    const hrefs = await page.evaluate(() =>
      Array.from(new Set(Array.from(document.querySelectorAll("a[href]")).map((a) => a.getAttribute("href") || ""))),
    );
    expect(hrefs.length).toBeGreaterThan(20);

    const origin = new URL(page.url()).origin;
    const failures: string[] = [];
    for (const href of hrefs) {
      if (PRIVATE_REPO.test(href)) failures.push(`${href}: points at the private repository`);
      if (href.startsWith("#")) {
        const id = decodeURIComponent(href.slice(1));
        if (!(await page.locator(`[id="${id}"]`).count())) failures.push(`${href}: no element with that id`);
        continue;
      }
      if (/^mailto:/.test(href)) continue;
      const url = new URL(href, origin);
      if (url.origin !== origin) continue; // external: host-checked above, never fetched (fixtures, not live hosts)
      const res = await request.get(url.href, { maxRedirects: 5 });
      if (res.status() !== 200) failures.push(`${href}: HTTP ${res.status()}`);
    }
    expect(failures).toEqual([]);
  });
});
