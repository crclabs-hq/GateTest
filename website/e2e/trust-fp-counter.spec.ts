import { test, expect } from "@playwright/test";
import fpLedgerStats from "../app/data/fp-ledger-stats.json";
import { expectNoHorizontalScroll, gotoInTheme, projectOf, saveScreen } from "./helpers/onboarding";

// /trust's false-positive counter renders the numbers the build generated
// (scripts/generate-fp-ledger-stats.js --website-only runs in prebuild since
// 2026-10-15), in white and black, at 1440 and 390. A counter that printed
// "null hours" or a stale typed count would be a claim nothing backs.
test.describe("/trust — false-positive counter", () => {
  test("shows the generated counts, the timed median and what was not timed", async ({ page }, testInfo) => {
    const { theme } = projectOf(testInfo);
    await gotoInTheme(page, "/trust", theme);
    const section = page.locator("section#false-positive-sla");
    await section.scrollIntoViewIfNeeded();
    const text = (await section.innerText()).replace(/\s+/g, " ");

    expect(text).toContain(`${fpLedgerStats.reportedCount} reported`);
    expect(text).toContain(`${fpLedgerStats.retractedCount} retracted`);
    // The JSON infers `number`; the generator writes null when nothing is timed.
    const median: number | null = fpLedgerStats.medianHoursToFix;
    if (median === null) {
      expect(text).toContain("no report with a recorded report time to measure yet");
    } else {
      // Timed per REPORT, not per rule entry (review of PR #6530, 2026-10-16).
      expect(text).toContain(`median ${median} hours from report to fix, over the ${fpLedgerStats.timedReportCount} report`);
      expect(text).toContain(`${fpLedgerStats.timedRuleCount} rule`);
    }
    // A clock that may start late is said to, and which way it errs.
    if (fpLedgerStats.lowerBoundReportCount > 0) expect(text).toContain("may be longer, never shorter");
    else expect(text).not.toContain("may be longer, never shorter");
    if (fpLedgerStats.untimedCount > 0) expect(text).toContain(`The other ${fpLedgerStats.untimedCount}`);
    expect(text).toContain("regenerated at every build");
    expect(text).not.toMatch(/\b(?:null|undefined|NaN)\b/);

    await expectNoHorizontalScroll(page, "/trust");
    await saveScreen(page, testInfo, "trust-fp-counter", "trust");
  });
});
