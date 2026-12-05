/**
 * The design of the support launcher on a phone.
 */
import { expect, type Page } from "@playwright/test";
import { asDesigned, launcherState } from "../../../tests/helpers/launcher-spot";

/**
 * On a phone the closed launcher steps aside while it would sit on a control
 * (useLauncherAvoidance, by design): at every spot it is aside, takes no taps
 * and no focus exactly when a control is under it, and it is whole otherwise.
 * Scrolls from the top until it is there, and fails if the page has no such spot.
 */
export async function scrollToLauncher(page: Page) {
  const launcher = page.locator('button[aria-label="Open support chat"]');
  const end = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
  for (let y = 0; y < end + 90; y += 90) { // the last step is the end of the page itself
    await page.evaluate((top) => window.scrollTo({ top, behavior: "instant" as ScrollBehavior }), y);
    await expect.poll(async () => {
      const s = await launcher.evaluate(launcherState);
      return asDesigned(s) || s;
    }, { message: `launcher at scroll ${y}: aside exactly when it would cover a control` }).toBe(true);
    if (!(await launcher.evaluate(launcherState)).covered) return page.getByRole("button", { name: "Open support chat" });
  }
  throw new Error("the launcher never came back: no scroll position on this page leaves its spot clear of controls");
}
