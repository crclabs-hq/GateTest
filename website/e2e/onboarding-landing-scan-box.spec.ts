import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { expectOneDarkTheme } from "./helpers/onboarding";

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
const PRIVATE_REPO = /(github\.com|githubusercontent\.com)\/crclabs-hq\/gatetest(?![-\w])|github\.com\/marketplace\/actions\/gatetest/i;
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

/**
 * Hues the design law bans, in degrees: red, orange, amber, yellow, green.
 * Takes the `rgba(r, g, b, a)` string `computedColours` produces: every CSS
 * colour on the page is first converted to sRGB through a canvas, so oklch(),
 * oklab(), lab(), color() and hex reach this as rgba, never as a string the
 * regex below cannot read.
 */
function bannedHue(rgba: string): string | null {
  const m = rgba.match(/^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/);
  if (!m) throw new Error(`bannedHue takes rgb()/rgba(), got "${rgba}": convert it first`);
  const [r, g, b] = [m[1], m[2], m[3]].map((v) => Number(v) / 255);
  const a = m[4] === undefined ? 1 : Number(m[4]);
  if (a <= 0.02) return null; // transparent (a 5% tint is still a tint)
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

type Colour = { el: string; prop: string; value: string; rgba: string | null; inFinding: boolean };

/**
 * Every colour a visitor can see on the page, as computed by the browser and
 * converted to sRGB: color, background-color and background-image (gradient
 * stops), the four border sides, outline, text-decoration, box-shadow and
 * text-shadow, SVG fill and stroke, on each visible element and on its
 * ::before / ::after, plus input placeholders. `rgba: null` means the canvas
 * could not read the value: the caller fails on it, never skips it.
 */
async function computedColours(page: Page): Promise<Colour[]> {
  return page.evaluate(() => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const cache = new Map<string, string | null>();
    const toRgba = (css: string): string | null => {
      if (cache.has(css)) return cache.get(css)!;
      // An unparseable fillStyle is ignored, so set two different sentinels:
      // a value that leaves both in place was not read.
      let read = false;
      for (const sentinel of ["#010203", "#040506"]) {
        ctx.fillStyle = sentinel;
        ctx.fillStyle = css;
        if (ctx.fillStyle !== sentinel) read = true;
      }
      let out: string | null = null;
      if (read) {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
        out = `rgba(${r}, ${g}, ${b}, ${+(a / 255).toFixed(3)})`;
      }
      cache.set(css, out);
      return out;
    };
    // Computed values hold resolved functions (no var()), and none nests parens.
    const TOKEN = /(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^()]*\)|#[0-9a-f]{3,8}\b/gi;
    const out: { el: string; prop: string; value: string; rgba: string | null; inFinding: boolean }[] = [];
    // DESIGN.md section 2: amber means a finding and nothing else. An element
    // is a finding when it, or an ancestor, carries data-finding.
    let inFinding = false;
    const describe = (el: Element, pseudo = "") =>
      `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}.${String(el.getAttribute("class") || "").split(/\s+/).slice(0, 3).join(".")}${pseudo}`;
    const push = (where: string, prop: string, value: string) => {
      if (!value || value === "none") return;
      for (const token of value.match(TOKEN) || []) out.push({ el: where, prop, value: token, rgba: toRgba(token), inFinding });
    };
    const walk = (where: string, cs: CSSStyleDeclaration, svg: boolean) => {
      push(where, "color", cs.color);
      push(where, "background-color", cs.backgroundColor);
      push(where, "background-image", cs.backgroundImage);
      for (const side of ["Top", "Right", "Bottom", "Left"] as const) {
        const w = cs.getPropertyValue(`border-${side.toLowerCase()}-width`);
        const st = cs.getPropertyValue(`border-${side.toLowerCase()}-style`);
        if (parseFloat(w) > 0 && st !== "none" && st !== "hidden") push(where, `border-${side.toLowerCase()}-color`, cs.getPropertyValue(`border-${side.toLowerCase()}-color`));
      }
      if (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) push(where, "outline-color", cs.outlineColor);
      if (cs.textDecorationLine && cs.textDecorationLine !== "none") push(where, "text-decoration-color", cs.textDecorationColor);
      push(where, "box-shadow", cs.boxShadow);
      push(where, "text-shadow", cs.textShadow);
      if (svg) {
        push(where, "fill", cs.fill);
        push(where, "stroke", cs.stroke);
      }
    };
    for (const el of Array.from(document.querySelectorAll("body *"))) {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (r.width === 0 || r.height === 0 || cs.visibility === "hidden" || cs.display === "none") continue;
      inFinding = el.closest("[data-finding]") !== null;
      walk(describe(el), cs, el instanceof SVGElement);
      for (const pseudo of ["::before", "::after"]) {
        const ps = getComputedStyle(el, pseudo);
        if (ps.content === "none" || ps.content === "normal" || ps.display === "none") continue;
        walk(describe(el, pseudo), ps, false);
      }
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        push(describe(el, "::placeholder"), "color", getComputedStyle(el, "::placeholder").color);
      }
    }
    return out;
  });
}

/**
 * Green is banned everywhere. Red, orange, amber and yellow are banned
 * everywhere EXCEPT inside an element marked data-finding (DESIGN.md: amber
 * means a finding and nothing else).
 */
function breaksTheLaw(c: Colour): boolean {
  const hue = c.rgba ? bannedHue(c.rgba) : null;
  if (!hue) return false;
  return hue === "green" || !c.inFinding;
}

/** The colours on the page the design law bans, and any the canvas could not read. */
async function warmOrGreen(page: Page) {
  const all = await computedColours(page);
  return {
    banned: all.filter(breaksTheLaw).map((c) => ({ ...c, hue: bannedHue(c.rgba!) })),
    unread: all.filter((c) => !c.rgba),
    count: all.length,
  };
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
        // One dark theme under either OS preference: no stamp, dark scheme, dark ground.
        await expectOneDarkTheme(page, `/ under a ${theme.colorScheme} OS`);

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

        const colours = await warmOrGreen(page);
        expect(colours.count, "the walk read colours at all").toBeGreaterThan(100);
        expect(colours.unread, "every colour converts to sRGB (none is skipped as unreadable)").toEqual([]);
        expect(colours.banned, "no green anywhere, and no red, orange, amber or yellow outside a data-finding element").toEqual([]);
        // The page really does carry amber, and all of it is inside a finding (the other half of the control).
        const amber = (await computedColours(page)).filter((c) => c.rgba && bannedHue(c.rgba) === "amber" || c.rgba && bannedHue(c.rgba) === "orange");
        expect(amber.length, "the page draws findings in amber").toBeGreaterThan(0);
        expect(amber.filter((c) => !c.inFinding), "every amber colour is inside a data-finding element").toEqual([]);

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
  expect(bannedHue("rgba(245, 158, 11, 0.05)")).toBe("orange"); // a 5% tint is still a tint
  expect(() => bannedHue("oklch(0.769 0.188 70.08)")).toThrow(); // never read silently as "no hue"
});

// The control for the whole walk, not only the classifier: the hues the
// design law bans, written the way Tailwind v4 and hand CSS write them
// (oklch, oklab, lab, color(), hex, gradients, shadows, outlines, pseudo-
// elements, SVG, placeholders), must each be reported, and the accent and
// the greys must not be.
test("the colour walk reads oklch, oklab, lab, color(), gradients, shadows, outlines and pseudo-elements", async ({ page }) => {
  await page.setContent(`<!doctype html><html><head><style>
    div, span, svg, input { display: block; width: 40px; height: 20px; margin: 4px; }
    #pseudo::before { content: ""; display: block; width: 10px; height: 10px; background: oklch(0.723 0.219 149.579); }
    #ph::placeholder { color: oklch(0.795 0.184 86.047); }
  </style></head><body>
    <div id="amber-bg" style="background-color: oklch(0.769 0.188 70.08)"></div>
    <div id="amber-tint" style="background-color: oklch(0.769 0.188 70.08 / 0.05)"></div>
    <div id="gradient" style="background-image: linear-gradient(to right in oklab, oklch(0.769 0.188 70.08 / 0.2) 0%, transparent 100%)"></div>
    <div id="shadow" style="box-shadow: 0 0 0 3px oklab(0.628 0.225 0.126)"></div>
    <div id="outline" style="outline: 2px solid color(srgb 0.92 0.8 0.1)"></div>
    <div id="border-left" style="border-left: 3px solid #16a34a"></div>
    <span id="lab-text" style="color: lab(55 70 60)">x</span>
    <span id="underline" style="text-decoration: underline; text-decoration-color: oklch(0.637 0.237 25.331)">x</span>
    <div id="pseudo"></div>
    <input id="ph" placeholder="x">
    <svg id="svg" viewBox="0 0 10 10"><rect id="rect" width="10" height="10" style="fill: oklch(0.637 0.237 25.331)"/></svg>
    <div id="accent" style="background-color: oklch(0.6 0.118 184.704); color: oklch(0.21 0.034 264.665); border: 1px solid oklch(0.872 0.01 258.338)"></div>
  </body></html>`);
  const { banned, unread } = await warmOrGreen(page);
  expect(unread).toEqual([]);
  const hit = (id: string, prop: string) => banned.some((c) => c.el.includes(`#${id}`) && c.prop === prop);
  for (const [id, prop] of [
    ["amber-bg", "background-color"],
    ["amber-tint", "background-color"],
    ["gradient", "background-image"],
    ["shadow", "box-shadow"],
    ["outline", "outline-color"],
    ["border-left", "border-left-color"],
    ["lab-text", "color"],
    ["underline", "text-decoration-color"],
    ["pseudo", "background-color"],
    ["ph", "color"],
    ["rect", "fill"],
  ]) expect(hit(id, prop), `${id} ${prop} is reported`).toBe(true);
  expect(banned.filter((c) => c.el.includes("#accent")), "teal accent, ink and grey are not").toEqual([]);
});

// The amber rule needs both halves of its control pair (Doctrine #3): a real
// finding passes, a planted amber that is not a finding fails, and green fails
// even inside a finding.
test("amber is allowed inside data-finding and nowhere else; green is never allowed", async ({ page }) => {
  await page.setContent(`<!doctype html><html><head><style>
    div, span { display: block; width: 40px; height: 20px; margin: 4px; }
  </style></head><body>
    <div id="finding" data-finding><span id="finding-child" style="background-color: rgb(240, 138, 60)"></span></div>
    <div id="finding-self" data-finding style="background-color: rgb(240, 138, 60)"></div>
    <div id="not-finding" style="background-color: rgb(240, 138, 60)"></div>
    <div id="not-finding-red" style="background-color: rgb(220, 38, 38)"></div>
    <div id="green-in-finding" data-finding style="background-color: rgb(5, 150, 105)"></div>
    <div id="blue" style="background-color: rgb(61, 116, 245)"></div>
  </body></html>`);
  const { banned } = await warmOrGreen(page);
  const ids = new Set(banned.map((c) => c.el.match(/#([\w-]+)/)?.[1]));
  expect(ids.has("finding-child"), "amber inside a finding passes").toBe(false);
  expect(ids.has("finding-self"), "amber on the finding itself passes").toBe(false);
  expect(ids.has("not-finding"), "a planted amber that is not a finding fails").toBe(true);
  expect(ids.has("not-finding-red"), "red that is not a finding fails").toBe(true);
  expect(ids.has("green-in-finding"), "green fails even inside a finding").toBe(true);
  expect(ids.has("blue"), "the brand blue is never flagged").toBe(false);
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
