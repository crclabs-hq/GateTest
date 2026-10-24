import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import hue from "../app/lib/admin-hue.js";
import { CONTROL_SELECTOR, walkControlContrast, lowContrast, unmeasuredControls } from "./admin-contrast";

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

// Every test in this file is a signed-in proof. Without a local test password
// it cannot run, and "cannot run" is cannot-tell: it FAILS here with the
// reason, rather than skipping into a summary that reads as green.
test.beforeEach(() => {
  expect(PASSWORD, "GATETEST_ADMIN_PASSWORD is not set — start a local server with a test admin password and export the same value (see above)").toBeTruthy();
});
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
 * ink, no inline style carries a warm literal, and no admin source carries a
 * pictographic glyph (tests/admin-hue-ratchet.test.js holds that at zero) —
 * the walk below draws every glyph it meets, so this claim is measured.
 */
const HUE_ALLOWLIST: ReadonlyArray<{ route: string; element: RegExp; why: string }> = [];

type RGBA = { r: number; g: number; b: number; a: number };
type Sample = { color: RGBA; prop: string; element: string };
/** One pictographic glyph as painted: its distinct pixel colours with counts. */
type Glyph = { glyph: string; element: string; pixels: Array<[number, number, number, number, number]> };
type Walk = { samples: Sample[]; glyphs: Glyph[]; unreadable: string[]; elements: number };

/**
 * Runs in the page. Every visible element's painted colours — text, fill,
 * borders that have width, outlines, decorations, shadows, gradients, SVG
 * fill/stroke, ::before/::after — normalised through a 1×1 canvas so oklch,
 * color-mix and named colours all come back as sRGB bytes. Distinct colours
 * only, with the first elements that carry each.
 *
 * Colour-font glyphs (❌ 🧠 ⚡ …) take their colour from the font, not from
 * `color`, so computed style cannot see them: every visible grapheme matching
 * `pictographicSource` (admin-hue.js PICTOGRAPHIC_RE, passed in — one
 * definition) is drawn onto a canvas in its element's own font and colour,
 * and its pixels come back for the hue law to judge.
 */
function walkColours(pictographicSource: string): Walk {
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

  // Glyph painter: 48px on a 96×64 canvas, the element's font stack and text
  // colour, pixels at alpha ≥ 50% only (anti-aliased edges carry no hue).
  const PICTO = new RegExp(pictographicSource, "u");
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const gCanvas = document.createElement("canvas");
  gCanvas.width = 96;
  gCanvas.height = 64;
  const g = gCanvas.getContext("2d", { willReadFrequently: true })!;
  const glyphs = new Map<string, Glyph>();
  const paintGlyphs = (text: string, cs: CSSStyleDeclaration, element: string) => {
    for (const { segment } of segmenter.segment(text)) {
      if (!PICTO.test(segment)) continue;
      const key = `${segment}|${cs.fontFamily}|${cs.color}`;
      if (glyphs.has(key)) continue;
      g.clearRect(0, 0, 96, 64);
      g.font = `${cs.fontStyle} ${cs.fontWeight} 48px ${cs.fontFamily}`;
      g.fillStyle = cs.color;
      g.textBaseline = "middle";
      g.fillText(segment, 8, 32);
      const data = g.getImageData(0, 0, 96, 64).data;
      const tally = new Map<string, number>();
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 128) continue;
        const k = `${data[i]},${data[i + 1]},${data[i + 2]},${data[i + 3]}`;
        tally.set(k, (tally.get(k) || 0) + 1);
      }
      const pixels = [...tally].map(([k, n]) => [...k.split(",").map(Number), n] as [number, number, number, number, number]);
      glyphs.set(key, { glyph: segment, element, pixels });
    }
  };

  let elements = 0;
  for (const el of document.querySelectorAll("body *")) {
    if (el.getClientRects().length === 0) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.opacity === "0") continue;
    elements++;
    check(el, cs, "");
    for (const n of el.childNodes) if (n.nodeType === 3 && n.textContent) paintGlyphs(n.textContent, cs, describe(el));
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) paintGlyphs(`${el.value} ${el.placeholder}`, cs, describe(el));
    for (const pseudo of ["::before", "::after"]) {
      const ps = getComputedStyle(el, pseudo);
      if (ps.content && ps.content !== "none" && ps.content !== "normal") {
        check(el, ps, pseudo);
        paintGlyphs(ps.content, ps, describe(el, pseudo));
      }
    }
  }
  return { samples: [...seen.values()], glyphs: [...glyphs.values()], unreadable: [...unreadable], elements };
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

const measure = (page: Page) => page.evaluate(walkColours, hue.PICTOGRAPHIC_RE.source);
const measureControls = (page: Page) => page.evaluate(walkControlContrast, CONTROL_SELECTOR);

const allowed = (route: string, element: string) => HUE_ALLOWLIST.some((a) => a.route === route && a.element.test(element));

function warmBreaches(route: string, walk: Walk) {
  const css = walk.samples
    .filter((s) => hue.breaksHueLaw(s.color) === true)
    .filter((s) => !allowed(route, s.element))
    .map((s) => {
      const { hue: h } = hue.hueOf(s.color);
      return `${route} ${s.prop} hue ${h.toFixed(0)}° on ${s.element}`;
    });
  // A glyph breaks the law when any of its solid pixels is warm.
  const glyphs = walk.glyphs
    .filter((gl) => !allowed(route, gl.element))
    .map((gl) => {
      const painted = gl.pixels.reduce((n, p) => n + p[4], 0);
      const warm = gl.pixels
        .filter(([r, g, b, a]) => hue.breaksHueLaw({ r: r / 255, g: g / 255, b: b / 255, a: a / 255 }) === true)
        .reduce((n, p) => n + p[4], 0);
      return { gl, painted, warm };
    })
    .filter((x) => x.warm > 0)
    .map(({ gl, painted, warm }) => {
      const cp = [...gl.glyph].map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase()}`).join(" ");
      return `${route} glyph ${gl.glyph} (${cp}) ${warm} of ${painted} pixels warm on ${gl.element}`;
    });
  return [...css, ...glyphs];
}

/** A glyph that painted no solid pixel was not measured — cannot tell, never a pass. */
const blankGlyphs = (route: string, walk: Walk) =>
  walk.glyphs.filter((gl) => gl.pixels.length === 0).map((gl) => `${route} glyph ${gl.glyph} painted nothing on ${gl.element}`);

const slug = (route: string) => route.replace(/^\/+/, "").replace(/[^a-z0-9]+/gi, "-") || "root";

/**
 * Walk every rail route and every in-page tab; collect breaches, colours the
 * walk could not read and glyphs that painted nothing. `tag` names the
 * screenshot set ("" for live responses, "-api500" for the failure pass).
 */
async function walkAdmin(page: Page, theme: (typeof THEMES)[number], width: number, tag: string) {
  await page.goto("/admin");
  await settle(page);

  // The rail is the one definition of the admin's routes.
  const routes = await page.locator('aside[aria-label="Admin sections"] nav a').evaluateAll((links) =>
    links.map((a) => new URL((a as HTMLAnchorElement).href).pathname),
  );
  expect(routes.length, "rail links").toBeGreaterThanOrEqual(9);

  const breaches: string[] = [];
  const unreadable: string[] = [];
  const faint: string[] = [];
  let controls = 0;
  const take = async (where: string, walk: Walk) => {
    breaches.push(...warmBreaches(where, walk));
    unreadable.push(...walk.unreadable.map((u) => `${where} ${u}`), ...blankGlyphs(where, walk));
    // Hue alone let ink-on-ink through (PR #991 review): judge every label's contrast too.
    const samples = await measureControls(page);
    controls += samples.length;
    faint.push(...lowContrast(where, samples));
    unreadable.push(...unmeasuredControls(where, samples));
  };
  fs.mkdirSync(SCREENS, { recursive: true });
  for (const route of routes) {
    await page.goto(route);
    await settle(page);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme.stored);
    const walk = await measure(page);
    expect(walk.elements, `${route} rendered nothing to measure`).toBeGreaterThan(10);
    await take(route, walk);
    await page.screenshot({ path: path.join(SCREENS, `${slug(route)}-${theme.name}-${width}${tag}.png`) });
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
    await take(`/admin [tab: ${name}]`, await measure(page));
    await page.screenshot({ path: path.join(SCREENS, `admin-tab-${slug(name)}-${theme.name}-${width}${tag}.png`) });
  }
  expect(controls, "anti-vacuity: the contrast walk measured labelled controls").toBeGreaterThan(20);
  return { breaches, unreadable, faint };
}

test.describe("admin tokens: proof 1, no warm hue on any /admin route", () => {
  test.describe.configure({ mode: "serial" });

  for (const vp of VIEWPORTS) {
    for (const theme of THEMES) {
      test(`${theme.name} @ ${vp.width}x${vp.height}: every rail route and every in-page tab`, async ({ page }) => {
        test.setTimeout(240_000);
        await page.setViewportSize(vp);
        await page.addInitScript((stored) => localStorage.setItem("gatetest-admin-theme", stored), theme.stored);
        await signIn(page);
        const { breaches, unreadable, faint } = await walkAdmin(page, theme, vp.width, "");
        expect(unreadable, "colours or glyphs the walk could not read (cannot tell is not a pass)").toEqual([]);
        expect(breaches, "warm hues rendered in the admin").toEqual([]);
        expect(faint, "control labels under WCAG AA (4.5:1, 3:1 large)").toEqual([]);
      });
    }
  }

  // Failure states are where warm hues and emoji used to hide, and a no-DB
  // run never reaches most of them: every browser /api call answers 500.
  for (const theme of THEMES) {
    test(`${theme.name} @ 1440x900 with every /api call failing: the failure states carry no warm hue`, async ({ page }) => {
      test.setTimeout(240_000);
      await page.setViewportSize(VIEWPORTS[0]);
      await page.addInitScript((stored) => localStorage.setItem("gatetest-admin-theme", stored), theme.stored);
      await signIn(page);
      let failed = 0;
      await page.route("**/api/**", (route) => {
        failed++;
        return route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"forced by admin-tokens.spec"}' });
      });
      const { breaches, unreadable, faint } = await walkAdmin(page, theme, 1440, "-api500");
      expect(failed, "anti-vacuity: the panels did call /api and got 500").toBeGreaterThan(0);
      expect(unreadable, "colours or glyphs the walk could not read (cannot tell is not a pass)").toEqual([]);
      expect(breaches, "warm hues rendered in the admin's failure states").toEqual([]);
      expect(faint, "control labels under WCAG AA in the failure states").toEqual([]);
    });
  }
});

test.describe("admin tokens: the walk's own controls", () => {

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
    const found = warmBreaches("/admin/health", await measure(page)).join("\n");
    expect(found).toMatch(/color hue \d+° on p "planted"/);
    expect(found).toMatch(/border-color hue \d+° on p "planted"/);
    expect(found).toMatch(/background-image hue \d+° on p "planted"/);
  });

  test("GLYPH CONTROL PAIR: colour emoji in ink text are caught by their pixels; the design-law marks are not", async ({ page }) => {
    await signIn(page);
    await page.goto("/admin/health");
    await settle(page);
    // The page itself carries no glyph breach before planting.
    expect(warmBreaches("/admin/health", await measure(page)).filter((b) => b.includes(" glyph "))).toEqual([]);
    await page.evaluate(() => {
      const host = document.querySelector(".gt-admin-page")!;
      const plant = (id: string, text: string) => {
        const p = document.createElement("p");
        p.id = id;
        p.textContent = text;
        host.appendChild(p);
      };
      plant("emoji-red", "❌ planted"); // the reviewer's PlatformsTab glyph
      plant("emoji-pink", "🧠 planted"); // the reviewer's WatchdogBriefing glyph
      plant("emoji-vs16", "⚠️ planted");
      plant("marks", "■ ◆ ◐ ○ ● ◌ ✓ ✗ planted");
    });
    const walk = await measure(page);
    const found = warmBreaches("/admin/health", walk).join("\n");
    // The CSS colour of every planted <p> is ink — only the pixel check can see these.
    expect(found).not.toMatch(/ color hue .* on p#emoji/);
    expect(found).toMatch(/glyph ❌ \(U\+274C\) \d+ of \d+ pixels warm on p#emoji-red/);
    expect(found).toMatch(/glyph 🧠 \(U\+1F9E0\) \d+ of \d+ pixels warm on p#emoji-pink/);
    expect(found).toMatch(/glyph ⚠️ \(U\+26A0 U\+FE0F\) \d+ of \d+ pixels warm on p#emoji-vs16/);
    expect(found).not.toMatch(/p#marks/);
    expect(walk.glyphs.some((gl) => gl.element.startsWith("p#marks")), "marks are shapes, not pictographs — never drawn").toBe(false);
    expect(blankGlyphs("/admin/health", walk)).toEqual([]);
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
    expect(warmBreaches("/admin/health", await measure(page))).toEqual([]);
    expect(hue.breaksHueLaw(planted.color)).toBe(false);
    expect(planted.weight, "danger keeps its emphasis as weight").toBe("600");
  });

  for (const theme of THEMES) {
    test(`CONTRAST CONTROL PAIR (${theme.name}): a primary button with its own inline background is caught; the ink one is not`, async ({ page }) => {
      await page.addInitScript((stored) => localStorage.setItem("gatetest-admin-theme", stored), theme.stored);
      await signIn(page);
      await page.goto("/admin/health");
      await settle(page);
      expect(lowContrast("/admin/health", await measureControls(page)), "the page is clean before planting").toEqual([]);
      await page.evaluate(() => {
        const host = document.querySelector(".gt-admin-page")!;
        const plant = (id: string, inline: string) => {
          const b = document.createElement("button");
          b.id = id;
          b.className = "btn-primary px-6 py-3 text-sm";
          b.textContent = "planted";
          if (inline) b.setAttribute("style", inline);
          host.appendChild(b);
        };
        plant("ink", "");
        plant("inline-111827", "background: #111827"); // the Forensic Scan button that shipped
        plant("inline-0f766e", "background: #0f766e"); // "Refresh confidence"
      });
      const found = lowContrast("/admin/health", await measureControls(page)).join("\n");
      expect(found).not.toMatch(/button#ink/);
      if (theme.name === "black") {
        // Black labels are #000: on the reviewer's two grounds they measured 1.18:1 and 3.84:1.
        expect(found).toMatch(/1\.1\d:1 .*button#inline-111827/);
        expect(found).toMatch(/3\.8\d:1 .*button#inline-0f766e/);
      }
    });
  }
});

test.describe("admin tokens: theme contract, rail, Geist, theme control", () => {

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
      // Compared as colours, not strings: a production build's minified CSS
      // writes `#fff` for `#ffffff` (3 failures under `next start`, 2026-10-24).
      for (const [name, values] of Object.entries(hue.ADMIN_THEME_TOKENS)) {
        expect(hue.parseColor(computed[name]), `${name} = ${JSON.stringify(computed[name])}`).toEqual(hue.parseColor(values[theme.index]));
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
    expect(hue.parseColor(sysBg), `--gt-admin-bg = ${JSON.stringify(sysBg)}`).toEqual(hue.parseColor(hue.ADMIN_THEME_TOKENS["--gt-admin-bg"][1]));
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
