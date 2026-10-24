import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import languageRecall from "../app/data/language-recall.json";
import { buildLanguageTable } from "../app/lib/language-recall";
import { expectNoHorizontalScroll, gotoInTheme, projectOf } from "./helpers/onboarding";
import { expectNoBannedHues, expectNoLightSurfacesInBlack, expectWordBesideEveryGlyph } from "./helpers/design-law";

// The Fifty, move 11: /precision publishes per-language recall and
// precision measured on planted bugs from public write-ups. Every figure
// this spec expects is read from the generated table the page renders
// (website/app/data/language-recall.json through
// website/app/lib/language-recall.js), never typed here. Runs in the
// white/black x 1440/390 matrix (playwright.config.ts MATRIX_SPECS).

const table = buildLanguageTable(languageRecall);

test.describe("/precision — languages, planted bugs from public write-ups", () => {
  test("every measured language renders its counts, its misses and the design law", async ({ page }, testInfo) => {
    const { theme } = projectOf(testInfo);
    if (!("rows" in table)) throw new Error(`the committed language table does not validate: ${table.reason}`);

    await gotoInTheme(page, "/precision", theme);
    const section = page.locator("section[aria-labelledby='language-recall-heading']");
    await section.scrollIntoViewIfNeeded();
    await expect(section.getByRole("heading", { name: /planted bugs from public write-ups/ })).toBeVisible();

    for (const r of table.rows) {
      const row = section.locator("tbody tr").filter({ has: page.getByRole("rowheader", { name: r.displayName, exact: true }) });
      await expect(row).toHaveCount(1);
      await expect(row).toContainText(`${r.caught} of ${r.expected}`);
      await expect(row).toContainText(`${r.quietCasesClean} of ${r.quietCases}`);
      if (r.recall) await expect(row).toContainText(r.recall);
      for (const m of r.misses) {
        const item = section.getByRole("listitem").filter({ hasText: m.id });
        await expect(item).toContainText(m.title);
        await expect(item.getByRole("link", { name: m.source.title })).toHaveAttribute("href", m.source.url);
      }
    }

    await expectWordBesideEveryGlyph(section, "language recall");
    await expectNoBannedHues(section, "language recall");
    if (theme === "black") await expectNoLightSurfacesInBlack(section, "language recall");
    await expectNoHorizontalScroll(page, "/precision");

    const dir = path.join(__dirname, "__screens__", "precision-language-recall");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${testInfo.project.name}.png`);
    await section.screenshot({ path: file, animations: "disabled" });
    await testInfo.attach(testInfo.project.name, { path: file, contentType: "image/png" });
  });
});
