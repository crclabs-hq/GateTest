/**
 * Opening the support widget, and the design of its launcher on a phone.
 */
import { expect, type Page } from "@playwright/test";
import supportClient from "../../app/lib/support/client.js";

const { STORAGE_KEY } = supportClient;

/** The launcher as drawn: whether it stepped aside, and whether a live control is under its resting spot (measured here, not read from the product). */
async function launcherState(page: Page) {
  return page.locator('button[aria-label="Open support chat"]').evaluate((el: HTMLElement) => {
    const cs = getComputedStyle(el);
    const size = el.offsetWidth;
    const left = document.documentElement.clientWidth - parseFloat(cs.right) - size;
    const top = document.documentElement.clientHeight - parseFloat(cs.bottom) - size;
    const controls = "a[href], button, input, textarea, select, [role=button]";
    let covered = false;
    for (let i = 0; i <= 4; i += 1) {
      for (let j = 0; j <= 4; j += 1) {
        for (const node of document.elementsFromPoint(left + 1 + ((size - 2) * i) / 4, top + 1 + ((size - 2) * j) / 4)) {
          const c = node.closest(controls);
          if (c && !el.contains(c) && !c.matches(":disabled, [aria-disabled=true]") && !c.closest("[hidden], [inert], [aria-hidden=true], [data-chat-widget]")) covered = true;
        }
      }
    }
    const aside = el.getAttribute("aria-hidden") === "true";
    return { aside, covered, takesTaps: cs.pointerEvents !== "none", shown: Number(cs.opacity) > 0.99, tabbable: !el.inert };
  });
}

/**
 * On a phone the closed launcher steps aside while it would sit on a control
 * (useLauncherAvoidance, by design): at every spot it is aside, takes no taps
 * and no focus exactly when a control is under it, and it is whole otherwise.
 * Scrolls from the top until it is there, and fails if the page has no such spot.
 */
export async function scrollToLauncher(page: Page) {
  const end = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
  for (let y = 0; y < end + 90; y += 90) { // the last step is the end of the page itself
    await page.evaluate((top) => window.scrollTo({ top, behavior: "instant" as ScrollBehavior }), y);
    await expect.poll(async () => {
      const s = await launcherState(page);
      const want = { aside: s.covered, covered: s.covered, takesTaps: !s.covered, shown: !s.covered, tabbable: !s.covered };
      return JSON.stringify(s) === JSON.stringify(want) || s;
    }, { message: `launcher at scroll ${y}: aside exactly when it would cover a control` }).toBe(true);
    if (!(await launcherState(page)).covered) return;
  }
  throw new Error("the launcher never came back: no scroll position on this page leaves its spot clear of controls");
}

/** Load the page with this browser copy (or none) and open the support widget. */
export async function openWidget(page: Page, path = "/", seed: string | null = null, { phone = false } = {}) {
  await page.goto(path);
  await page.evaluate(([key, value]) => {
    if (value === null) localStorage.removeItem(key as string); else localStorage.setItem(key as string, value);
  }, [STORAGE_KEY, seed]);
  await page.reload();
  const launcher = page.getByRole("button", { name: "Open support chat" });
  if (phone) await scrollToLauncher(page);
  await expect(launcher).toBeVisible();
  await launcher.click();
  const dialog = page.getByRole("dialog", { name: "GateTest support chat" });
  await expect(dialog).toBeVisible();
  return dialog;
}
