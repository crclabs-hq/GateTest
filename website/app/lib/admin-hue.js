'use strict';

/**
 * The admin colour law — one definition (Doctrine #4).
 *
 * DESIGN.md (accepted 2026-11-16) makes the admin dark only and gives amber
 * one job: amber means a finding and nothing else. It is never an accent, a
 * hover, a nav state, a focus ring or a primary button, and there is no green
 * (passed is blue). "Amber" is measured, not named: a colour is in the amber
 * band when it has visible chroma AND its hue sits in 0–65° (red → yellow)
 * or 330–360° (pink → red); it is green (including teal) when its hue sits in 75–190°. Greys
 * have no hue and never break either rule; the blues (hue about 220°) never
 * break either. The tokens that may carry the amber band are AMBER_TOKENS;
 * every other colour in the admin is outside both bands.
 *
 * The palette's own values are NOT kept here: they live in DESIGN.md section
 * 2, and `parseDesignTokens` reads them from that file's text, so there is
 * one definition and no copy to drift. (`breaksHueLaw`, `isBannedHue` and
 * `BANNED_HUE_RANGES` keep their names for the consumers that already import
 * them; they now name the amber band.)
 *
 * Consumers (all import this file — none keeps its own copy):
 *   - tests/admin-hue-ratchet.test.js   — source ratchet over website/app/admin
 *   - website/e2e/admin-tokens.spec.ts  — computed-colour walk in a browser
 *   - tests/pr-comment.test.js, tests/console-ui-tokens.test.js
 *
 * Pure: no DOM, no fs. CommonJS so the root node:test suite can require it.
 */

/** Hue bands, in degrees, that the admin may never render. Inclusive. */
const BANNED_HUE_RANGES = Object.freeze([
  Object.freeze([0, 65]),
  Object.freeze([330, 360]),
]);

/**
 * Below this chroma (max − min channel, 0..1) a colour reads as grey and its
 * hue is noise — #687280 (ink-3) measures 0.094 at hue 214°, so the floor
 * sits under every token we ship while still catching a 10%-alpha amber wash
 * (amber-500 at full chroma is 0.96).
 */
const MIN_CHROMA = 0.06;

/** Fully transparent colours are invisible and never break the law. */
const MIN_ALPHA = 0.01;

/**
 * Tailwind colour families whose palette lands in a banned band. pink is
 * here because pink-800 measures 336° — named families are a source-level
 * shorthand; the browser walk measures hue directly and needs no list.
 */
const BANNED_FAMILIES = Object.freeze(['red', 'orange', 'amber', 'yellow', 'rose', 'pink']);

/**
 * A Tailwind colour utility from a banned family, with any variant prefix
 * (`hover:`, `focus:`, `md:`) and opacity suffix (`/30`). Token-bounded on
 * both sides so `bored-500` or `text-red-500x` never match (Doctrine #5).
 */
const BANNED_UTILITY_RE = new RegExp(
  String.raw`(?<![\w-])(?:[a-z0-9-]+:)*` +
    String.raw`(?:bg|text|border(?:-[trblxyse])?|ring(?:-offset)?|from|via|to|fill|stroke|outline|divide|accent|decoration|shadow|placeholder|caret)-` +
    `(?:${BANNED_FAMILIES.join('|')})` +
    String.raw`-\d{2,3}(?:\/\d{1,3})?(?![\w-])`,
  'g',
);

/** Colour literals a source file can carry: #rgb, #rgba, #rrggbb, #rrggbbaa, rgb()/rgba(). */
const COLOR_LITERAL_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9a-zA-Z_-])|rgba?\([^)]*\)/g;

function clamp01(n) {
  return Math.min(1, Math.max(0, n));
}

function parseChannel(token, scale) {
  const t = token.trim();
  if (t.endsWith('%')) return clamp01(parseFloat(t) / 100);
  const n = parseFloat(t);
  return Number.isFinite(n) ? clamp01(n / scale) : NaN;
}

/**
 * Parse a CSS sRGB colour into channels in 0..1. Returns null for anything
 * that is not a hex or rgb()/rgba() literal (named colours, var(), oklch —
 * the browser walk normalises those to rgba first).
 * @param {string} input
 * @returns {{r:number,g:number,b:number,a:number}|null}
 */
function parseColor(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3,8})$/.exec(s);
  if (hex) {
    let h = hex[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
    if (h.length !== 6 && h.length !== 8) return null;
    const n = (i) => parseInt(h.slice(i, i + 2), 16) / 255;
    return { r: n(0), g: n(2), b: n(4), a: h.length === 8 ? n(6) : 1 };
  }
  const fn = /^rgba?\(([^)]*)\)$/.exec(s);
  if (!fn) return null;
  // Comma, space and slash separators all reduce to whitespace:
  // rgb(1, 2, 3) · rgba(1,2,3,.5) · rgb(1 2 3 / 50%).
  const parts = fn[1].replace(/[,/]/g, ' ').trim().split(/\s+/);
  if (parts.length < 3 || parts.length > 4) return null;
  const [r, g, b] = parts.slice(0, 3).map((p) => parseChannel(p, 255));
  const a = parts.length === 4 ? parseChannel(parts[3], 1) : 1;
  if ([r, g, b, a].some((v) => Number.isNaN(v))) return null;
  return { r, g, b, a };
}

/**
 * HSL hue (degrees, [0, 360)) and chroma (max − min, 0..1) of a colour.
 * @param {{r:number,g:number,b:number}} c
 */
function hueOf(c) {
  const max = Math.max(c.r, c.g, c.b);
  const min = Math.min(c.r, c.g, c.b);
  const chroma = max - min;
  if (chroma === 0) return { hue: 0, chroma: 0 };
  let h;
  if (max === c.r) h = ((c.g - c.b) / chroma) % 6;
  else if (max === c.g) h = (c.b - c.r) / chroma + 2;
  else h = (c.r - c.g) / chroma + 4;
  const hue = (h * 60 + 360) % 360;
  return { hue, chroma };
}

/** True when a hue in degrees falls in a banned band. */
function isBannedHue(hue) {
  return BANNED_HUE_RANGES.some(([lo, hi]) => hue >= lo && hue <= hi);
}

/**
 * Does this colour break the admin hue law? Accepts a CSS string or parsed
 * channels. Unparseable input is NOT a pass by silence — it returns null so
 * the caller has to decide (the browser walk counts it as "cannot tell").
 * @param {string|{r:number,g:number,b:number,a:number}} color
 * @returns {boolean|null}
 */
function breaksHueLaw(color) {
  const c = typeof color === 'string' ? parseColor(color) : color;
  if (!c) return null;
  if (c.a < MIN_ALPHA) return false;
  const { hue, chroma } = hueOf(c);
  return chroma >= MIN_CHROMA && isBannedHue(hue);
}

/**
 * Pictographic glyphs (Unicode Extended_Pictographic, with any variation
 * selector). Their colour comes from the FONT, not from CSS: ❌ and 🧠 paint
 * red and pink in both themes whatever `color` says, and a ⚠ or ☢ with no
 * VS16 still falls back to a colour-emoji face wherever the text font lacks
 * it. So the source ratchet counts every one, and the browser walk draws each
 * one and measures its pixels. The admin's severity marks — ■ ◆ ◐ ○ ● ◌ ✓ ✗ —
 * are geometric shapes outside this class and paint in the text colour.
 */
const PICTOGRAPHIC_RE = /\p{Extended_Pictographic}[︎️]?/gu;

/**
 * Every hue-law breach a source file carries: banned-family utility classes,
 * warm colour literals, and pictographic (colour-font) glyphs.
 * @param {string} source
 * @returns {{utilities:string[], literals:string[], glyphs:string[]}}
 */
function findHueBreaches(source) {
  const utilities = source.match(BANNED_UTILITY_RE) || [];
  const literals = (source.match(COLOR_LITERAL_RE) || []).filter((lit) => breaksHueLaw(lit) === true);
  const glyphs = source.match(PICTOGRAPHIC_RE) || [];
  return { utilities, literals, glyphs };
}

/**
 * The admin tokens that may carry an amber-band colour (the names in
 * website/app/admin/tokens.css, without the `--gt-admin-` prefix). Every
 * other admin token is outside the amber band.
 */
const AMBER_TOKENS = Object.freeze(['found', 'found-ink', 'found-fill', 'found-line', 'warn']);

/** Green is a hue band too: the system has no green, "passed" is blue. */
const GREEN_HUE_RANGE = Object.freeze([75, 190]);

/** True when a hue in degrees falls in the green band. */
function isGreenHue(hue) {
  return hue >= GREEN_HUE_RANGE[0] && hue <= GREEN_HUE_RANGE[1];
}

/** Does this colour sit in the green band (with visible chroma)? null when unreadable. */
function isGreen(color) {
  const c = typeof color === 'string' ? parseColor(color) : color;
  if (!c) return null;
  if (c.a < MIN_ALPHA) return false;
  const { hue, chroma } = hueOf(c);
  return chroma >= MIN_CHROMA && isGreenHue(hue);
}

/**
 * A selector that says "this element carries a finding, a danger or a
 * warning": the state classes, the state attributes, the callout, the site's
 * danger / warning utilities, or a legacy red/orange/amber/yellow/rose/pink utility (the older tabs' way of
 * saying the same). Amber tokens may be used only under one of these. The
 * browser walk asks the element the same question with FINDING_SELECTORS.
 */
const FINDING_SELECTOR_RE = new RegExp(
  String.raw`\.(?:bad|warn|found)(?![\w-])|\[data-state="(?:fail|failed|warn)"\]|\[data-mark="(?:blocker|high|medium|failed)"\]|\[data-verdict="(?:read-failed|not-running)"\]|\.(?:gt-fail|gs-error)(?![\w-])|\[data-finding\]|\.gt-admin-callout(?![\w-])|(?:bg|text|border(?:-l)?|ring)-(?:${BANNED_FAMILIES.join('|')})-\d|(?:bg|text|border|ring)-(?:danger|warning)(?![\w-])`,
);

/** The same set as CSS selectors, for `element.closest(...)` in the browser walk. */
const FINDING_SELECTORS = Object.freeze([
  '.bad',
  '.warn',
  '.found',
  '[data-state="fail"]',
  '[data-state="warn"]',
  '[data-state="failed"]',
  '[data-mark="blocker"]',
  '[data-mark="high"]',
  '[data-mark="medium"]',
  '[data-mark="failed"]',
  '[data-verdict="read-failed"]',
  '[data-verdict="not-running"]',
  '.gt-fail',
  '.gs-error',
  '[data-finding]',
  '.gt-admin-callout',
  '[class*="text-danger"]',
  '[class*="bg-danger"]',
  '[class*="border-danger"]',
  '[class*="text-warning"]',
  '[class*="bg-warning"]',
  '[class*="border-warning"]',
  ...BANNED_FAMILIES.map((family) => `[class*="-${family}-"]`),
]);

/**
 * DESIGN.md section 2 names two grounds differently from the admin tokens:
 * `--ground-admin` is the admin canvas (`--gt-admin-navy-0`) and `--ground`
 * the public ground the admin keeps as `--gt-admin-navy-1`; `--rule` is the
 * hairline (`--gt-admin-line`). Every other row keeps its name.
 */
const ADMIN_NAME_FOR_DESIGN = Object.freeze({ '--ground-admin': '--navy-0', '--ground': '--navy-1', '--rule': '--line' });

/**
 * Rows of the table the admin deliberately has no token for (public image
 * bands, and the found tally figure the admin does not draw). A row that is
 * neither mapped nor listed here is required of tokens.css under its own
 * name, so a new DESIGN.md token cannot be silently ignored by the admin.
 */
const NOT_IN_ADMIN = Object.freeze(['--ground-deep', '--mist', '--found-hot']);

/**
 * Read DESIGN.md's palette table, "### Grounds and text (every page)" of
 * section 2. Returns {dark, unused}: `dark` maps each admin token's table name
 * (`--navy-0`, via ADMIN_NAME_FOR_DESIGN) to its value string (`#030818`);
 * `unused` holds the rows in NOT_IN_ADMIN. A row that names two tokens
 * (`--a` / `--b`) carries two values in the same order. Throws when the table
 * is missing, empty or ragged: a parser that read nothing must not look like
 * a palette that matches.
 * @param {string} markdown
 * @returns {{dark: Record<string,string>, unused: Record<string,string>}}
 */
function parseDesignTokens(markdown) {
  const heading = '### Grounds and text (every page)';
  const start = markdown.indexOf(heading);
  if (start === -1) throw new Error(`DESIGN.md has no "${heading}" table`);
  const rest = markdown.slice(start + heading.length);
  const end = rest.search(/^#{2,3} /m);
  const body = end === -1 ? rest : rest.slice(0, end);
  const dark = {};
  const unused = {};
  for (const line of body.split('\n')) {
    const cells = line.split('|').map((c) => c.trim());
    if (cells.length < 4 || !cells[1].startsWith('`--')) continue;
    const names = cells[1].split(' / ').map((n) => n.replace(/`/g, '').trim());
    const values = cells[2].split(' / ').map((v) => v.replace(/`/g, '').trim());
    if (names.length !== values.length) throw new Error(`DESIGN.md row "${cells[1]}" has ${names.length} names and ${values.length} values`);
    names.forEach((n, i) => {
      if (NOT_IN_ADMIN.includes(n)) unused[n] = values[i];
      else if (ADMIN_NAME_FOR_DESIGN[n]) dark[ADMIN_NAME_FOR_DESIGN[n]] = values[i];
      else dark[n] = values[i];
    });
  }
  if (Object.keys(dark).length === 0) throw new Error(`DESIGN.md "${heading}" table has no token rows`);
  return { dark, unused };
}

/** The admin custom property for a DESIGN.md token name: `--navy-0` becomes `--gt-admin-navy-0`. */
function adminTokenName(designName) {
  return `--gt-admin-${designName.replace(/^--/, '')}`;
}

/**
 * Composite a translucent colour over an opaque ground: the colour a reader
 * sees for text on a glass panel. Returns null when either side is unreadable.
 * @returns {{r:number,g:number,b:number,a:number}|null}
 */
function compositeOver(top, ground) {
  const t = typeof top === 'string' ? parseColor(top) : top;
  const g = typeof ground === 'string' ? parseColor(ground) : ground;
  if (!t || !g) return null;
  const mix = (a, b) => a * t.a + b * (1 - t.a);
  return { r: mix(t.r, g.r), g: mix(t.g, g.g), b: mix(t.b, g.b), a: 1 };
}

/** WCAG 2.x relative luminance of an opaque sRGB colour. */
function relativeLuminance(c) {
  const lin = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

/**
 * WCAG contrast ratio between two opaque colours (CSS strings or channels).
 * Returns null when either side cannot be parsed — never a guessed ratio.
 */
function contrastRatio(fg, bg) {
  const a = typeof fg === 'string' ? parseColor(fg) : fg;
  const b = typeof bg === 'string' ? parseColor(bg) : bg;
  if (!a || !b) return null;
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

module.exports = {
  AMBER_TOKENS,
  BANNED_HUE_RANGES,
  BANNED_FAMILIES,
  GREEN_HUE_RANGE,
  FINDING_SELECTOR_RE,
  FINDING_SELECTORS,
  MIN_CHROMA,
  MIN_ALPHA,
  parseColor,
  hueOf,
  isBannedHue,
  isGreenHue,
  isGreen,
  breaksHueLaw,
  parseDesignTokens,
  adminTokenName,
  compositeOver,
  PICTOGRAPHIC_RE,
  findHueBreaches,
  relativeLuminance,
  contrastRatio,
};
