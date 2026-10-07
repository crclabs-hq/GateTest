import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import hue from "../app/lib/admin-hue.js";

// Admin PR #1 — "Tokens, Geist, hue ratchet" (docs/admin-audit/05-synthesis.md
// §6, proof 1): no hue in 0–65° or 330–360° on ANY /admin route, in either
// theme, at 1440×900 and 390×844 — measured on computed style, element by
// element, the way a reader's eye meets it. The source half of the proof is
// tests/admin-hue-ratchet.test.js; the definition of "warm" is the one module
// both import (website/app/lib/admin-hue.js).
//
// Signed in with a LOCAL test admin password: start a server whose env has
// GATETEST_ADMIN_PASSWORD, export the same value to this process, and point
// BASE_URL at it. Never a real credential.

const PASSWORD = process.env.GATETEST_ADMIN_PASSWORD;
const SCREENS = path.join(__dirname, "__screens__", "admin-tokens");

const THEMES = [
  { name: "white", stored: "light", index: 0 },
  { name: "black", stored: "dark", index: 1 },
] as const;

const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
] as const;

/**
 * Elements still allowed to render a warm hue, by route and descriptor. ONLY
 * EVER SHRINKS — an entry is removed the PR its source is fixed. Empty since
 * PR #1: the neutraliser in tokens.css renders every legacy warm utility as
 * ink, and no inline style carries a warm literal.
 */
const HUE_ALLOWLIST: ReadonlyArray<{ route: string; element: RegExp; why: string }> = [];

type Sample = { color: { r: number; g: number; b: number; a: number }; prop: string; element: string };
type Walk = { samples: Sample[]; unreadable: string[]; elements: number };

/**
 * Runs in the page. Every visible element's painted colours — text, fill,
 * borders that have width, outlines, decorations, shadows, gradients, SVG
 * fill/stroke, ::before/::after — normalised through a 1×1 canvas so oklch,
 * color-mix and named colours all come back as sRGB bytes. Distinct colours
 * only, with the first elements that carry each.
 */
function walkColours(): Walk {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const SENTINEL = "#010203";
  const seen = new Map<string, Sample>();
  const unreadable = new Set<string>();
  const COLOR_TOKEN = /(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^()]*\)|#[0-9a-f]{3,8}\b/gi;

  const describe = (el: Element, pseudo = "") => {
    const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).slice(0, 3).join(".") : "";
    const text = (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 32);
    return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${cls ? `.${cls}` : ""}${pseudo} "${text}"`;
  };

  const record = (raw: string, prop: string, element: string) => {
    if (!raw || raw === "none" || raw === "transparent" || raw.startsWith("url(")) return;
    ctx.fillStyle = SENTINEL;
    ctx.fillStyle = raw;
    if (ctx.fillStyle === SENTINEL && raw.toLowerCase() !== SENTINEL) {
      unreadable.add(`${prop}: ${raw}`);
      return;
    }
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    if (a === 0) return;
    const key = `${r},${g},${b},${a}`;
    if (!seen.has(key)) seen.set(key, { color: { r: r / 255, g: g / 255, b: b / 255, a: a / 255 }, prop, element });
  };

  const fromList = (value: string, prop: string, element: string) => {
    for (const token of value.match(COLOR_TOKEN) || []) record(token, prop, element);
  };

  const ownText = (el: Element) => [...el.childNodes].some((n) => n.nodeType === 3 && (n.textContent || "").trim());

  const check = (el: Element, cs: CSSStyleDeclaration, pseudo: string) => {
    const id = describe(el, pseudo);
    if (pseudo || ownText(el) || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(el.tagName)) record(cs.color, "color", id);
    record(cs.backgroundColor, "background-color", id);
    fromList(cs.backgroundImage, "background-image", id);
    fromList(cs.boxShadow, "box-shadow", id);
    for (const side of ["Top", "Right", "Bottom", "Left"] as const) {
      const style = cs.getPropertyValue(`border-${side.toLowerCase()}-style`);
      if (parseFloat(cs.getPropertyValue(`border-${side.toLowerCase()}-width`)) > 0 && style !== "none" && style !== "hidden") {
        record(cs.getPropertyValue(`border-${side.toLowerCase()}-color`), "border-color", id);
      }
    }
    if (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) record(cs.outlineColor, "outline-color", id);
    if (cs.textDecorationLine !== "none" && ownText(el)) record(cs.textDecorationColor, "text-decoration-color", id);
    if (el instanceof SVGElement) {
      record(cs.fill, "fill", id);
      record(cs.stroke, "stroke", id);
    }
    if (el instanceof HTMLInputElement && /checkbox|radio|range/.test(el.type) && cs.accentColor !== "auto") record(cs.accentColor, "accent-color", id);
  };

  let elements = 0;
  for (const el of document.querySelectorAll("body *")) {
    if (el.getClientRects().length === 0) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.opacity === "0") continue;
    elements++;
    check(el, cs, "");
    for (const pseudo of ["::before", "::after"]) {
      const ps = getComputedStyle(el, pseudo);
      if (ps.content && ps.content !== "none" && ps.content !== "normal") check(el, ps, pseudo);
    }
  }
  return { samples: [...seen.values()], unreadable: [...unreadable], elements };
}

async function signIn(page: Page) {
  const res = await page.request.post("/api/admin/auth", { data: { password: PASSWORD } });
  expect(res.status(), "local test admin sign-in").toBe(200);
}

async function settle(page: Page) {
  await page.waitForLoadState("load");
  await page.evaluate(() => document.fonts.ready);
  // Client panels fetch after hydration; give their failure states time to
  // render — a failure state is exactly where a warm hue used to hide.
  await page.waitForTimeout(1500);
}

function warmBreaches(route: string, walk: Walk) {
  return walk.samples
    .filter((s) => hue.breaksHueLaw(s.color) === true)
    .filter((s) => !HUE_ALLOWLIST.some((a) => a.route === route && a.element.test(s.element)))
    .map((s) => {
      const { hue: h } = hue.hueOf(s.color);
      return `${route} ${s.prop} hue ${h.toFixed(0)}° on ${s.element}`;
    });
}

const slug = (route: string) => route.replace(/^\/+/, "").replace(/[^a-z0-9]+/gi, "-") || "root";

test.describe("admin tokens: proof 1, no warm hue on any /admin route", () => {
  test.skip(!PASSWORD, "GATETEST_ADMIN_PASSWORD is not set — the signed-in admin journey cannot run (SKIPPED, not passed)");
  test.describe.configure({ mode: "serial" });

  for (const vp of VIEWPORTS) {
    for (const theme of THEMES) {
      test(`${theme.name} @ ${vp.width}x${vp.height}: every rail route and every in-page tab`, async ({ page }) => {
        test.setTimeout(240_000);
        await page.setViewportSize(vp);
        await page.addInitScript((stored) => localStorage.setItem("gatetest-admin-theme", stored), theme.stored);
        await signIn(page);
        await page.goto("/admin");
        await settle(page);

        // The rail is the one definition of the admin's routes.
        const routes = await page.locator('aside[aria-label="Admin sections"] nav a').evaluateAll((links) =>
          links.map((a) => new URL((a as HTMLAnchorElement).href).pathname),
        );
        expect(routes.length, "rail links").toBeGreaterThanOrEqual(9);

        const breaches: string[] = [];
        const unreadable: string[] = [];
        fs.mkdirSync(SCREENS, { recursive: true });
        for (const route of routes) {
          await page.goto(route);
          await settle(page);
          await expect(page.locator("html")).toHaveAttribute("data-theme", theme.stored);
          const walk = await page.evaluate(walkColours);
          expect(walk.elements, `${route} rendered nothing to measure`).toBeGreaterThan(10);
          breaches.push(...warmBreaches(route, walk));
          unreadable.push(...walk.unreadable.map((u) => `${route} ${u}`));
          await page.screenshot({ path: path.join(SCREENS, `${slug(route)}-${theme.name}-${vp.width}.png`) });
        }

        // /admin still hides ten views behind URL-less tabs (PR #4 lifts them
        // into routes); until then the walk clicks every one.
        await page.goto("/admin");
        await settle(page);
        const tabs = page.getByRole("tab");
        const tabCount = await tabs.count();
        expect(tabCount, "in-page admin tabs").toBeGreaterThan(5);
        for (let i = 0; i < tabCount; i++) {
          const name = ((await tabs.nth(i).textContent()) || `tab-${i}`).trim();
          await tabs.nth(i).click();
          await settle(page);
          const walk = await page.evaluate(walkColours);
          breaches.push(...warmBreaches(`/admin [tab: ${name}]`, walk));
          unreadable.push(...walk.unreadable.map((u) => `/admin [tab: ${name}] ${u}`));
          await page.screenshot({ path: path.join(SCREENS, `admin-tab-${slug(name)}-${theme.name}-${vp.width}.png`) });
        }

        expect(unreadable, "colours the walk could not read (cannot tell is not a pass)").toEqual([]);
        expect(breaches, "warm hues rendered in the admin").toEqual([]);
      });
    }
  }
});

test.describe("admin tokens: the walk's own controls", () => {
  test.skip(!PASSWORD, "GATETEST_ADMIN_PASSWORD is not set — the signed-in admin journey cannot run (SKIPPED, not passed)");

  test("POSITIVE CONTROL: a planted warm text, oklch border and gradient are each caught", async ({ page }) => {
    await signIn(page);
    await page.goto("/admin/health");
    await settle(page);
    await page.evaluate(() => {
      const p = document.createElement("p");
      p.textContent = "planted";
      p.style.cssText = "color:#dc2626;border:2px solid oklch(0.75 0.17 70);background-image:linear-gradient(#f59e0b,#fff)";
      document.body.appendChild(p);
    });
    const found = warmBreaches("/admin/health", await page.evaluate(walkColours)).join("\n");
    expect(found).toMatch(/color hue \d+° on p "planted"/);
    expect(found).toMatch(/border-color hue \d+° on p "planted"/);
    expect(found).toMatch(/background-image hue \d+° on p "planted"/);
  });

  test("NEGATIVE CONTROL: a legacy warm utility inside the admin renders as ink (the neutraliser is load-bearing)", async ({ page }) => {
    await signIn(page);
    await page.goto("/admin/health");
    await settle(page);
    const planted = await page.evaluate(() => {
      const p = document.createElement("p");
      p.className = "text-red-700 bg-amber-50 border border-red-200";
      p.textContent = "legacy";
      document.querySelector(".gt-admin-page")!.appendChild(p);
      const cs = getComputedStyle(p);
      return { color: cs.color, weight: cs.fontWeight };
    });
    expect(warmBreaches("/admin/health", await page.evaluate(walkColours))).toEqual([]);
    expect(hue.breaksHueLaw(planted.color)).toBe(false);
    expect(planted.weight, "danger keeps its emphasis as weight").toBe("600");
  });
});

test.describe("admin tokens: theme contract, rail, Geist, theme control", () => {
  test.skip(!PASSWORD, "GATETEST_ADMIN_PASSWORD is not set — the signed-in admin journey cannot run (SKIPPED, not passed)");

  for (const theme of THEMES) {
    test(`${theme.name}: computed tokens equal the §2 table; rail is bg; type is Geist`, async ({ page }) => {
      await page.addInitScript((stored) => localStorage.setItem("gatetest-admin-theme", stored), theme.stored);
      await signIn(page);
      await page.goto("/admin/health");
      await settle(page);

      const computed = await page.evaluate((names) => {
        const cs = getComputedStyle(document.documentElement);
        return Object.fromEntries(names.map((n) => [n, cs.getPropertyValue(n).trim().toLowerCase()]));
      }, Object.keys(hue.ADMIN_THEME_TOKENS));
      for (const [name, values] of Object.entries(hue.ADMIN_THEME_TOKENS)) {
        expect(computed[name], name).toBe(values[theme.index]);
      }

      const shell = await page.evaluate(() => {
        const rail = document.querySelector(".gt-admin-sidebar")!;
        const root = document.querySelector(".gt-admin-root")!;
        const current = document.querySelector('.gt-admin-nav-link[aria-current="page"]')!;
        return {
          rail: getComputedStyle(rail).backgroundColor,
          page: getComputedStyle(root).backgroundColor,
          bar: getComputedStyle(current, "::before").backgroundColor,
          font: getComputedStyle(root).fontFamily,
          geistLoaded: [...document.fonts].some((f) => /geist/i.test(f.family) && f.status === "loaded"),
        };
      });
      expect(shell.rail, "the rail is the page background, not a dark sidebar").toBe(shell.page);
      expect(shell.page).toBe(theme.name === "white" ? "rgb(255, 255, 255)" : "rgb(0, 0, 0)");
      const accent = hue.parseColor(hue.ADMIN_THEME_TOKENS["--gt-admin-accent"][theme.index])!;
      expect(hue.parseColor(shell.bar), "current-nav bar is the accent").toEqual(accent);
      expect(shell.font.toLowerCase()).toContain("geist");
      expect(shell.geistLoaded, "a Geist face actually loaded").toBe(true);
    });
  }

  test("theme control: one tab stop, arrows select, White/Black stamp data-theme, System follows the OS", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await signIn(page);
    await page.goto("/admin");
    await settle(page);

    const group = page.getByRole("radiogroup", { name: "Theme" });
    const radios = group.getByRole("radio");
    await expect(radios).toHaveText(["System", "White", "Black"]);
    for (let i = 0; i < 3; i++) await expect(radios.nth(i)).not.toHaveAttribute("aria-pressed", /.*/);

    // System + OS dark → Black values without any data-theme attribute.
    await expect(radios.nth(0)).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("html")).not.toHaveAttribute("data-theme", /.*/);
    const sysBg = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--gt-admin-bg").trim());
    expect(sysBg).toBe("#000000");
    await expect(radios.nth(0)).toHaveAttribute("tabindex", "0");
    await expect(radios.nth(1)).toHaveAttribute("tabindex", "-1");

    await radios.nth(0).focus();
    await page.keyboard.press("ArrowRight");
    await expect(radios.nth(1)).toBeFocused();
    await expect(radios.nth(1)).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    await page.keyboard.press("ArrowRight");
    await expect(radios.nth(2)).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

    await page.keyboard.press("ArrowRight"); // wraps to System
    await expect(radios.nth(0)).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("html")).not.toHaveAttribute("data-theme", /.*/);

    await page.keyboard.press("End");
    await page.reload();
    await settle(page);
    await expect(page.locator("html"), "the choice survives a reload, applied before paint").toHaveAttribute("data-theme", "dark");
  });
});
