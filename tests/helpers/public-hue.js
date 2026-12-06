'use strict';
/**
 * The public site's hue rule (DESIGN.md section 2), applied to a colour the
 * browser has already computed: website/e2e/helpers/design-law.ts walks the
 * page, this judges, tests/public-hue.test.js pins it. The admin's own, wider
 * bands are in website/app/lib/admin-hue.js; hue itself is measured there.
 */
const { hueOf } = require('../../website/app/lib/admin-hue');

/**
 * @param {{r: number, g: number, b: number, a: number}} c channels 0..1
 * @returns {string|null} `warm 41°` / `green 142°`, or null for a colour with no hue, or an allowed one
 */
function bannedHue(c) {
  const l = (Math.max(c.r, c.g, c.b) + Math.min(c.r, c.g, c.b)) / 2;
  const { hue, chroma } = hueOf(c);
  if (c.a < 0.15 || chroma === 0 || l < 0.1 || l > 0.95) return null;
  if (chroma / (1 - Math.abs(2 * l - 1)) < 0.3) return null;
  if (hue < 70 || hue >= 330) return `warm ${Math.round(hue)}°`;
  return hue < 165 ? `green ${Math.round(hue)}°` : null;
}

module.exports = { bannedHue };
