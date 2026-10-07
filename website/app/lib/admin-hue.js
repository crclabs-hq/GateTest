'use strict';

/**
 * The admin hue law — one definition (Doctrine #4).
 *
 * Craig, 2026-09-30: the owner console has one white and one black theme and
 * NO red, orange, amber or yellow anywhere. Severity is carried by shape,
 * fill, weight and label, never by a warm hue. "Warm" is measured, not
 * named: a colour breaks the law when it has visible chroma AND its hue sits
 * in 0–65° (red → yellow) or 330–360° (pink → red). Greys have no hue and
 * never break it; the teal accent (hue ~175°) never breaks it.
 *
 * Consumers (both import this file — neither keeps its own copy):
 *   - tests/admin-hue-ratchet.test.js   — source ratchet over website/app/admin
 *   - website/e2e/admin-tokens.spec.ts  — computed-colour walk in a browser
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
 * The owner console's palette contract (05-synthesis.md §2): every colour
 * token's White and Black value. website/app/admin/tokens.css must carry
 * exactly these (tests/admin-hue-ratchet.test.js), and the browser walk
 * reads them back from computed style in both themes (admin-tokens.spec.ts).
 */
const ADMIN_THEME_TOKENS = Object.freeze({
  '--gt-admin-bg': Object.freeze(['#ffffff', '#000000']),
  '--gt-admin-surface': Object.freeze(['#ffffff', '#0b0b0c']),
  '--gt-admin-surface-2': Object.freeze(['#f6f7f8', '#141518']),
  '--gt-admin-line': Object.freeze(['#e4e7eb', '#26282d']),
  '--gt-admin-line-strong': Object.freeze(['#c5cbd2', '#3b3f46']),
  '--gt-admin-ink-1': Object.freeze(['#0b0f14', '#f2f3f5']),
  '--gt-admin-ink-2': Object.freeze(['#3f4752', '#aab0b9']),
  '--gt-admin-ink-3': Object.freeze(['#687280', '#7a818b']),
  '--gt-admin-ink-off': Object.freeze(['#a3aab3', '#50555d']),
  '--gt-admin-accent': Object.freeze(['#0f766e', '#2dd4bf']),
  '--gt-admin-accent-fg': Object.freeze(['#ffffff', '#00201c']),
});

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
  ADMIN_THEME_TOKENS,
  BANNED_HUE_RANGES,
  BANNED_FAMILIES,
  MIN_CHROMA,
  MIN_ALPHA,
  parseColor,
  hueOf,
  isBannedHue,
  breaksHueLaw,
  PICTOGRAPHIC_RE,
  findHueBreaches,
  relativeLuminance,
  contrastRatio,
};
