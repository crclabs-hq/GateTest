/**
 * The design-law assertions every onboarding journey shares
 * (docs/onboarding-audit/05-synthesis.md §7), measured on COMPUTED styles,
 * so a token, a Tailwind utility and an inline style are all judged the
 * same way:
 *
 *   - no green colour anywhere, and no warm (red, orange, amber, yellow)
 *     colour except on a FINDING: DESIGN.md (the glossy finish) makes amber
 *     mean a finding and nothing else, so a warm colour is allowed only on an
 *     element that is, or sits inside, a finding mark (FOUND_OK below). Blue
 *     is the passed colour; the shape and the word still carry the meaning;
 *   - a word beside every status glyph;
 *   - in black, no surface lighter than the darkest raised surface
 *     (`--surface-solid`) outside the ink primary button: this is what
 *     catches a hard-coded `bg-white`, which a hue check cannot see;
 *   - every href in the page body resolves: internal routes answer the local
 *     server below 400, external ones are on a reviewed fixture list.
 *
 * Each check returns its offenders as strings, so a failure names the
 * element instead of saying "false".
 */
import { expect, type Locator, type Page } from "@playwright/test";
import { bannedHue } from "../../../tests/helpers/public-hue";

/** Where a page's own content lives; shared chrome (header, footer) belongs to other PRs. */
export const CONTENT = "main";

/**
 * Where amber may appear (DESIGN.md section 2: "Amber means a finding and
 * nothing else"): a finding's state mark (a blocking square, a held diamond, a
 * warning), or any element a page marks `data-found` because it IS a finding
 * (a found figure, a found chip, a fix strip). `data-finding` marks a report
 * line or a whole card: a marked line of text is exempt, but a marked block or
 * card only in its state mark, its figure and its heading. Warm colour anywhere
 * else is still an offender; green is an offender everywhere.
 */
export const FOUND_OK = '[data-found], [data-finding]:is(p, span, code), [data-finding] :is(.hm-found-mark, .hm-hot, .hm-h3-found, .hm-find > b), [data-glyph="blocking"], [data-glyph="high"], [data-glyph="medium"]';

/**
 * Elements whose computed colours are warm or green. Colours are normalised
 * through a canvas, so `oklch()`, `color(srgb …)` and `rgb()` all compare.
 * Near-black, near-white and greyish colours carry no hue and are ignored.
 */
export async function warmOrGreenColours(page: Page, scope = CONTENT): Promise<string[]> {
  const colours = await page.evaluate(([sel, foundOk]) => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const rgba = (css: string) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = Array.from(ctx.getImageData(0, 0, 1, 1).data, (v) => v / 255);
      return { r, g, b, a };
    };
    const out: { where: string; c: { r: number; g: number; b: number; a: number }; found: boolean }[] = [];
    for (const root of Array.from(document.querySelectorAll(sel))) {
      for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
        if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
        const cs = getComputedStyle(el);
        const props: [string, string][] = [["color", cs.color], ["background-color", cs.backgroundColor]];
        for (const side of ["Top", "Right", "Bottom", "Left"] as const) {
          if (parseFloat(cs[`border${side}Width`]) > 0 && cs[`border${side}Style`] !== "none") {
            props.push([`border-${side.toLowerCase()}-color`, cs[`border${side}Color`]]);
          }
        }
        if (el instanceof SVGElement) props.push(["fill", cs.fill], ["stroke", cs.stroke]);
        for (const [prop, value] of props) {
          if (!value || value === "none") continue;
          const text = (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 30);
          out.push({ where: `${el.tagName.toLowerCase()} "${text}" ${prop} ${value}`, c: rgba(value), found: el.closest(foundOk) !== null });
        }
      }
    }
    return out;
  }, [scope, FOUND_OK] as const);
  return colours.map((o) => ({ ...o, why: bannedHue(o.c) }))
    .filter((o) => o.why && !(o.found && o.why.startsWith("warm"))).map((o) => `${o.where} (${o.why})`);
}

/** Status glyphs that must never stand alone (the legend in §3, plus the old warning sign). */
const GLYPHS = "✓✔✗✘■□▲△◆◇◐○●◌⊠⚠";

/** Text nodes holding a status glyph with no word beside it in the same element. */
export async function glyphsWithoutWords(page: Page, scope = CONTENT): Promise<string[]> {
  return page.evaluate(([sel, glyphs]) => {
    const glyph = new RegExp(`[${glyphs}]`, "u");
    const out: string[] = [];
    for (const root of Array.from(document.querySelectorAll(sel))) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!glyph.test(n.textContent || "")) continue;
        const host = n.parentElement;
        const words = (host?.textContent || "").replace(new RegExp(`[${glyphs}]`, "gu"), "");
        if (!/\p{L}{2,}/u.test(words)) out.push(`"${(host?.textContent || "").trim().slice(0, 30)}" in <${host?.tagName.toLowerCase()}>`);
      }
    }
    return out;
  }, [scope, GLYPHS] as const);
}

/**
 * In the black theme: opaque surfaces lighter than `--surface-solid`, the
 * lightest raised surface the black palette defines. The ink primary
 * button is the one light fill the law allows.
 */
export async function lightSurfacesInBlack(page: Page, scope = CONTENT): Promise<string[]> {
  return page.evaluate((sel) => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const lum = (css: string) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = Array.from(ctx.getImageData(0, 0, 1, 1).data);
      const lin = (v: number) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
      return { y: 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b), a: a / 255 };
    };
    const token = getComputedStyle(document.documentElement).getPropertyValue("--surface-solid").trim();
    if (!token) return ["--surface-solid is not defined: the black-surface check has no reference"];
    const limit = lum(token).y + 0.002;
    const allowed = ".btn-cta, .v2-btn-primary, .btn.primary";
    const out: string[] = [];
    for (const root of Array.from(document.querySelectorAll(sel))) {
      for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
        if (el.closest(allowed)) continue;
        if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
        const bg = getComputedStyle(el).backgroundColor;
        const { y, a } = lum(bg);
        if (a >= 0.5 && y > limit) {
          const text = (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 30);
          out.push(`${el.tagName.toLowerCase()}.${String(el.className).split(/\s+/).slice(0, 3).join(".")} "${text}" background ${bg}`);
        }
      }
    }
    return out;
  }, scope);
}

/** Every href inside `scope`, resolved against the page, hash dropped, deduplicated. */
export async function hrefsIn(page: Page, scope = CONTENT): Promise<string[]> {
  const hrefs = await page.locator(`${scope} a[href]`).evaluateAll((as) =>
    as.map((a) => { const u = new URL((a as HTMLAnchorElement).href); u.hash = ""; return u.toString(); }));
  return [...new Set(hrefs)].sort();
}

/**
 * Hrefs that are dead or unknown. Same-origin routes are requested from the
 * local server (no live host is touched); `mailto:` passes; any other
 * external URL must be on `knownExternal`, a fixture someone checked by
 * hand, and must not be on `knownDead`.
 */
export async function deadHrefs(
  page: Page,
  hrefs: string[],
  { knownExternal, knownDead }: { knownExternal: string[]; knownDead: RegExp[] },
): Promise<string[]> {
  const origin = new URL(page.url()).origin;
  const out: string[] = [];
  for (const href of hrefs) {
    if (href.startsWith("mailto:")) continue;
    if (knownDead.some((re) => re.test(href))) { out.push(`${href} (known dead)`); continue; }
    if (new URL(href).origin !== origin) {
      if (!knownExternal.includes(href)) out.push(`${href} (external, not on the reviewed fixture list)`);
      continue;
    }
    const res = await page.request.get(href, { maxRedirects: 5, timeout: 90_000 });
    if (res.status() >= 400) out.push(`${href} (HTTP ${res.status()})`);
  }
  return out;
}

/** Fail with the offenders listed, one per line. */
export function expectNone(offenders: string[], what: string): void {
  expect(offenders, `${what}:\n${offenders.join("\n")}`).toEqual([]);
}

/* ------------------------------------------------------------------------- *
 * Locator-scoped wrappers (sign-in journey, PR #999): a journey asserts the
 * region it owns. Each wrapper tags the locator's element with a temporary
 * attribute and runs the ONE page-scope measurement above against it, so the
 * computed-style logic stays defined once (Doctrine #4) — these add no second
 * judgment of what a banned hue or a light surface is.
 * ------------------------------------------------------------------------- */

async function withRootScope<T>(root: Locator, fn: (page: Page, scope: string) => Promise<T>): Promise<T> {
  const page = root.page();
  await root.evaluate((el) => el.setAttribute("data-design-law-root", "1"));
  try {
    return await fn(page, '[data-design-law-root="1"]');
  } finally {
    await root.evaluate((el) => el.removeAttribute("data-design-law-root"));
  }
}

/** No warm or green colour inside `root`; fails naming the elements. */
export async function expectNoBannedHues(root: Locator, where: string): Promise<void> {
  expectNone(await withRootScope(root, warmOrGreenColours), `${where}: warm/green colours`);
}

/** In black: nothing inside `root` lighter than the darkest raised surface. */
export async function expectNoLightSurfacesInBlack(root: Locator, where: string): Promise<void> {
  expectNone(await withRootScope(root, lightSurfacesInBlack), `${where}: light surfaces in the black theme`);
}

/** Every status glyph inside `root` has a word beside it. */
export async function expectWordBesideEveryGlyph(root: Locator, where: string): Promise<void> {
  expectNone(await withRootScope(root, glyphsWithoutWords), `${where}: glyphs with no word beside them`);
}
