import { test, expect, chromium, type Browser, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import hue from "../app/lib/admin-hue.js";
import { CONTROL_SELECTOR, walkControlContrast, lowContrast, unmeasuredControls } from "./admin-contrast";
import { COLOUR_EMOJI_NOT_CHECKED } from "../../scripts/ops/e2e-not-checked.js";

// The admin's colour law, measured in a browser (DESIGN.md, accepted
// 2026-11-16; this replaced admin PR #1's White / Black "no warm hue" proof).
// The admin is dark only, so there is one theme and nothing to pair. On every
// /admin route, at 1440×900 and 390×844, computed style is read element by
// element, the way a reader's eye meets it, and two rules are enforced:
//   - amber (hue 0–65° or 330–360°, visible chroma) appears ONLY on an element
//     that carries a finding, a danger or a warning (admin-hue.js
//     FINDING_SELECTORS: .bad, .warn, [data-state="fail"|"warn"], the callout,
//     the danger / warning utilities, the legacy warm utilities);
//   - there is no green anywhere.
// Colour-font pictographs (emoji) are never allowed at all: their colour is
// the font's, not the token's. The source half of the proof is
// tests/admin-hue-ratchet.test.js; the definition of the bands and of "a
// finding" is the one module both import (website/app/lib/admin-hue.js), and
// the palette itself is DESIGN.md, parsed.
//
// Signed in with a LOCAL test admin password: start a server whose env has
// GATETEST_ADMIN_PASSWORD, export the same value to this process, and point
// BASE_URL at it. Never a real credential.
//
// NOT RUN when this file was last rewritten (2026-11-16, admin shell):
// it was type-checked, not executed, because the author had no local admin
// credential. Run it before relying on it.

const PASSWORD = process.env.GATETEST_ADMIN_PASSWORD;

// Every test in this file is a signed-in proof. Without a local test password
// it cannot run, and "cannot run" is cannot-tell: it FAILS here with the
// reason, rather than skipping into a summary that reads as green.
test.beforeEach(() => {
  expect(PASSWORD, "GATETEST_ADMIN_PASSWORD is not set — start a local server with a test admin password and export the same value (see above)").toBeTruthy();
});
const SCREENS = path.join(__dirname, "__screens__", "admin-tokens");

/** DESIGN.md's palette table (section 2): the one definition of the admin's palette. */
const DESIGN = hue.parseDesignTokens(fs.readFileSync(path.join(__dirname, "..", "..", "DESIGN.md"), "utf8"));
const designColour = (name: string) => hue.parseColor(DESIGN.dark[name])!;

/** The elements that may carry amber: one definition, admin-hue.js. */
const FINDING_SELECTOR = hue.FINDING_SELECTORS.join(",");

const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
] as const;

/**
 * Elements still allowed to render amber although they carry no finding, by
 * route and descriptor. ONLY EVER SHRINKS. Empty: tokens.css maps every
 * legacy warm utility to the finding family, no inline style carries a warm
 * literal, and no admin source carries a pictographic glyph
 * (tests/admin-hue-ratchet.test.js holds that at zero) — the walk below draws
 * every glyph it meets, so this claim is measured.
 */
const HUE_ALLOWLIST: ReadonlyArray<{ route: string; element: RegExp; why: string }> = [];

type RGBA = { r: number; g: number; b: number; a: number };
/** `finding`: the element, or an ancestor, matches admin-hue.js FINDING_SELECTORS. */
type Sample = { color: RGBA; prop: string; element: string; finding: boolean };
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
 * `findingSelector` (admin-hue.js FINDING_SELECTORS, joined) marks the
 * elements that carry a finding, a danger or a warning: each sample records
 * whether its element, or an ancestor, matches it, and distinct samples are
 * kept per finding flag so a plain element is never hidden behind a finding
 * one that happens to share its colour.
 */
function walkColours({ pictographic, selector, findingSelector }: { pictographic: string; selector: string; findingSelector: string }): PageWalk {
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

  let finding = false;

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
    const key = `${r},${g},${b},${a},${finding}`;
    if (!seen.has(key)) seen.set(key, { color: { r: r / 255, g: g / 255, b: b / 255, a: a / 255 }, prop, element, finding });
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
    finding = el.closest(findingSelector) !== null;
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
  const walk = await page.evaluate(walkColours, { pictographic: hue.PICTOGRAPHIC_RE.source, selector: `#${PROBE_ID}`, findingSelector: FINDING_SELECTOR });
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
  const walk = await page.evaluate(walkColours, { pictographic: hue.PICTOGRAPHIC_RE.source, selector: "body *", findingSelector: FINDING_SELECTOR });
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

/**
 * Every breach of the colour law in one walk: amber on an element that carries
 * no finding, danger or warning (`hue N°`), green anywhere (`green hue N°`),
 * and a colour-font glyph with warm pixels.
 */
function warmBreaches(route: string, walk: Walk) {
  const amber = walk.samples
    .filter((s) => hue.breaksHueLaw(s.color) === true && !s.finding)
    .filter((s) => !allowed(route, s.element))
    .map((s) => {
      const { hue: h } = hue.hueOf(s.color);
      return `${route} ${s.prop} hue ${h.toFixed(0)}° on ${s.element}`;
    });
  const green = walk.samples
    .filter((s) => hue.isGreen(s.color) === true)
    .map((s) => {
      const { hue: h } = hue.hueOf(s.color);
      return `${route} ${s.prop} green hue ${h.toFixed(0)}° on ${s.element}`;
    });
  const css = [...amber, ...green];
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
async function walkAdmin(page: Page, width: number, tag: string) {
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
    await expect(page.locator("html"), "the admin has no theme switch to stamp").not.toHaveAttribute("data-theme", /.*/);
    const walk = await measure(page);
    expect(walk.elements, `${route} rendered nothing to measure`).toBeGreaterThan(10);
    await take(route, walk);
    await page.screenshot({ path: path.join(SCREENS, `${slug(route)}-${width}${tag}.png`) });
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
    await page.screenshot({ path: path.join(SCREENS, `admin-tab-${slug(name)}-${width}${tag}.png`) });
  }
  expect(controls, "anti-vacuity: the contrast walk measured labelled controls").toBeGreaterThan(20);
  return { breaches, unreadable, faint };
}

test.describe("admin tokens: amber only on findings, no green, on any /admin route", () => {
  test.describe.configure({ mode: "serial" });

  for (const vp of VIEWPORTS) {
    test(`@ ${vp.width}x${vp.height}: every rail route and every in-page tab`, async ({ page }) => {
      test.setTimeout(240_000);
      await page.setViewportSize(vp);
      await signIn(page);
      const { breaches, unreadable, faint } = await walkAdmin(page, vp.width, "");
      expect(unreadable, "colours or glyphs the walk could not read (cannot tell is not a pass)").toEqual([]);
      expect(breaches, "amber outside a finding, or any green, rendered in the admin").toEqual([]);
      expect(faint, "control labels under WCAG AA (4.5:1, 3:1 large)").toEqual([]);
    });
  }

  // Failure states are where amber and emoji used to hide, and a no-DB run
  // never reaches most of them: every browser /api call answers 500.
  test("@ 1440x900 with every /api call failing: amber only on the findings the failure draws", async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize(VIEWPORTS[0]);
    await signIn(page);
    let failed = 0;
    await page.route("**/api/**", (route) => {
      failed++;
      return route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"forced by admin-tokens.spec"}' });
    });
    const { breaches, unreadable, faint } = await walkAdmin(page, 1440, "-api500");
    expect(failed, "anti-vacuity: the panels did call /api and got 500").toBeGreaterThan(0);
    expect(unreadable, "colours or glyphs the walk could not read (cannot tell is not a pass)").toEqual([]);
    expect(breaches, "amber outside a finding, or any green, in the admin's failure states").toEqual([]);
    expect(faint, "control labels under WCAG AA in the failure states").toEqual([]);
  });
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

  test("CONTROL PAIR: amber on a plain element is caught; the same amber on a finding is not; green is caught anywhere", async ({ page }) => {
    await signIn(page);
    await page.goto("/admin/health");
    await settle(page);
    const before = warmBreaches("/admin/health", await measure(page));
    expect(before, "the page is clean before planting").toEqual([]);
    await page.evaluate(() => {
      const host = document.querySelector(".gt-admin-page")!;
      const plant = (id: string, className: string, attr: string | null, style: string) => {
        const p = document.createElement("p");
        p.id = id;
        p.className = className;
        if (attr) p.setAttribute(attr, "");
        p.style.cssText = style;
        p.textContent = "planted";
        host.appendChild(p);
      };
      const amber = "color:#f08a3c";
      plant("plain-amber", "", null, amber); // an accent / hover / nav use: caught
      plant("badge-bad", "gt-admin-badge bad", null, amber); // a finding badge: allowed
      plant("flagged", "", "data-finding", amber); // an element marked as a finding: allowed
      // A different amber shade: the walk keeps one sample per distinct colour, so a repeat of plain-amber would be hidden behind it.
      plant("failed-tile", "", "data-state", "color:#f5a562"); // an empty data-state is not "fail": caught
      plant("green", "gt-admin-badge bad", null, "color:#059669"); // green is never allowed, even on a finding
    });
    const found = warmBreaches("/admin/health", await measure(page)).join("\n");
    expect(found).toMatch(/color hue \d+° on p#plain-amber/);
    expect(found).toMatch(/color hue \d+° on p#failed-tile/);
    expect(found).not.toMatch(/p#badge-bad/);
    expect(found).not.toMatch(/p#flagged/);
    expect(found).toMatch(/color green hue \d+° on p#green/);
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
      await signIn(blind);
      await blind.goto("/admin/health");
      await settle(blind);
      expect(await colourEmojiAvailable(blind), "the no-emoji fontconfig did not take: the probe still sees colour in the second browser").toBe(false);
      const walk = await measure(blind);
      expect(walk.colourEmoji).toBe(false);
      expect(walk.unreadable, "measure() records the gap so no walk reads as clean").toContain(COLOUR_EMOJI_NOT_CHECKED);
      const firstLine = (run: Promise<unknown>) => run.then(() => "(did not fail)", (err: Error) => err.message.split("\n")[0]);
      expect(await firstLine(glyphControlPair(blind)), "the glyph pair names the cause, not a toMatch mismatch").toBe(COLOUR_EMOJI_NOT_CHECKED);
      expect(await firstLine(walkAdmin(blind, 1440, "-no-emoji")), "a route walk names the cause before walking blind").toBe(COLOUR_EMOJI_NOT_CHECKED);
    } finally {
      await blindBrowser.close();
    }
  });

  test("NEGATIVE CONTROL: a legacy warm utility inside the admin renders as the finding amber (the mapping is load-bearing)", async ({ page }) => {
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
    expect(warmBreaches("/admin/health", await measure(page)), "a legacy red / amber utility is a finding, so its amber is allowed").toEqual([]);
    expect(hue.parseColor(planted.color), "red text maps to found-ink").toEqual(designColour("--found-ink"));
    expect(planted.weight, "danger keeps its emphasis as weight").toBe("600");
  });

  test("CONTRAST CONTROL PAIR: a primary button with its own inline background is caught at its exact ratio; the token one is not", async ({ page }) => {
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
      plant("token", "");
      plant("inline-e5e7eb", "background: #e5e7eb"); // a pale grey: the white lacquer label vanishes
      plant("inline-cbd5e1", "background: #cbd5e1"); // a pale slate
    });
    const found = lowContrast("/admin/health", await measureControls(page)).join("\n");
    expect(found).not.toMatch(/button#token/);
    // The label is white (the lacquered blue's text), so the ratio is white against the planted fill.
    // Old pin (matte, navy-2 label): /1\.1\d:1 .*button#inline-111827/ and /3\.8\d:1 .*button#inline-0f766e/.
    // Those two fills now give white 17.74 and 5.47 (both pass), so the control plants the two fills white cannot read on.
    const ratio = (fill: string) => hue.contrastRatio({ r: 1, g: 1, b: 1, a: 1 }, hue.parseColor(fill)!)!.toFixed(2);
    expect(ratio("#e5e7eb")).toBe("1.24");
    expect(ratio("#cbd5e1")).toBe("1.48");
    expect(found).toMatch(/ 1\.24:1 rgb\(255,255,255\) on rgb\(229,231,235\) — button#inline-e5e7eb/);
    expect(found).toMatch(/ 1\.48:1 rgb\(255,255,255\) on rgb\(203,213,225\) — button#inline-cbd5e1/);
  });

  test("CONTRAST CONTROL PAIR: the walk judges the stops under a label, not every stop (the lacquer's pale top is not under the text)", async ({ page }) => {
    await signIn(page);
    await page.goto("/admin/health");
    await settle(page);
    await page.evaluate(() => {
      const host = document.querySelector(".gt-admin-page")!;
      const b = document.createElement("button");
      b.id = "lacquer";
      b.className = "btn-primary px-6 py-3 text-sm";
      b.textContent = "planted";
      host.appendChild(b);
      // Same label, but a gradient whose band UNDER the text is pale: caught.
      const pale = document.createElement("button");
      pale.id = "pale-band";
      pale.className = "btn-primary px-6 py-3 text-sm";
      pale.style.background = "linear-gradient(180deg, #1b4fcf 0%, #e5e7eb 30%, #e5e7eb 70%, #1b4fcf 100%)";
      pale.textContent = "planted";
      host.appendChild(pale);
    });
    const found = lowContrast("/admin/health", await measureControls(page)).join("\n");
    expect(found, "white on the lacquer's palest stop #2360E4 is 5.43:1, which passes").not.toMatch(/button#lacquer/);
    expect(found, "a pale band under the label is caught").toMatch(/button#pale-band/);
  });

  test("CONTRAST CONTROL PAIR: a first stop written `0` or left implicit is placed at the top, so a genuinely pale fill is caught and a deep one is not", async ({ page }) => {
    await signIn(page);
    await page.goto("/admin/health");
    await settle(page);
    await page.evaluate(() => {
      const host = document.querySelector(".gt-admin-page")!;
      const plant = (id: string, background: string) => {
        const b = document.createElement("button");
        b.id = id;
        b.className = "btn-primary px-6 py-3 text-sm";
        b.style.background = background;
        b.textContent = "planted";
        host.appendChild(b);
      };
      // Chrome prints a first stop written `0` as `0px`; the walker once read that stop as black (21:1) and passed it.
      plant("pale-zero-px", "linear-gradient(180deg, #e5e7eb 0, #e5e7eb 100%)");
      plant("pale-implicit", "linear-gradient(#e5e7eb, #e5e7eb)");
      plant("pale-three-implicit", "linear-gradient(#e5e7eb, #cbd5e1, #e5e7eb)");
      plant("deep-zero-px", "linear-gradient(180deg, #1b4fcf 0, #1b4fcf 100%)");
      plant("deep-implicit", "linear-gradient(#2360e4, #1f58d8, #1b4fcf)");
    });
    const found = lowContrast("/admin/health", await measureControls(page)).join("\n");
    expect(found).toMatch(/button#pale-zero-px/);
    expect(found).toMatch(/button#pale-implicit/);
    expect(found).toMatch(/button#pale-three-implicit/);
    expect(found).not.toMatch(/button#deep-zero-px/);
    expect(found).not.toMatch(/button#deep-implicit/);
  });
});

const NAV_LABELS = ["Overview", "Health", "Triage", "Compliance", "Feedback", "Support", "Learning", "Pipeline trace", "Tallrig events", "Secrets", "Ops app", "HN launch"];
/** The one navy ground of DESIGN.md section 2 (--ground-admin #030818), as the browser prints it. */
const GROUND = "rgb(3, 8, 24)";

test.describe("admin tokens: no theme control, one dark ground (replaces the System / White / Black toggle test)", () => {
  // The retired toggle was proven by: the radiogroup "Theme" with radios
  // System / White / Black; aria-pressed absent; aria-checked on System under
  // a dark OS; no data-theme for System; --gt-admin-bg following the OS;
  // tabindex 0/-1 roving; ArrowRight selecting White (data-theme light) then
  // Black (dark) then wrapping to System (no attribute); End + reload keeping
  // data-theme dark. Each of those is now the opposite, asserted below: the
  // control does not exist, the keys do nothing, nothing is stamped, nothing
  // survives a reload, the ground is the one navy under every OS preference
  // and every stored value, and the keyboard order of the shell is unchanged.
  for (const os of ["light", "dark"] as const) {
    for (const stored of ["light", "dark", "system", "nonsense"]) {
      test(`OS prefers ${os}, retired admin key stored as "${stored}": no toggle, no data-theme, color-scheme dark, navy ground`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: os });
        // The retired key must be inert: a stale value in a returning visitor's browser changes nothing.
        await page.addInitScript((v) => localStorage.setItem("gatetest-admin-theme", v), stored);
        await signIn(page);
        await page.goto("/admin");
        await settle(page);

        await expect(page.locator("html"), "no theme attribute is ever stamped on an admin page").not.toHaveAttribute("data-theme", /.*/);
        await expect(page.getByRole("radiogroup"), "the System / White / Black radiogroup is retired (any name)").toHaveCount(0);
        await expect(page.getByRole("radiogroup", { name: "Theme" })).toHaveCount(0);
        await expect(page.getByRole("radio"), "System / White / Black radios are gone").toHaveCount(0);
        await expect(page.locator('.gt-admin-root [aria-checked], .gt-admin-root [aria-pressed], .gt-admin-root [aria-label*="theme" i]'), "no pressed, checked or theme-labelled control in the shell").toHaveCount(0);
        await expect(page.locator(".gt-admin-root").getByText(/^(System|White|Black)$/), "no System / White / Black label").toHaveCount(0);

        const painted = await page.evaluate(() => ({
          scope: getComputedStyle(document.querySelector(".gt-admin-root")!).colorScheme,
          body: getComputedStyle(document.body).backgroundColor,
          bgToken: getComputedStyle(document.documentElement).getPropertyValue("--gt-admin-bg").trim().toLowerCase(),
          dataTheme: document.documentElement.getAttribute("data-theme"),
        }));
        expect(painted.scope, "computed color-scheme of the shell").toBe("dark");
        expect(painted.body, "the body ground is the navy").toBe(GROUND);
        expect(hue.parseColor(painted.bgToken), `--gt-admin-bg = ${JSON.stringify(painted.bgToken)} is --ground-admin under every OS preference`).toEqual(designColour("--navy-0"));
        expect(painted.dataTheme, "html has no data-theme (the admin stamps none)").toBeNull();

        // The old keys do nothing: roving arrows and End change neither the attribute nor the ground, and a reload keeps it so.
        await page.locator('.gt-admin-nav-link[aria-current="page"]').focus();
        for (const key of ["ArrowRight", "ArrowRight", "ArrowRight", "End"]) await page.keyboard.press(key);
        await page.reload();
        await settle(page);
        await expect(page.locator("html"), "nothing survives a reload").not.toHaveAttribute("data-theme", /.*/);
        expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(GROUND);
      });
    }
  }

  test("the public site's own stored theme (gatetest-theme) cannot repaint the admin: the ground and color-scheme stay navy and dark", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await page.addInitScript(() => localStorage.setItem("gatetest-theme", "light"));
    await signIn(page);
    await page.goto("/admin");
    await settle(page);
    // The site is one dark theme: the stored key is still there, and nothing stamps it on <html> (app/layout.tsx).
    expect(await page.evaluate(() => [localStorage.getItem("gatetest-theme"), document.documentElement.getAttribute("data-theme")]), "stored, never stamped").toEqual(["light", null]);
    const painted = await page.evaluate(() => ({
      scope: getComputedStyle(document.querySelector(".gt-admin-root")!).colorScheme,
      body: getComputedStyle(document.body).backgroundColor,
      ink: getComputedStyle(document.querySelector(".gt-admin-root")!).color,
    }));
    expect(painted.scope).toBe("dark");
    expect(painted.body).toBe(GROUND);
    expect(hue.parseColor(painted.ink), "text stays --ink").toEqual(designColour("--ink"));
  });

  test("keyboard order of the shell: the twelve rail links in menu order, then Sign out, and nothing else (the toggle's stop is gone)", async ({ page }) => {
    await signIn(page);
    await page.goto("/admin");
    await settle(page);
    await expect(page.locator("aside[aria-label='Admin sections'] nav a"), "the menu is exactly the twelve real items").toHaveText(NAV_LABELS);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.locator("body").click({ position: { x: 1, y: 1 } });
    // Start from before the rail: the first Tab lands on the first menu item.
    await page.evaluate(() => {
      (document.querySelector("aside[aria-label='Admin sections']") as HTMLElement).setAttribute("tabindex", "-1");
      (document.querySelector("aside[aria-label='Admin sections']") as HTMLElement).focus();
      (document.querySelector("aside[aria-label='Admin sections']") as HTMLElement).removeAttribute("tabindex");
    });
    const seen: string[] = [];
    for (let i = 0; i < NAV_LABELS.length + 1; i++) {
      await page.keyboard.press("Tab");
      seen.push(await page.evaluate(() => (document.activeElement?.textContent || "").trim()));
    }
    expect(seen, "Tab visits each menu link in order, then Sign out").toEqual([...NAV_LABELS, "Sign out"]);
  });
});

test.describe("admin tokens: the glossy shell, Schibsted Grotesk", () => {
  test("computed tokens equal DESIGN.md's palette table; the shell is glass over a navy ground; type is Schibsted Grotesk", async ({ page }) => {
    await signIn(page);
    await page.goto("/admin/health");
    await settle(page);

    const names = Object.keys(DESIGN.dark).map((n) => hue.adminTokenName(n));
    const computed = await page.evaluate((list) => {
      const cs = getComputedStyle(document.documentElement);
      return Object.fromEntries(list.map((n) => [n, cs.getPropertyValue(n).trim().toLowerCase()]));
    }, names);
    // Compared as colours, not strings: a production build's minified CSS
    // writes `#fff` for `#ffffff` (3 failures under `next start`, 2026-10-24).
    for (const [designName, value] of Object.entries(DESIGN.dark)) {
      const name = hue.adminTokenName(designName);
      const bytes = (c: ReturnType<typeof hue.parseColor>) => (c ? [c.r, c.g, c.b].map((v) => Math.round(v * 255)).concat(Math.round(c.a * 100)) : null);
      expect(bytes(hue.parseColor(computed[name])), `${name} = ${JSON.stringify(computed[name])}`).toEqual(bytes(hue.parseColor(value)));
    }

    const style = (selector: string, prop: string, pseudo = "") =>
      page.evaluate(([sel, name, ps]) => getComputedStyle(document.querySelector(sel)!, ps || null).getPropertyValue(name), [selector, prop, pseudo] as const);
    expect(await style(".gt-admin-root", "background-color"), "the canvas is the admin ground").toBe(GROUND);
    expect(await style(".gt-admin-root", "background-image"), "under two blue glows").toMatch(/radial-gradient\(.*rgba\(61, 116, 245, 0\.34\).*radial-gradient\(.*rgba\(36, 99, 235, 0\.2\)/);
    expect(await style(".gt-admin-root", "background-attachment"), "the ground scrolls with the page: no seam below one viewport").toBe("scroll, scroll, scroll");
    const rail = await page.evaluate(() => ({ rail: document.querySelector(".gt-admin-sidebar")!.getBoundingClientRect().height, root: document.querySelector(".gt-admin-root")!.getBoundingClientRect().height }));
    expect(Math.round(rail.rail), "the rail is as tall as the page").toBeGreaterThanOrEqual(Math.round(rail.root));
    expect(await style(".gt-admin-sidebar", "background-image"), "the rail is a glass gradient, not a flat sidebar").toMatch(/linear-gradient\(.*rgba\(255, 255, 255, 0\.08\d*\).*rgba\(255, 255, 255, 0\.02\)/);
    expect(await style(".gt-admin-sidebar", "backdrop-filter"), "the rail blurs what is behind it").toMatch(/blur\(24px\)/);
    expect(await style(".gt-admin-sidebar", "border-right-color")).toBe("rgba(255, 255, 255, 0.16)");
    expect(await style(".gt-admin-topbar", "background-image"), "the top bar is glass").toMatch(/linear-gradient\(.*rgba\(10, 22, 58, 0\.78\).*rgba\(3, 8, 26, 0\.6\)/);
    expect(await style(".gt-admin-topbar", "backdrop-filter")).toMatch(/blur\(22px\)/);
    const current = '.gt-admin-nav-link[aria-current="page"]';
    expect(await style(current, "background-image"), "the current item is the lit pill").toMatch(/linear-gradient\(.*rgba\(125, 166, 255, 0\.5\).*rgba\(36, 99, 235, 0\.34\)/);
    expect(await style(current, "border-top-color")).toBe("rgba(157, 187, 255, 0.5)");
    expect(await style(current, "box-shadow")).toMatch(/rgba\(61, 116, 245, 0\.95\)/);
    expect(await style(current, "border-top-left-radius"), "a pill").toBe("999px");
    expect(await style(current, "color"), "with white text").toBe("rgb(255, 255, 255)");
    expect(await style(".gt-admin-root", "color-scheme")).toBe("dark");
    expect((await style(".gt-admin-root", "font-family")).toLowerCase(), "the admin text is Schibsted Grotesk, never Geist").toMatch(/^schibsted(?!.*geist)/);
    const loaded = await page.evaluate(() => [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.toLowerCase()));
    expect(loaded.some((f) => f.includes("schibsted")), `a Schibsted Grotesk face actually loaded (${loaded.join(", ")})`).toBe(true);
    expect(await page.evaluate(() => [...document.fonts].some((f) => /geist[ _]?mono/i.test(f.family))), "Geist Mono is declared for data").toBe(true);
    const panels = page.locator(".gt-admin-card, .gt-admin-liveops, .gt-panel");
    if ((await panels.count()) > 0) {
      expect(await panels.first().evaluate((el) => getComputedStyle(el).borderTopLeftRadius), "panels are 22px").toBe("22px");
      expect(await panels.first().evaluate((el) => getComputedStyle(el).backdropFilter), "and frosted").toMatch(/blur\(26px\)/);
      expect(await panels.first().evaluate((el) => getComputedStyle(el).backgroundImage), "with the corner sheen above the fill").toMatch(/linear-gradient\(118deg.*linear-gradient\(160deg/);
    }
  });

  test("public Tailwind tokens re-map inside the admin: text-accent is sky, text-muted is ink-2, each at least 4.5:1 on its panel", async ({ page }) => {
    await signIn(page);
    await page.goto("/admin/health");
    await settle(page);
    const got = await page.evaluate(() => {
      const panel = document.querySelector(".gt-panel, .gt-admin-card")!;
      const plant = (cls: string) => {
        const p = document.createElement("p");
        p.className = cls;
        p.textContent = "planted";
        panel.appendChild(p);
        return getComputedStyle(p).color;
      };
      return { accent: plant("text-accent"), muted: plant("text-muted"), fg: plant("text-foreground"), panelMuted: plant("text-panel-muted") };
    });
    expect(hue.parseColor(got.accent), "text-accent").toEqual(designColour("--sky"));
    expect(hue.parseColor(got.muted), "text-muted is ink-2, never ink-3").toEqual(designColour("--ink-2"));
    expect(hue.parseColor(got.panelMuted), "text-panel-muted").toEqual(designColour("--ink-2"));
    expect(hue.parseColor(got.fg), "text-foreground").toEqual(designColour("--ink"));
    // Against the lightest plain glass (the fill's top stop over the ground): DESIGN.md section 7.
    const glass = hue.compositeOver({ r: 1, g: 1, b: 1, a: 0.15 }, designColour("--navy-0"))!;
    for (const [name, c] of Object.entries({ accent: got.accent, muted: got.muted })) {
      expect(hue.contrastRatio(hue.parseColor(c)!, glass)!, `${name} on its panel`).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("the page title, and only the page title, carries the headline gradient", async ({ page }) => {
    await signIn(page);
    await page.goto("/admin/health");
    await settle(page);
    const title = await page.locator(".gt-admin-page h1").first().evaluate((el) => {
      const cs = getComputedStyle(el);
      return { clip: cs.backgroundClip, fill: cs.getPropertyValue("-webkit-text-fill-color"), image: cs.backgroundImage, color: cs.color, size: parseFloat(cs.fontSize) };
    });
    expect(title.clip).toBe("text");
    expect(title.fill, "transparent text fill, so the gradient shows").toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
    expect(title.image).toMatch(/linear-gradient\(.*rgb\(255, 255, 255\) 28%.*rgb\(169, 196, 255\) 100%/);
    expect(hue.parseColor(title.color), "the colour stays ink for a browser without background-clip").toEqual(designColour("--ink"));
    expect(title.size, "page title clamp(34px, 4vw, 52px)").toBeGreaterThanOrEqual(34);
    expect(title.size).toBeLessThanOrEqual(52);
    const others = await page.evaluate(() =>
      [...document.querySelectorAll(".gt-admin-root *")]
        .filter((el) => !el.matches(".gt-admin-page h1") && getComputedStyle(el).backgroundClip === "text")
        .map((el) => el.tagName + "." + (el as HTMLElement).className),
    );
    expect(others, "no other element takes the gradient").toEqual([]);
  });

  test("a lacquered primary: blue gradient, white label, pill, lit edge; the sheen sweeps on hover and is removed under reduced motion", async ({ page }) => {
    await signIn(page);
    await page.goto("/admin/health");
    await settle(page);
    await page.evaluate(() => {
      const b = document.createElement("button");
      b.id = "lacquer";
      b.className = "btn-primary px-6 py-3 text-sm";
      b.textContent = "Lacquer";
      document.querySelector(".gt-admin-page")!.appendChild(b);
    });
    const btn = page.locator("#lacquer");
    const read = () =>
      btn.evaluate((el) => {
        const cs = getComputedStyle(el);
        const af = getComputedStyle(el, "::after");
        return { image: cs.backgroundImage, color: cs.color, radius: cs.borderTopLeftRadius, shadow: cs.boxShadow, overflow: cs.overflow, left: af.left, display: af.display, weight: cs.fontWeight, h: el.getBoundingClientRect().height };
      });
    const rest = await read();
    expect(rest.image).toMatch(/linear-gradient\(.*rgb\(35, 96, 228\)(?: 0(?:px|%))?, rgb\(31, 88, 216\) 48%.*rgb\(27, 79, 207\) 100%/);
    expect(rest.color).toBe("rgb(255, 255, 255)");
    expect(rest.radius).toBe("999px");
    expect(rest.overflow).toBe("hidden");
    expect(rest.weight).toBe("600");
    expect(rest.h).toBeGreaterThanOrEqual(38);
    expect(rest.shadow).toMatch(/rgba\(61, 116, 245, 0\.95\)/);
    const resting = parseFloat(rest.left);
    await btn.hover();
    await expect.poll(async () => parseFloat((await read()).left), { timeout: 3000, message: "the sheen moves right on hover" }).toBeGreaterThan(resting + 50);
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect((await read()).display, "reduced motion removes the sweep").toBe("none");
  });
});
