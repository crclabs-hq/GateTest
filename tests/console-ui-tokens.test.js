'use strict';

// Mission Control S0 tokens: WCAG AA contrast in both themes, no warm hue
// (the admin hue law, website/app/lib/admin-hue.js), and no literal colour in
// the component stylesheet or sources outside the token file.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const UI = path.join(__dirname, '..', 'website', 'app', 'admin', '(console)', '_ui');
const css = fs.readFileSync(path.join(UI, 'tokens.css'), 'utf8');

/** Token map of one block, found by its opening selector line. */
function block(selector) {
  const start = css.indexOf(selector);
  assert.ok(start >= 0, `block ${selector} missing`);
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start));
  const out = {};
  for (const m of body.matchAll(/(--mc-[\w-]+):\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

const dark = block(':root {');
const light = block(':root[data-theme="light"]');
const lightMedia = block(':root:not([data-theme="dark"])');

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const lin = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const lum = (h) => { const [r, g, b] = hex(h).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

// [foreground, background, minimum]: 4.5 for text, 3 for non-text (borders, focus).
const PAIRS = [
  ['--mc-ink-1', '--mc-bg', 4.5], ['--mc-ink-1', '--mc-surface', 4.5], ['--mc-ink-1', '--mc-surface-2', 4.5],
  ['--mc-ink-2', '--mc-bg', 4.5], ['--mc-ink-2', '--mc-surface', 4.5], ['--mc-ink-2', '--mc-surface-2', 4.5],
  ['--mc-ink-3', '--mc-bg', 4.5], ['--mc-ink-3', '--mc-surface', 4.5], ['--mc-ink-3', '--mc-surface-2', 4.5],
  ['--mc-accent', '--mc-bg', 4.5], ['--mc-accent', '--mc-surface', 4.5],
  ['--mc-flag', '--mc-bg', 4.5], ['--mc-flag', '--mc-surface', 4.5],
  ['--mc-bg', '--mc-ink-1', 4.5],
  ['--mc-accent-fg', '--mc-accent', 4.5],
  ['--mc-line-strong', '--mc-surface', 3], ['--mc-line-strong', '--mc-bg', 3],
  ['--mc-focus', '--mc-bg', 3], ['--mc-focus', '--mc-surface', 3],
];

for (const [name, theme] of [['dark', dark], ['light', light], ['light via prefers-color-scheme', lightMedia]]) {
  describe(`console tokens, ${name}`, () => {
    for (const [fg, bg, min] of PAIRS) {
      it(`${fg} on ${bg} is at least ${min}:1`, () => {
        const r = ratio(theme[fg], theme[bg]);
        assert.ok(r >= min, `${fg} ${theme[fg]} on ${bg} ${theme[bg]} = ${r.toFixed(2)}`);
      });
    }
  });
}

describe('console tokens, structure', () => {
  it('both light blocks carry the same values', () => {
    for (const [k, v] of Object.entries(light)) assert.equal(lightMedia[k], v, k);
  });
  it('control: the contrast function fails a known-bad pair', () => {
    assert.ok(ratio('#777777', '#808080') < 1.5);
  });
  it('no token is a warm hue (red to yellow, pink to red) with visible chroma', () => {
    const hue = require('../website/app/lib/admin-hue.js');
    for (const theme of [dark, light]) {
      for (const [k, v] of Object.entries(theme)) {
        if (!/^#[0-9a-f]{6}$/i.test(v)) continue;
        const [r, g, b] = hex(v);
        const max = Math.max(r, g, b), min = Math.min(r, g, b), c = max - min;
        if (c < 0.06) continue;
        let h = max === r ? ((g - b) / c) % 6 : max === g ? (b - r) / c + 2 : (r - g) / c + 4;
        h = (h * 60 + 360) % 360;
        for (const [lo, hi] of hue.BANNED_HUE_RANGES) assert.ok(h < lo || h > hi, `${k} ${v} hue ${h}`);
      }
    }
  });
  it('the component stylesheet and sources use no literal colour', () => {
    const files = fs.readdirSync(UI).filter((f) => /\.(css|tsx?)$/.test(f) && f !== 'tokens.css');
    assert.ok(files.includes('ui.css'));
    for (const f of files) {
      const text = fs.readFileSync(path.join(UI, f), 'utf8');
      assert.equal(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(text), false, `${f} has a literal colour`);
    }
  });
});
