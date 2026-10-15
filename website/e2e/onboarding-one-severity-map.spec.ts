/**
 * Onboarding PR 12: "one severity map" (docs/onboarding-audit/05-synthesis.md
 * §5 rule 6, §6, §7 PR 12).
 *
 * The journey, in white and black at 1440 and 390 (the four projects): a
 * free-suite result on /playground shows every finding with the band the
 * severity map gave it (src/core/severity-map.js) — the shape and the word,
 * never a colour — and calls the run the "free suite", never "quick".
 *
 * The result is a share token signed with the server's own test secret,
 * exactly as /api/playground/scan/stream signs one, carrying one finding in
 * each band. That the stream route gives a finding the CLI's band is proven
 * on the real handlers by tests/one-severity-map.test.js; this spec proves
 * the page draws that band and nothing else.
 *
 * Run: cd website && PLAYWRIGHT_PORT=3462 npx playwright test e2e/onboarding-one-severity-map.spec.ts --workers=1
 */
import crypto from "node:crypto";
import { expect, test, type Locator } from "@playwright/test";
import { E2E_SESSION_SECRET } from "./fixtures/e2e-env";
import { expectNoHorizontalScroll, expectTapTargets, gotoInTheme, mockSalesStatusPaused, projectOf, saveScreen, TAP_TARGET_MIN } from "./helpers/onboarding";
import { expectNoBannedHues, expectNoLightSurfacesInBlack, expectWordBesideEveryGlyph } from "./helpers/design-law";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { signShare } = require("../app/lib/share-token") as { signShare: (r: unknown) => string | null };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const severityMap = require("../app/lib/severity-map") as {
  BAND_ORDER: readonly string[];
  SEVERITY_BANDS: Record<string, { glyphState: string; word: string }>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { FREE_SUITE_LABEL } = require("../app/lib/free-suite") as { FREE_SUITE_LABEL: string };

const SPEC = "onboarding-one-severity-map";

test.describe.configure({ timeout: 300_000 });
const settled = expect.configure({ timeout: 90_000 });

/** One finding in every band, as the free suite shapes them. */
const FINDINGS = [
  { module: "codeQuality", rule: "quality", band: "blocking", severity: "error", file: "lib/app.js", line: 3, message: "console.log/debug/info found at line 3" },
  { module: "secrets", rule: "secrets", band: "held", severity: "warning", file: "lib/config.js", line: 9, message: "possible credential (low confidence)" },
  { module: "secrets", rule: "secrets", band: "warning", severity: "warning", file: null, line: null, message: ".gitignore missing pattern: .env" },
  { module: "codeQuality", rule: "quality", band: "info", severity: "info", file: "examples/auth/index.js", line: 4, message: "console.log/debug/info found at line 4" },
];

function signedResult(topFindings: unknown[], extra: Record<string, unknown> = {}): { scanId: string; token: string } {
  process.env.SESSION_SECRET = E2E_SESSION_SECRET; // the share key the server derives too
  delete process.env.GATETEST_SHARE_SIGNING_KEY;
  const scanId = `scn_${crypto.randomBytes(9).toString("hex")}`;
  const scannedAt = new Date().toISOString();
  const result = {
    status: "complete", repo_url: "https://github.com/expressjs/express", tier: "quick", suite: FREE_SUITE_LABEL, engine: "cli",
    modules: [
      { name: "syntax", status: "passed", checks: 4, issues: 0, duration: 120, bands: { blocking: 0, held: 0, warning: 0, info: 0 } },
      { name: "secrets", status: "failed", checks: 6, issues: 2, duration: 90, bands: { blocking: 0, held: 1, warning: 1, info: 0 } },
      { name: "codeQuality", status: "failed", checks: 4, issues: 1, duration: 60, bands: { blocking: 1, held: 0, warning: 0, info: 1 } },
    ],
    totalModules: 122, freeModules: 3, totalIssues: 3, duration: 270,
    healthScore: 68, grade: "D", gradeColor: "#111827",
    blockingCount: 1, heldCount: 1, warningCount: 1, infoCount: 1,
    countLabel: "1 blocking · 1 error not blocking · 1 warning · 1 info",
    gradeSummary: "Grade D — 1 blocking finding set the grade.",
    scanId, scannedAt, commitSha: "a1b2c3d", branch: "master",
    resultHeader: `expressjs/express @ a1b2c3d · ${scannedAt} · report ${scanId}`,
    scopeLabel: "scanned 6 of 6 files",
    coverage: { filesAnalysed: 6, filesInRepo: 6, source: "archive", truncated: false, engineMs: 270, fetchMs: 300, wallMs: 700, scanned: 6, total: 6, partial: false },
    counts: { blocking: 1, held: 1, warning: 1, info: 1 },
    topFindings, upgradeNote: `The ${FREE_SUITE_LABEL} ran 3 of 122 modules. 119 were not run.`,
    ...extra,
  };
  const token = signShare(result);
  if (!token) throw new Error("no share token: the spec could not sign the fixture result");
  return { scanId, token };
}

async function expectDesignLaw(region: Locator, where: string, theme: "white" | "black") {
  await expectNoBannedHues(region, where);
  await expectWordBesideEveryGlyph(region, where);
  if (theme === "black") await expectNoLightSurfacesInBlack(region, where);
}

test("every finding shows its band from the severity map, as shape and word; the run is the free suite", async ({ page }, testInfo) => {
  const { theme } = projectOf(testInfo);
  await mockSalesStatusPaused(page);
  const { scanId, token } = signedResult(FINDINGS);

  await gotoInTheme(page, `/playground?s=${token}`, theme);
  await settled(page.getByText(`report ${scanId}`)).toBeVisible();

  // The findings: one row per band, the map's glyph state and word, in order.
  const list = page.locator("[data-findings-list]");
  await expect(list.locator("[data-finding-band]")).toHaveCount(FINDINGS.length);
  for (const [i, f] of FINDINGS.entries()) {
    const row = list.locator("[data-finding-band]").nth(i);
    const band = severityMap.SEVERITY_BANDS[f.band];
    await expect(row).toHaveAttribute("data-finding-band", f.band);
    await expect(row.locator("[data-glyph]").first()).toHaveAttribute("data-glyph", band.glyphState);
    await expect(row.locator("[data-glyph]").first()).toHaveText(band.word);
    await expect(row).toContainText(f.message);
    if (f.file) await expect(row).toContainText(`${f.file}:${f.line}`);
  }
  // Four bands, four different shapes: no two bands share a glyph.
  const glyphs = await list.locator("[data-finding-band] [data-glyph]").evaluateAll((els) => els.map((e) => e.getAttribute("data-glyph")));
  expect(new Set(glyphs).size, `glyphs: ${glyphs.join(", ")}`).toBe(4);
  await expectDesignLaw(list, "findings list", theme);

  // The module cards say the same thing in the same words.
  const grid = page.locator("[data-module-grid]");
  await expect(grid.locator("[data-module='syntax'] [data-glyph]")).toHaveAttribute("data-glyph", "pass");
  await expect(grid.locator("[data-module='codeQuality']")).toContainText("1 blocking · 1 info");
  await expect(grid.locator("[data-module='secrets']")).toContainText("1 error, not blocking · 1 warning");
  await expectDesignLaw(grid, "module cards", theme);

  // One name for the hosted run.
  const main = page.locator("main");
  await expect(main).toContainText(FREE_SUITE_LABEL);
  await expect(main.getByText(/quick (tier|scan)/i)).toHaveCount(0);

  await expectNoHorizontalScroll(page, "result");
  // The findings region this PR owns; the rest of the page's controls belong
  // to the scanner PRs (05-synthesis.md §7 PR 3) and are measured there.
  await expectTapTargets(page, TAP_TARGET_MIN.wcag, "/playground findings", "[data-findings-section]");
  await saveScreen(page, testInfo, SPEC, "1-bands");
});

test("a share link signed before the map (severity only) still reads at face value", async ({ page }, testInfo) => {
  const { theme } = projectOf(testInfo);
  await mockSalesStatusPaused(page);
  const legacy = [
    { module: "secrets", message: "src/config.js: Stripe live key", severity: "error" },
    { module: "codeQuality", message: "lib/x.js: contains console.log/debug/info call", severity: "warning" },
  ];
  const { scanId, token } = signedResult(legacy, { counts: undefined });

  await gotoInTheme(page, `/playground?s=${token}`, theme);
  await settled(page.getByText(`report ${scanId}`)).toBeVisible();
  const rows = page.locator("[data-findings-list] [data-finding-band]");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAttribute("data-finding-band", "blocking");
  await expect(rows.nth(1)).toHaveAttribute("data-finding-band", "warning");
  await expectDesignLaw(page.locator("[data-findings-list]"), "legacy findings", theme);
  await saveScreen(page, testInfo, SPEC, "2-legacy");
});
