import { test, expect } from "@playwright/test";
import {
  domOutline,
  expectNoHorizontalScroll,
  expectTapTargets,
  gotoInTheme,
  mockSalesStatusPaused,
  outlineDiff,
  projectOf,
  saveScreen,
  TAP_TARGET_MIN,
} from "./helpers/onboarding";
import {
  deadHrefs,
  expectNone,
  glyphsWithoutWords,
  hrefsIn,
  lightSurfacesInBlack,
  warmOrGreenColours,
} from "./helpers/design-law";
import { FIRST_SCAN_SUITE, npxCommand } from "../app/lib/cli-invocation";
import { appInstallUrl } from "../app/lib/github-app-permissions";

/**
 * Onboarding PR 8 (docs/onboarding-audit/05-synthesis.md §7): the quickstart,
 * the CLI and the wizard tell one baseline story. On every page a visitor
 * reads between the first scan and the first gated pull request:
 *
 *   - no retired vocabulary: the bare `gatetest --baseline ` flag, the
 *     in-repo `bin/gatetest.js` path, "private beta" (the App is public);
 *   - no href that is dead: internal routes answer the local server, and
 *     external ones are on the reviewed list below, never the curl
 *     installer or the unlisted Marketplace Action (both 404 today);
 *   - the design law: no warm or green colour, a word beside every glyph,
 *     no light surface in black, one DOM in both themes, no sideways
 *     scroll, tap targets of at least 24 px.
 *
 * /connect does not exist on main yet (synthesis §2 plans it); it joins
 * PAGES in the PR that creates it.
 */
const SPEC = "onboarding-one-baseline-vocabulary";

const PAGES = [
  { path: "/quickstart", name: "quickstart" },
  { path: "/docs/baseline", name: "docs-baseline" },
  { path: "/developers", name: "developers" },
  { path: "/github/setup", name: "github-setup" },
] as const;

const RETIRED: [RegExp, string][] = [
  [/gatetest --baseline /, "the bare --baseline flag"],
  [/bin\/gatetest\.js/, "a path inside this repository"],
  [/private beta/i, "private beta"],
];

/** External links reviewed by hand on 2026-10-08 (the App page answers 200 signed out). */
const KNOWN_EXTERNAL = [appInstallUrl()];
/** Answer 404 today: the product repository is private and the Action is not listed (one fixture list, onboarding 1a). */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const KNOWN_DEAD = (require("./fixtures/private-routes.cjs") as { PRIVATE_ROUTES: readonly { pattern: RegExp }[] })
  .PRIVATE_ROUTES.map((r) => r.pattern);

test.describe("onboarding: one baseline vocabulary", () => {
  test.beforeEach(async ({ page }) => {
    await mockSalesStatusPaused(page);
  });

  for (const p of PAGES) {
    test(`${p.path}: one vocabulary, live links, design law`, async ({ page }, testInfo) => {
      test.setTimeout(240_000);
      const { theme } = projectOf(testInfo);
      await gotoInTheme(page, p.path, theme);
      await expect(page.locator("main h1").first()).toBeVisible();

      const text = await page.locator("body").innerText();
      for (const [re, what] of RETIRED) expect(text, `${p.path} still shows ${what}`).not.toMatch(re);

      const hrefs = await hrefsIn(page);
      expect(hrefs.length, `${p.path} has no links in <main>: the href check would pass vacuously`).toBeGreaterThan(0);
      expectNone(await deadHrefs(page, hrefs, { knownExternal: KNOWN_EXTERNAL, knownDead: KNOWN_DEAD }), `${p.path} dead or unknown hrefs`);

      expectNone(await warmOrGreenColours(page), `${p.path} warm or green colours in ${theme}`);
      expectNone(await glyphsWithoutWords(page), `${p.path} glyphs with no word beside them`);
      if (theme === "black") expectNone(await lightSurfacesInBlack(page), `${p.path} light surfaces in black`);
      await expectNoHorizontalScroll(page, `${p.path} in ${testInfo.project.name}`);
      await expectTapTargets(page, TAP_TARGET_MIN.wcag, `${p.path} in ${testInfo.project.name}`);
      await saveScreen(page, testInfo, SPEC, p.name);
    });

    test(`${p.path}: the same DOM in white and black`, async ({ page }, testInfo) => {
      test.setTimeout(240_000); // four loads; a cold `next dev` compile can take a minute each
      const { width } = projectOf(testInfo);
      await gotoInTheme(page, p.path, "white");
      const white = await domOutline(page);
      await gotoInTheme(page, p.path, "black");
      const black = await domOutline(page);
      expect(white.length, `${p.path} outline is suspiciously small`).toBeGreaterThan(30);
      const diff = outlineDiff(white, black, [`white-${width}`, `black-${width}`]);
      expect(diff, diff ?? "").toBeNull();
    });
  }

  test("the quickstart's first step is the npx command, and the key step is optional", async ({ page }, testInfo) => {
    const { theme } = projectOf(testInfo);
    await gotoInTheme(page, "/quickstart", theme);
    const steps = page.getByRole("list", { name: "Quickstart steps" }).locator(":scope > li");
    await expect(steps.first().getByRole("heading", { level: 2 })).toHaveText("Scan on your machine");

    const firstCommand = (await page.locator("main code").first().innerText()).replace(/^\$\s*/, "").trim();
    expect(firstCommand, "the first command on the page").toBe(npxCommand(`--suite ${FIRST_SCAN_SUITE}`));
    await expect(steps.first().getByRole("button", { name: /Copy first scan command/ })).toBeVisible();

    const last = steps.last();
    await expect(last).toContainText("Optional");
    await expect(last).toContainText("model provider key");
    expect(await last.locator("a[href]").count(), "the optional key step links to no vendor").toBe(0);
    await expect(page.locator("main")).not.toContainText("⚠");
    const order = await steps.locator("h2").allInnerTexts();
    expect(order).toEqual([
      "Scan on your machine",
      "Connect the repository",
      "Capture a baseline",
      "Open your first pull request",
      "Auto-fix with a model provider key",
    ]);
  });

  test("/docs/baseline names the three stages and which switch each door reads", async ({ page }, testInfo) => {
    const { theme } = projectOf(testInfo);
    await gotoInTheme(page, "/docs/baseline", theme);
    const h2 = await page.locator("main h2").allInnerTexts();
    expect(h2.slice(0, 3)).toEqual(["1. Capture a baseline", "2. Report only, until a date", "3. Enforce on new findings"]);
    const table = page.getByRole("table");
    await expect(table.getByRole("columnheader")).toHaveText(["Switch", "CLI and CI line", "GitHub App"]);
    await expect(table.getByRole("rowheader")).toHaveCount(3);
    await expect(page.locator("main")).toContainText(npxCommand("baseline --init"));
  });

  test("controls: the shared checks see a warm colour, a lone glyph and a white card", async ({ page }) => {
    await page.setContent(`<html><head><style>:root{--surface-solid:#121a18}</style></head><body>
      <main>
        <p style="color:#dc2626">blocked</p>
        <span>■</span><span>■ blocking</span>
        <div style="background:#ffffff">card</div>
        <a class="btn-cta" style="background:#e8eeeb;color:#0b1210">Install</a>
        <p style="color:#0f766e">accent stays allowed</p>
      </main><aside style="color:#111">
        <p data-finding style="color:#ffb020">7 blocking</p><div data-finding><i class="hm-found-mark" style="background:#ffb020"></i></div>
        <div class="hm-plate" data-finding style="border:1px solid #ffb020"><code style="color:#ffb020">card text</code></div>
        <p data-finding style="color:#16a34a">green finding</p><p style="color:#ffb020">no finding</p>
      </aside></body></html>`);
    expect(await warmOrGreenColours(page)).toEqual([expect.stringContaining("warm")]);
    const found = [...new Set((await warmOrGreenColours(page, "aside")).map((o) => o.replace(/ border-\w+-color .*\(/, " border (").replace(/ color .*\(/, " (").replace(/ \d+°/, "")))];
    expect(found).toEqual(['div "card text" border (warm)', 'code "card text" (warm)', 'p "green finding" (green)', 'p "no finding" (warm)']);
    expect(await glyphsWithoutWords(page)).toEqual([expect.stringContaining('"■"')]);
    expect(await lightSurfacesInBlack(page)).toEqual([expect.stringContaining('"card"')]);
  });
});
