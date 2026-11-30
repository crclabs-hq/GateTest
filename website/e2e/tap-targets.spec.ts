import { test, expect } from "@playwright/test";
import { openMobileMenu } from "./helpers/onboarding";

// GT-07 (outside reviewer, unauthenticated crawl of gatetest.io at 390x844,
// 2026-09-26): nav and footer links measured as low as 19px tall on phones,
// well under the WCAG 2.5.8 24px minimum. tests/tap-targets.test.js proves
// the fix at the source (every interactive element in the shared chrome
// carries an explicit min-h-*/min-w-* class); this spec proves it renders —
// a real 390px viewport, a real layout engine, boundingClientRect on the
// actual link boxes.
test.describe("GT-07 tap targets @ 390x844", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("mobile drawer nav links are at least 24px tall", async ({ page }) => {
    await page.goto("/");
    // Waits for the drawer: collecting links straight after the click raced
    // the render and read zero links in the onboarding matrix (white-390).
    const nav = await openMobileMenu(page);
    const total = await nav.locator("a").count();
    expect(total).toBeGreaterThan(0);
    const measured = new Set<number>();
    const measureShown = async (where: string) => {
      const boxes = await nav.locator("a").evaluateAll((els) => els.map((el) => {
        const r = el.getBoundingClientRect();
        return { shown: el.getClientRects().length > 0, height: r.height, text: el.textContent };
      }));
      expect(boxes.length, `${where}: the drawer keeps the same links`).toBe(total);
      boxes.forEach((b, i) => {
        if (!b.shown) return;
        measured.add(i);
        expect(b.height, `${where}: "${b.text}"`).toBeGreaterThanOrEqual(24);
      });
    };
    await measureShown("every group closed");
    // Most links sit in groups that open one at a time (NavMobileSheet): open each.
    const heads = nav.locator("button[aria-expanded]");
    const groups = await heads.count();
    expect(groups).toBeGreaterThan(0);
    for (let i = 0; i < groups; i += 1) {
      const head = heads.nth(i);
      await head.click();
      await expect(head).toHaveAttribute("aria-expanded", "true");
      await expect(nav.locator(`[id="${await head.getAttribute("aria-controls")}"]`)).toBeVisible();
      expect((await head.boundingBox())!.height, "the group's own button").toBeGreaterThanOrEqual(24);
      await measureShown(`group ${i + 1} of ${groups} open`);
    }
    expect(measured.size, "every link in the drawer was measured, none skipped as hidden").toBe(total);
  });

  test("footer links are at least 24px tall", async ({ page }) => {
    await page.goto("/");
    const footer = page.locator("footer");
    await footer.scrollIntoViewIfNeeded();
    const links = await footer.locator("a").all();
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      const box = await link.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.height).toBeGreaterThanOrEqual(24);
    }
  });
});
