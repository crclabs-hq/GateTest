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
import { moduleLabel } from "../app/lib/module-label";
import { MODULE_CATEGORIES, totalModuleCount } from "../app/components/howitworks/modules-data";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { signShare } = require("../app/lib/share-token") as { signShare: (r: unknown) => string | null };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const severityMap = require("../app/lib/severity-map") as {
  BAND_ORDER: readonly string[];
  SEVERITY_BANDS: Record<string, { glyphState: string; word: string }>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { FREE_SUITE_LABEL, describeFreeRun } = require("../app/lib/free-suite") as {
  FREE_SUITE_LABEL: string;
  describeFreeRun: (
    run: { modules: Array<{ name: string; status: string; skipped?: string }>; engineUsed: string },
    catalogue: typeof MODULE_CATEGORIES,
    total: number
  ) => { freeModules: number; locked: Array<{ name: string; category: string }>; upgradeNote: string; engineNote: string | null };
};

const SPEC = "onboarding-one-severity-map";

test.describe.configure({ timeout: 300_000 });
const settled = expect.configure({ timeout: 90_000 });

/** A locked chip's title, as page.tsx LockedModuleChip writes it: the customer's label, never the engine id. */
const lockedTitle = (name: string) => `${moduleLabel(name)}: not in the free suite`;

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
    topFindings, upgradeNote: `The ${FREE_SUITE_LABEL} checked 3 of 122 modules. 119 were not checked.`,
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

test("a run the engine did not judge renders as cannot tell: no letter grade, the reason, the run's own counts", async ({ page }, testInfo) => {
  // Onboarding PR 12 review (2026-10-16): with the engine unresolvable the
  // stream fell back to runTier, and the page showed its Grade D as the
  // engine's verdict with "ran 0 of 122" beside four module cards. The
  // server now withholds the grade and sends `engineNote`; the page draws
  // the third state. This fixture is that payload, signed as the route signs it.
  const { theme } = projectOf(testInfo);
  await mockSalesStatusPaused(page);
  const note = "The engine could not run this scan, so a fallback scanner did.";
  const { scanId, token } = signedResult(FINDINGS.slice(0, 1), {
    engine: "runTier",
    engineNote: note,
    healthScore: null, grade: "—", gradeColor: "#6b7280",
    gradeSummary: `Cannot tell — not the engine. ${note}`,
    modules: ["syntax", "lint", "secrets", "codeQuality"].map((name) => ({ name, status: "passed", checks: 3, issues: 0, duration: 10 })),
    freeModules: 4,
    upgradeNote: `The ${FREE_SUITE_LABEL} checked 4 of 122 modules. 118 were not checked.`,
  });

  await gotoInTheme(page, `/playground?s=${token}`, theme);
  await settled(page.getByText(`report ${scanId}`)).toBeVisible();

  const verdict = page.locator("[data-engine-verdict]");
  await expect(verdict).toHaveAttribute("data-engine-verdict", "not-engine");
  await expect(verdict.locator("[data-glyph]")).toHaveAttribute("data-glyph", "notChecked");
  await expect(verdict).toContainText("Cannot tell — not the engine");
  await expect(verdict).toContainText(note);
  await expectDesignLaw(verdict, "engine verdict", theme);

  // No letter grade anywhere in the result; the run's own count, not 0.
  const main = page.locator("main");
  await expect(main.getByText(/Grade [A-F]\b/)).toHaveCount(0);
  await expect(main).toContainText(`checked 4 of 122 modules`);
  await expect(main.getByText(/checked 0 of/)).toHaveCount(0);
  await expectNoHorizontalScroll(page, "fallback result");
  await saveScreen(page, testInfo, SPEC, "3-not-engine");
});

test("a live run whose modules were all skipped: every card says not checked, none is also a locked chip, 0 checked", async ({ page }, testInfo) => {
  // Onboarding PR 12 review (2026-10-16), measured on octocat/Hello-World:
  // the runTier fallback skipped syntax / lint / codeQuality for "no matching
  // files", and the page drew a locked chip (then titled "<name> — unlock
  // with a paid scan"; since main's PR 3 the chip reads "<name>: not in
  // the free suite" — page.tsx LockedModuleChip is the one definition)
  // beside each one's own card and said "1/122 modules" beside four
  // "not checked" cards. The locked list and the counts are the real
  // describeFreeRun's over the real catalogue, as the stream route sends them.
  const { theme } = projectOf(testInfo);
  await mockSalesStatusPaused(page);
  const modules = [
    { name: "syntax", status: "skipped", checks: 0, issues: 0, duration: 1, skipped: "no readable files to parse" },
    { name: "lint", status: "skipped", checks: 0, issues: 0, duration: 1, skipped: "no lintable source files" },
    { name: "secrets", status: "skipped", checks: 0, issues: 0, duration: 1 },
    { name: "codeQuality", status: "skipped", checks: 0, issues: 0, duration: 1, skipped: "no source files to inspect" },
  ];
  const total = totalModuleCount();
  const ran = describeFreeRun({ modules, engineUsed: "runTier" }, MODULE_CATEGORIES, total);
  const scannedAt = new Date().toISOString();
  const complete = {
    status: "complete", repo_url: "https://github.com/octocat/Hello-World", tier: "quick", suite: FREE_SUITE_LABEL,
    engine: "runTier", engineNote: ran.engineNote, modules, totalModules: total, freeModules: ran.freeModules,
    totalIssues: 0, duration: 4, healthScore: null, grade: "—", gradeColor: "#6b7280",
    blockingCount: 0, heldCount: 0, warningCount: 0, infoCount: 0, countLabel: "no findings",
    gradeSummary: "Not checked — no module produced a result.",
    scanId: "scn_e2eallskipped0001", scannedAt, commitSha: null, branch: "master",
    resultHeader: `octocat/Hello-World · ${scannedAt} · report scn_e2eallskipped0001`, scopeLabel: "scanned 1 of 1 files",
    coverage: { filesAnalysed: 1, filesInRepo: 1, source: "archive", truncated: false, engineMs: 4, fetchMs: 10, wallMs: 30, scanned: 1, total: 1, partial: false },
    viewer: { signedIn: false, canSignIn: false, canFix: false },
    topFindings: [], counts: { blocking: 0, held: 0, warning: 0, info: 0 }, upgradeNote: ran.upgradeNote, shareToken: null,
  };
  const sse = [
    ["start", { totalModules: total, freeModules: null, suite: FREE_SUITE_LABEL, repoUrl: complete.repo_url }],
    ...modules.map((m) => ["module:end", m]),
    ...ran.locked.map((m) => ["module:locked", m]),
    ["complete", complete],
  ].map(([event, data]) => `event: ${event}
data: ${JSON.stringify(data)}

`).join("");
  await page.route("**/api/playground/scan/stream", (route) =>
    route.fulfill({ status: 200, headers: { "Content-Type": "text/event-stream" }, body: sse }));

  await gotoInTheme(page, `/playground?repo=${encodeURIComponent(complete.repo_url)}`, theme);
  await settled(page.getByRole("paragraph").filter({ hasText: "report scn_e2eallskipped0001" })).toBeVisible();

  const main = page.locator("main");
  const grid = main.locator("[data-module-grid]");
  for (const m of modules) {
    const card = grid.locator(`[data-module="${m.name}"]`);
    await expect(card).toBeVisible();
    await expect(card.locator("[data-glyph]")).toHaveAttribute("data-glyph", "notChecked");
    await expect(main.locator(`[title="${lockedTitle(m.name)}"]`), `${m.name} has a card, so no locked chip`).toHaveCount(0);
  }
  // Control: modules the run did not return are still drawn as locked, each
  // under exactly this title, so the absence checks above can bite.
  expect(ran.locked.length).toBeGreaterThan(0);
  const titles = await main.locator('[title$=": not in the free suite"]').evaluateAll((els) => els.map((el) => el.getAttribute("title")));
  expect([...new Set(titles)].sort()).toEqual([...new Set(ran.locked.map((m) => lockedTitle(m.name)))].sort());
  await expect(main.locator(`[title="${lockedTitle(ran.locked[0].name)}"]`).first()).toBeVisible();
  // Main's PR 3 replaced the branch's "0/N modules" progress bar with the
  // result line "0 of N modules ran. The rest are not in the free suite."
  await expect(main).toContainText(`0 of ${total} modules ran`);
  await expect(main).toContainText(`checked 0 of ${total} modules`);
  await expectDesignLaw(grid, "all-skipped cards", theme);
  await expectNoHorizontalScroll(page, "all-skipped result");
  await saveScreen(page, testInfo, SPEC, "4-all-skipped");
});

test("control: an engine result shows no engine-verdict panel", async ({ page }, testInfo) => {
  const { theme } = projectOf(testInfo);
  await mockSalesStatusPaused(page);
  const { scanId, token } = signedResult(FINDINGS);
  await gotoInTheme(page, `/playground?s=${token}`, theme);
  await settled(page.getByText(`report ${scanId}`)).toBeVisible();
  await expect(page.locator("[data-engine-verdict]")).toHaveCount(0);
});

test("the hero names the free suite's size from the engine, never a typed count", async ({ page }, testInfo) => {
  // The same definition GET /api/scan/preview publishes (hostedModulesForTier).
  const { theme } = projectOf(testInfo);
  await mockSalesStatusPaused(page);
  const described = await (await page.request.get("/api/scan/preview")).json() as { modulesRun?: string[] };
  const n = (described.modulesRun || []).length;
  await gotoInTheme(page, "/playground", theme);
  // The merged lede (page.tsx, main's PR 3 wording — "battle-tested" is
  // banned by onboarding-scanner-progress-and-errors.spec.ts): "The free
  // suite's N modules run on your code, and each one is listed as it
  // finishes."
  const hero = page.locator("main").getByText(/listed as it finishes/).first();
  await settled(hero).toBeVisible();
  if (n > 0) {
    await expect(hero).toContainText(`${n} modules run`);
    await expect(page.locator("main")).toContainText(`${n} modules, real results`);
  } else {
    // Engine not readable on this server: the copy names no count at all
    // ("modules run on your code", no number in front of it).
    await expect(hero).not.toContainText(/\d+ modules run/);
  }
  await expect(page.locator("main").getByText(/four checks|Watch 4 /)).toHaveCount(0);
});
