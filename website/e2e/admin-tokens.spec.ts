import { test, expect, chromium, type Browser, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import hue from "../app/lib/admin-hue.js";
import { CONTROL_SELECTOR, walkControlContrast, lowContrast, unmeasuredControls } from "./admin-contrast";
import { COLOUR_EMOJI_NOT_CHECKED } from "../../scripts/ops/e2e-not-checked.js";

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
/** What the in-page walk returns. */
type PageWalk = { samples: Sample[]; glyphs: Glyph[]; unreadable: string[]; elements: number };
/**
 * A measurement: the page walk plus whether this browser can paint a colour
 * emoji at all (`colourEmoji`, from `colourEmojiAvailable`). When it cannot,
 * `unreadable` also carries COLOUR_EMOJI_NOT_CHECKED, so no walk reads as
 * clean on a host where the glyph pixels could not show a breach.
 */
type Walk = PageWalk & { colourEmoji: boolean };

/**
 * Runs in the page. Every visible element's painted colours — text, fill,
 * borders that have width, outlines, decorations, shadows, gradients, SVG
 * fill/stroke, ::before/::after — normalised through a 1×1 canvas so oklch,
 * color-mix and named colours all come back as sRGB bytes. Distinct colours
 * only, with the first elements that carry each.
 *
 * Colour-font glyphs (❌ 🧠 ⚡ …) take their colour from the font, not from
 * `color`, so computed style cannot see them: every visible grapheme matching
 * `pictographic` (admin-hue.js PICTOGRAPHIC_RE, passed in — one
 * definition) is drawn onto a canvas in its element's own font and colour,
 * and its pixels come back for the hue law to judge.
 *
 * `selector` is the set of elements walked: "body *" for a page, the probe
 * element alone for `colourEmojiAvailable` — the same painter either way.
 */
function walkColours({ pictographic, selector }: { pictographic: string; selector: string }): PageWalk {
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
  const PICTO = new RegExp(pictographic, "u");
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
  for (const el of document.querySelectorAll(selector)) {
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

const PROBE_ID = "gt-e2e-colour-emoji-probe";
/** U+274C: red in every colour emoji face — the reviewer's PlatformsTab glyph, and the control pair's first plant. */
const PROBE_GLYPH = "❌";
/** A browser either has a colour emoji face or it does not; measured once per browser process. */
const PROBE_RESULTS = new WeakMap<Browser, boolean>();

/**
 * Can this browser paint a colour emoji? The probe glyph is planted
 * offscreen in the page's own font stack, drawn by the walk's own glyph
 * painter (`walkColours` scoped to the probe element — one sampler, one
 * definition), and judged by the walk's own law: true when any solid pixel
 * is warm (`hue.breaksHueLaw`), false when every one is the element's ink.
 * A monochrome fallback paints in `color`, and the admin's ink never breaks
 * the law, so a warm pixel can only have come from the font — and a warm
 * pixel is exactly what the walk needs to be able to see. (Not "any
 * chroma": #111827 ink measures 0.086 of chroma at 221°, above MIN_CHROMA,
 * and read as colour in the first cut of this probe.)
 *
 * Why (nightly run 2, Gluecron runner, 2026-10-24): the runner image has no
 * colour emoji font, so ❌ 🧠 ⚠️ painted as monochrome fallback, the GLYPH
 * CONTROL PAIR failed its three `pixels warm` assertions, and — the part
 * that matters — the six walks were green over glyph checks that could not
 * have seen a real colour emoji either. Measured here with Chromium under a
 * fontconfig that rejects Noto Color Emoji: ❌ paints 571 solid pixels in
 * the ink, none warm; with the font, 1334 solid, 1334 warm.
 */
async function colourEmojiAvailable(page: Page): Promise<boolean> {
  const browser = page.context().browser();
  const known = browser ? PROBE_RESULTS.get(browser) : undefined;
  if (known !== undefined) return known;
  await page.evaluate(
    ({ id, glyph }) => {
      document.getElementById(id)?.remove();
      const span = document.createElement("span");
      span.id = id;
      span.textContent = glyph;
      span.style.cssText = "position:absolute;left:-9999px;top:0";
      document.body.appendChild(span);
    },
    { id: PROBE_ID, glyph: PROBE_GLYPH },
  );
  const walk = await page.evaluate(walkColours, { pictographic: hue.PICTOGRAPHIC_RE.source, selector: `#${PROBE_ID}` });
  await page.evaluate((id) => document.getElementById(id)?.remove(), PROBE_ID);
  const probe = walk.glyphs.find((gl) => gl.glyph === PROBE_GLYPH);
  // The probe's own control: a sampler that drew nothing is a broken probe, never "no font".
  expect(probe && probe.pixels.length > 0, `colour-emoji probe: the glyph painter drew no solid pixel for ${PROBE_GLYPH} — the probe is broken, which says nothing about the host`).toBe(true);
  const available = probe!.pixels.some(([r, g, b, a]) => hue.breaksHueLaw({ r: r / 255, g: g / 255, b: b / 255, a: a / 255 }) === true);
  if (browser) PROBE_RESULTS.set(browser, available);
  return available;
}

/** The page walk plus the colour-emoji probe; a blind host is recorded as unreadable, never silent. */
async function measure(page: Page): Promise<Walk> {
  const walk = await page.evaluate(walkColours, { pictographic: hue.PICTOGRAPHIC_RE.source, selector: "body *" });
  const colourEmoji = await colourEmojiAvailable(page);
  if (!colourEmoji) walk.unreadable.push(COLOUR_EMOJI_NOT_CHECKED);
  return { ...walk, colourEmoji };
}

/**
 * The one precise failure for a host without a colour emoji font, raised
 * before any generic mismatch can stand in for it: its first line is
 * COLOUR_EMOJI_NOT_CHECKED, which the nightly's summariser
 * (scripts/ops/e2e-summary.js) reports as NOT CHECKED rather than as a
 * failure of the code.
 */
const requireColourEmoji = (walk: Walk) => expect(walk.colourEmoji, COLOUR_EMOJI_NOT_CHECKED).toBe(true);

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
    requireColourEmoji(walk);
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

  /** The glyph control pair's body, shared with the no-font control below. `page` is signed in and on /admin/health. */
  async function glyphControlPair(page: Page) {
    // The page itself carries no glyph breach before planting — and this
    // host can see colour at all (else the pixel assertions below would be
    // a generic mismatch where the cause is the runner's fonts).
    const before = await measure(page);
    requireColourEmoji(before);
    expect(warmBreaches("/admin/health", before).filter((b) => b.includes(" glyph "))).toEqual([]);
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
  }

  test("GLYPH CONTROL PAIR: colour emoji in ink text are caught by their pixels; the design-law marks are not", async ({ page }) => {
    await signIn(page);
    await page.goto("/admin/health");
    await settle(page);
    await glyphControlPair(page);
  });

  // The runner gap itself, reproduced for real rather than stubbed: a second
  // Chromium (the project's own executable) launched under a fontconfig that
  // rejects every emoji face is the Gluecron runner's image. On it the probe
  // must answer false, `measure` must record the gap, and both the glyph
  // pair and a route walk must fail with COLOUR_EMOJI_NOT_CHECKED as their
  // first line — the line scripts/ops/e2e-summary.js turns into NOT CHECKED.
  // The first half runs on this worker's browser: a host that has no colour
  // emoji font fails right here with the same message, never past it.
  test("GLYPH PROBE CONTROL PAIR: this browser sees colour emoji; one whose fontconfig hides the emoji font fails every glyph check with the one NOT CHECKED line", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page);
    await page.goto("/admin/health");
    await settle(page);
    requireColourEmoji(await measure(page));
    expect(await colourEmojiAvailable(page)).toBe(true);

    const conf = test.info().outputPath("no-colour-emoji-fonts.conf");
    fs.writeFileSync(conf, [
      '<?xml version="1.0"?>',
      '<!DOCTYPE fontconfig SYSTEM "fonts.dtd">',
      "<fontconfig>",
      '  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>',
      "  <selectfont><rejectfont>",
      "    <glob>*[Ee]moji*</glob>",
      '    <pattern><patelt name="family"><string>Noto Color Emoji</string></patelt></pattern>',
      "  </rejectfont></selectfont>",
      "</fontconfig>",
      "",
    ].join("\n"));
    const use = test.info().project.use;
    const exe = use.launchOptions?.executablePath;
    const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === "string"));
    const blindBrowser = await chromium.launch({ headless: true, ...(exe ? { executablePath: exe } : {}), env: { ...env, FONTCONFIG_FILE: conf } });
    try {
      const blind = await (await blindBrowser.newContext({ baseURL: use.baseURL })).newPage();
      // The same stored theme the walk tests seed, so the walk's own
      // data-theme pin is met and the only thing it can fail on is the font.
      await blind.addInitScript((stored) => localStorage.setItem("gatetest-admin-theme", stored), THEMES[0].stored);
      await signIn(blind);
      await blind.goto("/admin/health");
      await settle(blind);
      expect(await colourEmojiAvailable(blind), "the no-emoji fontconfig did not take: the probe still sees colour in the second browser").toBe(false);
      const walk = await measure(blind);
      expect(walk.colourEmoji).toBe(false);
      expect(walk.unreadable, "measure() records the gap so no walk reads as clean").toContain(COLOUR_EMOJI_NOT_CHECKED);
      const firstLine = (run: Promise<unknown>) => run.then(() => "(did not fail)", (err: Error) => err.message.split("\n")[0]);
      expect(await firstLine(glyphControlPair(blind)), "the glyph pair names the cause, not a toMatch mismatch").toBe(COLOUR_EMOJI_NOT_CHECKED);
      expect(await firstLine(walkAdmin(blind, THEMES[0], 1440, "-no-emoji")), "a route walk names the cause before walking blind").toBe(COLOUR_EMOJI_NOT_CHECKED);
    } finally {
      await blindBrowser.close();
    }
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
