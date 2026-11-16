/**
 * Shared journey helpers for the onboarding Playwright matrix
 * (docs/onboarding-audit/05-synthesis.md §8, PR 1).
 *
 * Every onboarding journey runs in four projects: white-1440, black-1440,
 * white-390, black-390. The public site is ONE dark theme (DESIGN.md
 * section 2): "white" and "black" are the OS asking for light or dark, and
 * the contract is that BOTH render the same dark page, never stamp
 * `data-theme` on <html>, and carry no theme control. Running the matrix
 * under a light OS preference is what proves the page does not follow it.
 * The operator console keeps its own stored White / Black choice, so for
 * /admin paths the helpers still write that choice and expect its stamp.
 *
 * The design law these helpers measure: one structure whatever the OS
 * asks, no horizontal scroll at any width, tap targets of
 * at least 24 px (WCAG 2.5.8), and every page tested while paid plans are
 * paused, because that is what a visitor sees today.
 */
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { ADMIN_THEME_STORAGE_KEY } from "../../app/admin/theme-script";
import { SALES_PAUSED_MESSAGE } from "../../app/lib/sales-pause";

export type Theme = "white" | "black";
export type Width = 1440 | 390;
export type ProjectName = `${Theme}-${Width}`;

/** The two values each project sets: the OS preference and the console's stored choice (admin paths only). */
export const THEMES: Record<Theme, { colorScheme: "light" | "dark"; dataTheme: "light" | "dark" }> = {
  white: { colorScheme: "light", dataTheme: "light" },
  black: { colorScheme: "dark", dataTheme: "dark" },
};

export const VIEWPORTS: Record<Width, { width: number; height: number }> = {
  1440: { width: 1440, height: 900 },
  390: { width: 390, height: 844 },
};

/**
 * WCAG 2.5.8 minimum (24 px) everywhere. The design law asks 44 px on
 * phones; `mobile` is exported so a journey can opt in once its page meets it.
 */
export const TAP_TARGET_MIN = { wcag: 24, mobile: 44 } as const;

/** The one stored theme key left: the admin shell's. Public pages have none. */
const THEME_KEYS = [ADMIN_THEME_STORAGE_KEY];

export const PROJECT_NAMES: readonly ProjectName[] = ["white-1440", "black-1440", "white-390", "black-390"];

/** Parse the running project. An unknown project fails loudly, never passes vacuously. */
export function projectOf(testInfo: TestInfo): { theme: Theme; width: Width } {
  const m = /^(white|black)-(1440|390)$/.exec(testInfo.project.name);
  if (!m) throw new Error(`not an onboarding matrix project: "${testInfo.project.name}" (expected one of ${PROJECT_NAMES.join(", ")})`);
  return { theme: m[1] as Theme, width: Number(m[2]) as Width };
}

/** `storageState` for a project: the console's stored choice, so an admin first paint is already themed. */
export function themeStorageState(baseURL: string, theme: Theme) {
  const value = THEMES[theme].dataTheme;
  return {
    cookies: [],
    origins: [{ origin: new URL(baseURL).origin, localStorage: THEME_KEYS.map((name) => ({ name, value })) }],
  };
}

/**
 * The public single-theme contract, asserted on the loaded page: <html> has
 * no `data-theme`, the page declares `color-scheme: dark` whatever the OS
 * asked, and the body paints a dark ground (luminance under 0.1). A page
 * that followed a light OS preference, or a leftover theme stamp, fails here.
 */
export async function expectOneDarkTheme(page: Page, where: string): Promise<void> {
  await expect(page.locator("html"), `${where}: <html> carries a data-theme`).not.toHaveAttribute("data-theme", /./);
  const probe = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    ctx.fillStyle = getComputedStyle(document.body).backgroundColor;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    const lin = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
    return { scheme: cs.colorScheme, luminance: 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b) };
  });
  expect(probe.scheme, `${where}: color-scheme`).toBe("dark");
  expect(probe.luminance, `${where}: body ground luminance ${probe.luminance.toFixed(3)} is not dark`).toBeLessThan(0.1);
}

/**
 * Open `pathname` the way a returning visitor would, with the OS preference
 * the project names. Public pages must come up as the one dark theme either
 * way (expectOneDarkTheme); /admin pages get the console's stored choice
 * written and its `data-theme` stamp checked. Fails on an error status.
 */
export async function gotoInTheme(page: Page, pathname: string, theme: Theme): Promise<void> {
  const { colorScheme, dataTheme } = THEMES[theme];
  const admin = pathname === "/admin" || pathname.startsWith("/admin/");
  await page.emulateMedia({ colorScheme });
  await page.goto(pathname);
  await page.evaluate(([keys, v]) => {
    for (const k of keys as string[]) localStorage.setItem(k, v as string);
  }, [THEME_KEYS, dataTheme] as const);
  const res = await page.reload();
  expect(res?.status() ?? 0, `${pathname} answered HTTP ${res?.status()}`).toBeLessThan(400);
  await settle(page);
  if (admin) await expect(page.locator("html")).toHaveAttribute("data-theme", dataTheme);
  else await expectOneDarkTheme(page, `${pathname} under a ${colorScheme} OS`);
}

/**
 * Let layout reach its resting state: the load event, then up to 10 s for
 * the network to go quiet (a page that keeps a request open, such as the
 * dev server on a cold compile, must not hang the journey; it is recorded
 * as an annotation instead), then webfonts.
 */
export async function settle(page: Page): Promise<void> {
  await page.waitForLoadState("load");
  const idle = await page.waitForLoadState("networkidle", { timeout: 10_000 }).then(() => true, () => false);
  if (!idle) test.info().annotations.push({ type: "network-not-idle", description: `${page.url()} still had requests in flight after 10 s` });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

/**
 * Open the phone drawer and return its nav. Retries the click: a tap that
 * lands before hydration has no handler yet and opens nothing.
 */
export async function openMobileMenu(page: Page): Promise<Locator> {
  const nav = page.getByRole("navigation", { name: "Primary (mobile)" });
  await expect(async () => {
    if (await nav.isVisible()) return;
    await page.getByRole("button", { name: "Open menu" }).click();
    await expect(nav).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  return nav;
}

/**
 * Serve GET /api/sales-status as paused, with the server's own message.
 * Returns a counter of how many times the page asked, so a journey can tell
 * "paused state rendered" from "the page never checked".
 */
export async function mockSalesStatusPaused(page: Page): Promise<{ requests: () => number }> {
  let n = 0;
  await page.route("**/api/sales-status", (route) => {
    n += 1;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "Cache-Control": "no-store" },
      body: JSON.stringify({ paused: true, message: SALES_PAUSED_MESSAGE }),
    });
  });
  return { requests: () => n };
}

/**
 * The page's element outline: one line per element, indented by depth,
 * `tag[role=…]`. Text, classes and attributes are left out on purpose —
 * themes may change values, never structure. Script/style plumbing and the
 * dev-server overlay are skipped; `[data-outline-ignore]` opts a subtree out
 * (use it only for content that is live by nature, with a reason beside it).
 */
export async function domOutline(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const skip = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "LINK", "META", "NEXTJS-PORTAL"]);
    const out: string[] = [];
    const walk = (el: Element, depth: number) => {
      for (const c of Array.from(el.children)) {
        if (skip.has(c.tagName.toUpperCase()) || c.hasAttribute("data-outline-ignore")) continue;
        const role = c.getAttribute("role");
        out.push(`${"  ".repeat(depth)}${c.tagName.toLowerCase()}${role ? `[role=${role}]` : ""}`);
        walk(c, depth + 1);
      }
    };
    walk(document.body, 0);
    return out;
  });
}

/** First divergence between two outlines with context, or null when identical. */
export function outlineDiff(a: string[], b: string[], labels: [string, string] = ["a", "b"]): string | null {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] === b[i]) continue;
    const from = Math.max(0, i - 3);
    const show = (xs: string[]) => xs.slice(from, i + 4).map((l, j) => `${from + j === i ? ">" : " "} ${from + j}: ${l}`).join("\n");
    return `outlines diverge at element ${i} (${labels[0]} has ${a.length}, ${labels[1]} has ${b.length})\n` +
      `--- ${labels[0]}\n${show(a)}\n--- ${labels[1]}\n${show(b)}`;
  }
  return null;
}

/**
 * Horizontal overflow of the document. `overflowing` names the widest
 * elements past the right edge so a failure says where to look.
 */
export async function horizontalOverflow(page: Page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    const vw = root.clientWidth;
    const overflowing = Array.from(document.body.querySelectorAll("*"))
      .map((e) => ({ e, r: e.getBoundingClientRect() }))
      .filter(({ r }) => r.width > 0 && r.right > vw + 1)
      .sort((x, y) => y.r.right - x.r.right)
      .slice(0, 5)
      .map(({ e, r }) => {
        const cls = typeof e.className === "string" ? e.className.trim().split(/\s+/).slice(0, 3).join(".") : "";
        return `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ""}${cls ? `.${cls}` : ""} right=${Math.round(r.right)}`;
      });
    return { scrollWidth: root.scrollWidth, clientWidth: vw, overflowing };
  });
}

export async function expectNoHorizontalScroll(page: Page, where: string): Promise<void> {
  const o = await horizontalOverflow(page);
  expect(o.scrollWidth, `${where}: scrollWidth ${o.scrollWidth} > clientWidth ${o.clientWidth}; widest: ${o.overflowing.join(" | ")}`)
    .toBe(o.clientWidth);
}

/**
 * Interactive elements smaller than `min` px in either dimension. Exempt,
 * as WCAG 2.5.8 allows: links set inline in a sentence, hidden or
 * visually-hidden elements (skip links until focused), disabled controls.
 */
export async function smallTapTargets(page: Page, min: number, scope = "body"): Promise<string[]> {
  return page.evaluate(([minPx, root]) => {
    const sel = "a[href], button, input:not([type=hidden]), select, textarea, summary, " +
      "[role=button], [role=link], [role=tab], [role=radio], [role=checkbox], [role=switch], [role=menuitem]";
    const inSentence = (el: Element) => {
      if (getComputedStyle(el).display !== "inline") return false;
      const p = el.parentElement;
      return !!p && Array.from(p.childNodes).some((n) => n.nodeType === Node.TEXT_NODE && (n.textContent || "").trim().length > 0);
    };
    return Array.from(document.querySelectorAll(root)).flatMap((r) => Array.from(r.querySelectorAll(sel)))
      .filter((el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
      .filter((el) => !(el as HTMLButtonElement).disabled && el.getAttribute("aria-disabled") !== "true")
      .map((el) => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ r }) => r.width > 1 && r.height > 1)
      .filter(({ el, r }) => (r.width < minPx || r.height < minPx) && !inSentence(el))
      .map(({ el, r }) => {
        const name = (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40);
        return `${el.tagName.toLowerCase()} "${name}" ${Math.round(r.width)}x${Math.round(r.height)}`;
      });
  }, [min, scope] as const);
}

/** `scope` narrows the check to the region a journey owns (default: the whole body). */
export async function expectTapTargets(page: Page, min: number, where: string, scope = "body"): Promise<void> {
  const small = await smallTapTargets(page, min, scope);
  expect(small, `${where}: ${small.length} tap targets under ${min}px:\n${small.join("\n")}`).toEqual([]);
}

/**
 * Save a full-page screenshot under e2e/__screens__/<spec>/<project>-<name>.png
 * (gitignored) and attach it to the report. Returns the repo-relative path.
 */
export async function saveScreen(page: Page, testInfo: TestInfo, spec: string, name: string): Promise<string> {
  const dir = path.join(__dirname, "..", "__screens__", spec);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${testInfo.project.name}-${name}.png`);
  await page.screenshot({ path: file, fullPage: true, animations: "disabled" });
  await testInfo.attach(`${testInfo.project.name}-${name}`, { path: file, contentType: "image/png" });
  return path.relative(path.join(__dirname, "..", ".."), file).replace(/\\/g, "/");
}
