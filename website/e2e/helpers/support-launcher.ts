/**
 * Opening the support widget, and the design of its launcher on a phone.
 */
import { expect, type Page } from "@playwright/test";
import supportClient from "../../app/lib/support/client.js";
import { asDesigned, launcherState } from "../../../tests/helpers/launcher-spot";

const { STORAGE_KEY } = supportClient;

/**
 * On a phone the closed launcher steps aside while it would sit on a control
 * (useLauncherAvoidance, by design): at every spot it is aside, takes no taps
 * and no focus exactly when a control is under it, and it is whole otherwise.
 * Scrolls from the top until it is there, and fails if the page has no such spot.
 */
async function scrollToLauncher(page: Page) {
  const launcher = page.locator('button[aria-label="Open support chat"]');
  const end = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
  for (let y = 0; y < end + 90; y += 90) { // the last step is the end of the page itself
    await page.evaluate((top) => window.scrollTo({ top, behavior: "instant" as ScrollBehavior }), y);
    await expect.poll(async () => {
      const s = await launcher.evaluate(launcherState);
      return asDesigned(s) || s;
    }, { message: `launcher at scroll ${y}: aside exactly when it would cover a control` }).toBe(true);
    if (!(await launcher.evaluate(launcherState)).covered) return;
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
