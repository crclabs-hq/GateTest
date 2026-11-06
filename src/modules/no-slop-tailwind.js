'use strict';
/**
 * Rule 4, arbitrary-value (Craig: "project tokens only, no mt-[13px], no random
 * hex"). A bracket px/rem/em value on a spacing, sizing, typography, radius or
 * position utility, or a bracket hex/rgb/hsl colour, is slop. When an exact
 * token exists the message names it (`p-[16px]` -> p-4); otherwise it says the
 * value is off the scale. Quiet: viewport units, percentages, calc/min/max/
 * clamp, effects (blur, drop-shadow, shadow), arbitrary properties
 * (`[mask-image:...]`), grid templates, url().
 */
const path = require('path');

const SPACING_PX = {
  0: '0', 1: 'px', 2: '0.5', 4: '1', 6: '1.5', 8: '2', 10: '2.5', 12: '3', 14: '3.5', 16: '4', 20: '5', 24: '6',
  28: '7', 32: '8', 36: '9', 40: '10', 44: '11', 48: '12', 56: '14', 64: '16', 80: '20', 96: '24', 112: '28',
  128: '32', 144: '36', 160: '40', 176: '44', 192: '48', 208: '52', 224: '56', 240: '60', 256: '64', 288: '72',
  320: '80', 384: '96',
};
const FONT_PX = { 12: 'xs', 14: 'sm', 16: 'base', 18: 'lg', 20: 'xl', 24: '2xl', 30: '3xl', 36: '4xl', 48: '5xl', 60: '6xl', 72: '7xl', 96: '8xl', 128: '9xl' };
const RADIUS_PX = { 2: 'sm', 4: '', 6: 'md', 8: 'lg', 12: 'xl', 16: '2xl', 24: '3xl' };
const SPACING_UTILS = new Set(['p', 'px', 'py', 'pt', 'pr', 'pb', 'pl', 'ps', 'pe', 'm', 'mx', 'my', 'mt', 'mr', 'mb', 'ml', 'ms', 'me',
  'gap', 'gap-x', 'gap-y', 'space-x', 'space-y', 'w', 'h', 'size', 'inset', 'inset-x', 'inset-y', 'top', 'right', 'bottom', 'left', 'translate-x', 'translate-y']);
const COLOR_UTILS = new Set(['bg', 'text', 'border', 'fill', 'stroke', 'ring', 'from', 'via', 'to', 'divide', 'outline', 'decoration', 'accent', 'caret']);
// Length utilities with no entry on the default scale are still slop when bracketed.
const OTHER_LENGTH_UTILS = new Set(['min-w', 'max-w', 'min-h', 'max-h', 'leading', 'tracking', 'basis', 'border-spacing', 'indent', 'scroll-m', 'scroll-p']);
const RADIUS_RE = /^rounded(?:-(?:[trbl]|tl|tr|br|bl|s|e|ss|se|ee|es))?$/;
const BUILTIN_COLORS = { '#fff': 'white', '#ffffff': 'white', '#000': 'black', '#000000': 'black' };
const VALUE_RE = /^(-?)([a-z][\w-]*)-\[(?:(\d*\.?\d+)(px|rem|em)|(#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?)\([^()\s]*\)))\]$/;
const isLengthUtil = (name) => SPACING_UTILS.has(name) || RADIUS_RE.test(name) || name === 'text' || OTHER_LENGTH_UTILS.has(name);

const toPx = (n, unit) => (unit === 'rem' ? n * 16 : n);
const normHex = (h) => { const v = h.toLowerCase(); return v.length === 4 ? `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}` : v; };

/** The token that names `value` for utility `name`, or null. `tokens`: the project's own (may be empty). */
function tokenFor(name, px, hex, tokens) {
  if (hex) {
    if (!COLOR_UTILS.has(name)) return null;
    const key = normHex(hex);
    return BUILTIN_COLORS[key] || tokens.colors.get(key) || null;
  }
  const group = SPACING_UTILS.has(name) ? 'spacing' : (RADIUS_RE.test(name) && 'radius') || (name === 'text' && 'text') || null;
  const custom = group && tokens.lengths.get(`${group}:${px}`);
  if (custom) return custom;
  if (SPACING_UTILS.has(name)) return SPACING_PX[px] === undefined ? null : SPACING_PX[px];
  if (name === 'text') return FONT_PX[px] || null;
  if (RADIUS_RE.test(name) && RADIUS_PX[px] !== undefined) return RADIUS_PX[px];
  return null;
}

/**
 * `{ use }` for a slop class (`use` is the token class, or null when the value is
 * off the scale), or null when the class is fine. Variants are stripped by the caller.
 */
function suggestion(util, tokens) {
  const m = VALUE_RE.exec(util);
  if (!m) return null;
  const [, neg, name, num, unit, hex] = m;
  if (hex ? !COLOR_UTILS.has(name) : !isLengthUtil(name)) return null;
  const px = hex ? 0 : (unit === 'em' ? Number.NaN : toPx(Number(num), unit));
  const token = tokenFor(name, px, hex && hex.startsWith('#') ? hex : null, tokens);
  if (token === null) return { use: null };
  if (RADIUS_RE.test(name) && !hex) return { use: token === '' ? name : `${name}-${token}` };
  return { use: `${neg}${name}-${token}` };
}

/** Slop arbitrary classes in one class-attribute piece: `[{ cls, offset, use }]` (`use` null = off the scale). */
function arbitraryClasses(piece, tokens) {
  const found = [];
  for (const t of piece.text.matchAll(/[^\s"'`]+/g)) {
    const cut = t[0].lastIndexOf(':') + 1;
    const hit = suggestion(t[0].slice(cut).replace(/^!/, ''), tokens);
    if (hit) found.push({ cls: t[0], offset: piece.offset + t.index, use: hit.use && `${t[0].slice(0, cut)}${hit.use}` });
  }
  return found;
}

const THEME_VAR_RE = /--(color|spacing|radius|text)-([\w-]+)\s*:\s*(#[0-9a-fA-F]{3,8}|\d*\.?\d+(?:px|rem))\s*;/g;
const CONFIG_PAIR_RE = /['"]?([\w-]+)['"]?\s*:\s*['"](#[0-9a-fA-F]{3,8}|\d*\.?\d+(?:px|rem))['"]/g;

function addToken(tokens, group, name, value) {
  if (value.startsWith('#')) { if (group === 'color') tokens.colors.set(normHex(value), name); return; }
  if (group === 'color') return;
  const key = `${group}:${toPx(parseFloat(value), value.endsWith('rem') ? 'rem' : 'px')}`;
  if (!tokens.lengths.has(key)) tokens.lengths.set(key, name);
}

/** The colours and lengths the project's CSS `@theme` and tailwind config name: `{ colors, lengths }` keyed by value (lengths by group:px; the config contributes colours only, its numbers are not scale-typed). */
function themeTokens(files, readText) {
  const tokens = { colors: new Map(), lengths: new Map() };
  for (const f of files) {
    const base = path.basename(f);
    const text = f.endsWith('.css') || /^tailwind\.config\.[cm]?[jt]s$/.test(base) ? readText(f) : null;
    if (!text) continue;
    if (f.endsWith('.css')) {
      if (!/@theme\b/.test(text)) continue;
      for (const m of text.matchAll(THEME_VAR_RE)) addToken(tokens, m[1], m[2], m[3]);
    } else {
      for (const m of text.matchAll(CONFIG_PAIR_RE)) addToken(tokens, 'color', m[1], m[2]);
    }
  }
  return tokens;
}

/** Set `ctx.tailwind` (true / false) and `ctx.tokens` once per run. `usesTailwind(files, readText)` is the one detector. */
function detect(ctx, readText, usesTailwind) {
  ctx.tailwind = usesTailwind(ctx.files, readText);
  ctx.tokens = ctx.tailwind ? themeTokens(ctx.files, readText) : { colors: new Map(), lengths: new Map() };
}

module.exports = { arbitraryClasses, themeTokens, detect, suggestion };
