import { test, expect, type Locator } from "@playwright/test";
import { openMobileMenu, settle } from "./helpers/onboarding";

// GT-07 (outside reviewer, unauthenticated crawl of gatetest.io at 390x844,
// 2026-09-26): nav and footer links measured as low as 19px tall on phones,
// well under the WCAG 2.5.8 24px minimum. tests/tap-targets.test.js proves
// the fix at the source (every interactive element in the shared chrome
// carries an explicit min-h-*/min-w-* class); this spec proves it renders —
// a real 390px viewport, a real layout engine, boundingClientRect on the
// actual link boxes.
const linkBoxes = (scope: Locator) => scope.locator("a").evaluateAll((els) => els.map((el, i) => (
  { i, shown: el.getClientRects().length > 0, height: el.getBoundingClientRect().height, text: el.textContent })));

test.describe("GT-07 tap targets @ 390x844", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("mobile drawer nav links are at least 24px tall", async ({ page }) => {
    await page.goto("/");
    await settle(page); // the drawer gains its Sign in link once the session check answers
    // Waits for the drawer: collecting links straight after the click raced
    // the render and read zero links in the onboarding matrix (white-390).
    const nav = await openMobileMenu(page);
    const drawn = await linkBoxes(nav);
    const total = drawn.length;
    expect(total).toBeGreaterThan(0);
    // Most links sit in groups that open one at a time (NavMobileSheet): open each.
    const heads = await nav.locator("button[aria-expanded]").all();
    expect(heads.length).toBeGreaterThan(0);
    for (const head of heads) {
      await head.click();
      await expect(head).toHaveAttribute("aria-expanded", "true");
      await expect(nav.locator(`[id="${await head.getAttribute("aria-controls")}"]`)).toBeVisible();
      expect((await head.boundingBox())!.height, "the group's own button").toBeGreaterThanOrEqual(24);
      drawn.push(...await linkBoxes(nav));
    }
    expect(drawn.length, "the drawer keeps the same links whichever group is open").toBe(total * (heads.length + 1));
    const shown = drawn.filter((b) => b.shown);
    expect(shown.filter((b) => b.height < 24), "drawer links under 24px").toEqual([]);
    expect(new Set(shown.map((b) => b.i)).size, "every link in the drawer was measured, none skipped as hidden").toBe(total);
  });

  test("footer links are at least 24px tall", async ({ page }) => {
    await page.goto("/");
    const footer = page.locator("footer");
    await footer.scrollIntoViewIfNeeded();
    const links = await linkBoxes(footer);
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.shown, `${link.text} is drawn`).toBe(true);
      expect(link.height, `${link.text} height`).toBeGreaterThanOrEqual(24);
    }
  });
});
