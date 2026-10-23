/**
 * Onboarding PR 1a, "private-links-hidden" (docs/onboarding-audit/05-synthesis.md §7).
 *
 *   Proof: with `actionPublic=false`, no rendered href on `/`, `/connect`,
 *   `/quickstart` or the footer matches the private repo, the Marketplace
 *   action or the sample-report path. Hrefs are checked against a fixture
 *   list of known routes, not fetched live.
 *
 * The flag and the hiding shipped inside onboarding PR 1b (#995); the
 * quickstart's curl line and the setup page's Marketplace link went with #997.
 * This spec is the proof, joined to the onboarding matrix (white and black at
 * 1440×900 and 390×844, playwright.config.ts). Nothing here fetches github.com:
 * every href and printed line is matched against e2e/fixtures/private-routes.cjs,
 * the one list of known dead routes, measured 404 signed out on 2026-10-08.
 *
 * What is read on each page: every href (header, main, footer), the page's
 * visible text (a `curl … | bash` or `uses:` line is a dead command without
 * any link) and its JSON-LD (`sameAs`).
 *
 * Run: cd website && PLAYWRIGHT_PORT=3461 npx playwright test e2e/onboarding-private-links-hidden.spec.ts --workers=1
 * (or BASE_URL at `next build && next start` started with e2e/fixtures/e2e-env.ts's
 * env: a cold `next dev` on a loaded machine times the proof pages out).
 */
import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { distribution } from "../app/lib/distribution";
import { SAMPLE_REPORT_LINK, SAMPLE_REPORT_URL } from "../app/lib/sample-report";
import { appInstallUrl } from "../app/lib/github-app-permissions";
import { expectNoHorizontalScroll, expectTapTargets, gotoInTheme, projectOf, saveScreen, settle, TAP_TARGET_MIN, type Width } from "./helpers/onboarding";
import { expectNone, glyphsWithoutWords, lightSurfacesInBlack, warmOrGreenColours } from "./helpers/design-law";

type PrivateRoute = { id: string; example: string; pattern: RegExp };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { PRIVATE_ROUTES, privateRoutesIn } = require("./fixtures/private-routes.cjs") as {
  PRIVATE_ROUTES: readonly PrivateRoute[];
  privateRoutesIn: (text: string) => string[];
};

const SPEC = "onboarding-private-links-hidden";

/** The pages the 1a proof names. The footer is read on every one of them. */
const PROOF_PAGES = [
  { path: "/", name: "landing" },
  { path: "/connect", name: "connect" },
  { path: "/quickstart", name: "quickstart" },
] as const;

/**
 * /connect is planned (05-synthesis.md §2) but not built on main. Until it is,
 * its check is reported SKIPPED with the reason, never as a pass on a 404.
 */
const BUILT = (p: string) => p !== "/connect" || fs.existsSync(path.join(__dirname, "..", "app", "connect", "page.tsx"));

/** Every other page a signed-out visitor reaches from the header, footer and docs. */
const WALKED_PAGES = [
  "/playground",
  "/pricing",
  "/developers",
  "/github/setup",
  "/how-it-works",
  "/pipeline-trace",
  "/triage",
  "/mcp",
  "/changelog",
  "/trust",
  "/use-cases",
  "/use-cases/block-pull-requests-on-security-findings",
  "/use-cases/ci-cd-quality-gate",
  "/use-cases/monorepo-scanning",
  "/use-cases/pre-push-gate",
  "/use-cases/sarif-github-code-scanning",
  "/use-cases/dependency-supply-chain-gate",
];

/**
 * Black-theme light surfaces this PR does not own, measured on the proof
 * pages 2026-10-15 (production build, black at 1440 and 390). 1a hides links; it does not
 * restyle the replay or the Tallrig chrome, and fixing them here would edit
 * the files 1c and the StackBar removal own (§7: same-file PRs merge
 * serially). Each one is still REPORTED on the test as an annotation, never
 * silently passed, and an entry that stops matching fails the test so this
 * list cannot outlive the fix.
 */
// `width` limits an entry to one viewport: the rail is not rendered at 390.
const OWNED_ELSEWHERE: { path: string; scope: "main" | "footer"; width?: Width; match: RegExp; owner: string }[] = [
  { path: "/", scope: "main", width: 1440, match: /^(?:div\.v2-rail-fill|span\.v2-rail-dot) /, owner: "landing rail marks in ink (components/v2/Rail.tsx): PR 1c, the replay on /" },
  { path: "/", scope: "main", match: /^span\.gh-dot /, owner: "replay check dots (preview/_components/LiveRun.tsx): PR 1c moves them to the glyph set" },
  { path: "/", scope: "main", match: /^span\.inline-block\.w-(?:3|px)\./, owner: "precision chart legend swatches (preview/_components/PrecisionChart.tsx): no §7 PR owns them; listed under Needs Craig" },
  { path: "/", scope: "footer", match: /^div\.w-[67]\.h-[67]\.rounded /, owner: "StackBar product tiles (components/StackBar.tsx): Tallrig chrome, §2; site-wide black theme is Craig's parked decision (§8)" },
  { path: "/quickstart", scope: "footer", match: /^div\.w-[67]\.h-[67]\.rounded /, owner: "StackBar product tiles (components/StackBar.tsx): Tallrig chrome, §2; site-wide black theme is Craig's parked decision (§8)" },
];

/** Split black-theme offenders into owned-elsewhere and this page's own; name every entry that matched nothing. */
function partitionLightSurfaces(pathname: string, scope: "main" | "footer", width: Width, offenders: string[]) {
  const entries = OWNED_ELSEWHERE.filter((o) => o.path === pathname && o.scope === scope && (o.width ?? width) === width);
  const owned: string[] = [];
  const unowned: string[] = [];
  for (const off of offenders) {
    const entry = entries.find((o) => o.match.test(off));
    if (entry) owned.push(`${off} (${entry.owner})`);
    else unowned.push(off);
  }
  const stale = entries.filter((o) => !offenders.some((off) => o.match.test(off))).map((o) => `${o.match} (${o.owner})`);
  return { owned, unowned, stale };
}

type Refs = { hrefs: number; found: string[] };

/**
 * Every href, printed line and JSON-LD reference that is a known private
 * route: on the whole page, or in the site footer only (the last <footer>).
 */
async function privateRefs(page: Page, scope: "page" | "site-footer" = "page"): Promise<Refs> {
  const { hrefs, text, ld } = await page.evaluate((where) => {
    const root = where === "page" ? document.body : Array.from(document.querySelectorAll("footer")).pop() ?? null;
    return {
      hrefs: Array.from(root?.querySelectorAll("a[href]") ?? []).map((a) => a.getAttribute("href") || ""),
      text: root?.innerText ?? "",
      ld: Array.from(document.querySelectorAll('script[type="application/ld+json"]')).map((s) => s.textContent || "").join("\n"),
    };
  }, scope);
  const found: string[] = [];
  for (const href of hrefs) for (const id of privateRoutesIn(href)) found.push(`href ${href} (${id})`);
  for (const line of text.split("\n")) for (const id of privateRoutesIn(line)) found.push(`text ${line.trim().slice(0, 160)} (${id})`);
  if (scope === "page") for (const id of privateRoutesIn(ld)) found.push(`json-ld (${id})`);
  return { hrefs: hrefs.length, found };
}

test.describe("onboarding 1a: no link or command into the private repository", () => {
  // The proof is about the private state. Once Craig makes the Action public
  // (§8) these links are live and this spec no longer applies: say so, do not pass.
  test.skip(distribution.actionPublic, "distribution.actionPublic is true: the repository is public and its links are live");

  test("CONTROL: the fixture catches a linked, a printed and a JSON-LD reference, and spares the public App and a public sibling", async ({ page }) => {
    // Each known route's own example is caught by its own pattern.
    for (const r of PRIVATE_ROUTES) expect(privateRoutesIn(r.example), r.id).toContain(r.id);
    // The sample report this proof names is the URL the site would link to.
    expect(privateRoutesIn(SAMPLE_REPORT_URL)).toContain("sample-report");
    expect(SAMPLE_REPORT_LINK, "the sample report is withheld while the repository is private").toBeNull();

    await page.setContent(`<!doctype html><html><body>
      <a href="https://github.com/marketplace/actions/gatetest-quality-gate">Action</a>
      <pre>curl -sSL https://raw.githubusercontent.com/crclabs-hq/gatetest/main/integrations/scripts/install.sh | bash</pre>
      <pre>      - uses: crclabs-hq/GateTest@v1</pre>
      <a href="${SAMPLE_REPORT_URL}">Sample report</a>
      <a href="https://github.com/crclabs-hq/gatetest-arena">arena</a>
      <a href="${appInstallUrl()}">Install the GitHub App</a>
      <script type="application/ld+json">{"sameAs":["https://github.com/crclabs-hq/gatetest"]}</script>
    </body></html>`);
    const { found } = await privateRefs(page);
    expect(found.filter((f) => f.startsWith("href")).sort()).toEqual([
      `href ${SAMPLE_REPORT_URL} (source-repo)`,
      `href ${SAMPLE_REPORT_URL} (sample-report)`,
      "href https://github.com/marketplace/actions/gatetest-quality-gate (marketplace-action)",
    ].sort());
    expect(found.filter((f) => f.startsWith("text"))).toHaveLength(2);
    expect(found.some((f) => f.startsWith("json-ld"))).toBe(true);
    expect(found.join("\n")).not.toMatch(/arena|apps\/gatetest/);
  });

  for (const p of PROOF_PAGES) {
    test(`${p.path}: no private href or command, the footer included, and the design law`, async ({ page }, testInfo) => {
      test.skip(!BUILT(p.path), `${p.path} is not built on main yet (05-synthesis.md §2); this check runs the day it lands`);
      test.setTimeout(180_000);
      const { theme, width } = projectOf(testInfo);
      await gotoInTheme(page, p.path, theme);
      await page.evaluate(() => document.querySelectorAll("details").forEach((d) => d.setAttribute("open", "")));

      const all = await privateRefs(page);
      expect(all.hrefs, `${p.path} rendered no links: the href check would pass vacuously`).toBeGreaterThan(5);
      expectNone(all.found, `${p.path} private-repository references`);

      const footer = page.locator("footer").last();
      await expect(footer, `${p.path} has a footer`).toBeVisible();
      const foot = await privateRefs(page, "site-footer");
      expect(foot.hrefs, `${p.path} footer rendered no links`).toBeGreaterThan(5);
      expectNone(foot.found, `${p.path} footer private-repository references`);

      for (const scope of ["main", "footer"] as const) {
        expectNone(await warmOrGreenColours(page, scope), `${p.path} <${scope}> warm or green colours in ${theme}`);
        expectNone(await glyphsWithoutWords(page, scope), `${p.path} <${scope}> glyphs with no word beside them`);
        if (theme === "black") {
          const { unowned, owned, stale } = partitionLightSurfaces(p.path, scope, width, await lightSurfacesInBlack(page, scope));
          for (const o of owned) testInfo.annotations.push({ type: "light surface owned elsewhere", description: o });
          expectNone(stale, `${p.path} <${scope}> owned-elsewhere entries that no longer match anything: drop them`);
          expectNone(unowned, `${p.path} <${scope}> light surfaces in black`);
        }
      }
      await expectNoHorizontalScroll(page, `${p.path} in ${testInfo.project.name}`);
      await expectTapTargets(page, TAP_TARGET_MIN.wcag, `${p.path} in ${testInfo.project.name}`);
      await footer.scrollIntoViewIfNeeded();
      await saveScreen(page, testInfo, SPEC, p.name);
    });
  }

  for (const pagePath of WALKED_PAGES) {
    test(`${pagePath}: no private href or command`, async ({ page }) => {
      test.setTimeout(120_000);
      const res = await page.goto(pagePath);
      expect(res?.status(), `${pagePath} renders`).toBe(200);
      await settle(page);
      await page.evaluate(() => document.querySelectorAll("details").forEach((d) => d.setAttribute("open", "")));
      const { hrefs, found } = await privateRefs(page);
      expect(hrefs, `${pagePath} rendered no links`).toBeGreaterThan(0);
      expectNone(found, `${pagePath} private-repository references`);
    });
  }

  test("the free preview result card prints the npx CI line, not the curl installer (fixture API)", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    await page.route("**/api/scan/preview", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              ok: true,
              repo: "expressjs/express",
              durationMs: 120,
              moduleSummary: [{ module: "syntax", status: "passed", issues: 0 }],
              findings: [],
              total: 0,
              truncated: false,
              nextStep: { price: "$29", message: "fixture" },
            }),
          })
        : route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ modulesRun: ["syntax"] }) }),
    );
    await page.goto("/scan/preview?repo=https%3A%2F%2Fgithub.com%2Fexpressjs%2Fexpress");
    await settle(page);
    await expect(page.getByText("add to your CI")).toBeVisible();
    await expect(page.getByText("npx -p @gatetest/cli gatetest --suite quick")).toBeVisible();
    await expect(page.getByText("crclabs-hq/gatetest")).toHaveCount(0);
    expectNone((await privateRefs(page)).found, "/scan/preview result private-repository references");
    await page.getByText("add to your CI").scrollIntoViewIfNeeded();
    await saveScreen(page, testInfo, SPEC, "preview-ci-card");
  });

  test("the playground offers no chip for the private repository, and its result has no sample-report link (fixture SSE)", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const result = {
      status: "complete", repo_url: "https://github.com/expressjs/express", tier: "quick",
      modules: [{ name: "syntax", status: "passed", checks: 1, issues: 0, duration: 1 }],
      totalModules: 4, freeModules: 4, totalIssues: 0, duration: 1, healthScore: null, grade: "-", gradeColor: "",
      blockingCount: 0, warningCount: 0, infoCount: 0, countLabel: "0 blocking (fixture)",
      resultHeader: "expressjs/express @ fixture", scopeLabel: "fixture", topFindings: [], upgradeNote: "", shareToken: null,
    };
    await page.route("**/api/playground/scan/stream", (route) =>
      route.fulfill({
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
        body: [["start", { totalModules: 4, freeModules: 4 }], ["module:end", result.modules[0]], ["complete", result]]
          .map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(""),
      }),
    );
    await page.goto("/playground");
    await settle(page);
    await expect(page.getByText("expressjs/express").first()).toBeVisible();
    await expect(page.getByText("crclabs-hq/gatetest")).toHaveCount(0);
    await page.goto("/playground?repo=https%3A%2F%2Fgithub.com%2Fexpressjs%2Fexpress");
    await settle(page);
    await expect(page.getByRole("heading", { level: 2, name: result.countLabel })).toBeVisible();
    await expect(page.getByText("See our own repository")).toHaveCount(0);
    expectNone((await privateRefs(page)).found, "/playground result private-repository references");
    await saveScreen(page, testInfo, SPEC, "playground-result");
  });
});
