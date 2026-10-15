import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

/**
 * Onboarding PR 1a, absorbed by 1b (docs/onboarding-audit/05-synthesis.md §7):
 * with `distribution.actionPublic = false` no page a visitor can reach shows a
 * link or a command into the private repository. Measured 2026-10-08 signed
 * out: github.com/crclabs-hq/GateTest, its Marketplace action, the raw
 * install.sh, the CI run list (the "sample report") and the .mcpb release
 * asset are all 404; only github.com/apps/gatetest-hq answers 200.
 *
 * Checks both what is linked (every href) and what is printed (the page's
 * text: a `curl … | bash` line or a `uses:` line is a dead command even
 * without a link). Point BASE_URL at a build (`next build && next start`).
 */

const PRIVATE = [
  /(?:github\.com|githubusercontent\.com)\/crclabs-hq\/gatetest(?![-\w])/i,
  /github\.com\/marketplace\/actions\/gatetest/i,
  /uses:\s*crclabs-hq\/gatetest@/i,
];

// Pages another open PR rewrites, with exactly what that PR removes. Tolerated
// here so the two PRs do not edit the same lines; anything else on these
// pages still fails. Each entry can go once its PR merges (checked: the PR's
// head no longer prints it).
const OWNED_ELSEWHERE: { path: string; match: RegExp; owner: string }[] = [
  { path: "/quickstart", match: /raw\.githubusercontent\.com\/crclabs-hq\/gatetest\/main\/integrations\/scripts\/install\.sh/i, owner: "#997 rewrites /quickstart around the npx CLI" },
  { path: "/developers", match: /raw\.githubusercontent\.com\/crclabs-hq\/gatetest\/main\/integrations\/scripts\/install\.sh/i, owner: "#997 replaces the curl CI card with the npx CI line" },
  { path: "/github/setup", match: /github\.com\/marketplace\/actions\/gatetest-quality-gate/i, owner: "#997 removes the private-beta box and its Marketplace link" },
];

const PAGES = [
  "/",
  "/playground",
  "/pricing",
  "/developers",
  "/quickstart",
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

/** Every private-repository href, printed line or JSON-LD reference on the page. */
async function privateRefs(page: Page): Promise<string[]> {
  const { hrefs, text, ld } = await page.evaluate(() => ({
    hrefs: Array.from(document.querySelectorAll("a[href]")).map((a) => a.getAttribute("href") || ""),
    text: document.body.innerText,
    ld: Array.from(document.querySelectorAll('script[type="application/ld+json"]')).map((s) => s.textContent || "").join("\n"),
  }));
  const found: string[] = [];
  for (const href of hrefs) if (PRIVATE.some((re) => re.test(href))) found.push(`href ${href}`);
  for (const line of text.split("\n")) if (PRIVATE.some((re) => re.test(line))) found.push(`text ${line.trim().slice(0, 160)}`);
  for (const re of PRIVATE) if (re.test(ld)) found.push(`json-ld ${re}`);
  return found;
}

// A probe that reports silence needs its own positive control (Doctrine #3).
test("CONTROL: the probe reports a linked, a printed and a JSON-LD reference, and spares a public sibling repository", async ({ page }) => {
  await page.setContent(`<!doctype html><html><body>
    <a href="https://github.com/marketplace/actions/gatetest-quality-gate">Action</a>
    <pre>curl -sSL https://raw.githubusercontent.com/crclabs-hq/gatetest/main/integrations/scripts/install.sh | bash</pre>
    <pre>      - uses: crclabs-hq/GateTest@v1</pre>
    <a href="https://github.com/crclabs-hq/gatetest-arena">arena</a>
    <script type="application/ld+json">{"sameAs":["https://github.com/crclabs-hq/gatetest"]}</script>
  </body></html>`);
  const found = await privateRefs(page);
  expect(found.filter((f) => f.startsWith("href"))).toEqual(["href https://github.com/marketplace/actions/gatetest-quality-gate"]);
  expect(found.filter((f) => f.startsWith("text"))).toHaveLength(2);
  expect(found.some((f) => f.startsWith("json-ld"))).toBe(true);
  expect(found.join("\n")).not.toContain("arena");
});

const THEMES = [
  { name: "white", colorScheme: "light" as const },
  { name: "black", colorScheme: "dark" as const },
];
const VIEWPORTS = [
  { name: "1440", width: 1440, height: 900 },
  { name: "390", width: 390, height: 844 },
];
const SCREENS = path.join(__dirname, "__screens__", "onboarding-private-repo-links");

// Links do not change with the theme; the mobile header and footer can, so the walk runs at both widths.
for (const vp of VIEWPORTS) {
  test.describe(`no link or command into the private repository at ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    for (const pagePath of PAGES) {
      test(`${pagePath}`, async ({ page }) => {
        const res = await page.goto(pagePath, { waitUntil: "networkidle" });
        expect(res?.status(), `${pagePath} renders`).toBe(200);
        // Open every <details> so collapsed copy is read too.
        await page.evaluate(() => document.querySelectorAll("details").forEach((d) => d.setAttribute("open", "")));
        const tolerated = OWNED_ELSEWHERE.filter((o) => o.path === pagePath);
        const found = (await privateRefs(page)).filter((f) => !tolerated.some((o) => o.match.test(f)));
        for (const o of tolerated) test.info().annotations.push({ type: "owned elsewhere", description: `${o.match} (${o.owner})` });
        expect(found).toEqual([]);
      });
    }
  });
}

for (const theme of THEMES) {
  for (const vp of VIEWPORTS) {
    test.describe(`journeys in ${theme.name} at ${vp.name}`, () => {
      test.use({ colorScheme: theme.colorScheme, viewport: { width: vp.width, height: vp.height } });

      test("the free preview result card prints the npx CI line, not the curl installer (fixture API)", async ({ page }) => {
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
        await page.goto("/scan/preview?repo=https%3A%2F%2Fgithub.com%2Fexpressjs%2Fexpress", { waitUntil: "networkidle" });
        await expect(page.getByText("add to your CI")).toBeVisible();
        await expect(page.getByText("npx -p @gatetest/cli gatetest --suite quick")).toBeVisible();
        await expect(page.getByText("crclabs-hq/gatetest")).toHaveCount(0);
        expect(await privateRefs(page)).toEqual([]);
        fs.mkdirSync(SCREENS, { recursive: true });
        await page.getByText("add to your CI").scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SCREENS, `${theme.name}-${vp.name}-preview-ci-card.png`) });
      });

      test("the playground offers no chip for the private repository, and its result has no sample-report link (fixture SSE)", async ({ page }) => {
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
        await page.goto("/playground", { waitUntil: "networkidle" });
        await expect(page.getByText("expressjs/express").first()).toBeVisible();
        await expect(page.getByText("crclabs-hq/gatetest")).toHaveCount(0);
        await page.goto("/playground?repo=https%3A%2F%2Fgithub.com%2Fexpressjs%2Fexpress", { waitUntil: "networkidle" });
        await expect(page.getByRole("heading", { level: 2, name: result.countLabel })).toBeVisible();
        await expect(page.getByText("See our own repository")).toHaveCount(0);
        expect(await privateRefs(page)).toEqual([]);
        fs.mkdirSync(SCREENS, { recursive: true });
        await page.screenshot({ path: path.join(SCREENS, `${theme.name}-${vp.name}-playground-result.png`), fullPage: true });
      });
    });
  }
}
