'use strict';
/**
 * The passed mark on glass is the glossy orb (DESIGN.md sections 4 and 7), never a
 * flat circle: the shared <Mark kind="pass"> fills with the sprite's radial gradient,
 * whose stops come from the orb tokens, and glows with the orb glow token.
 *
 * Control pair: the checker below rejects a flat `currentColor` pass circle (positive
 * control), and the other marks stay flat shapes (quiet control).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ADMIN = path.join(__dirname, '..', 'website', 'app', 'admin');
const read = (...p) => fs.readFileSync(path.join(ADMIN, ...p), 'utf8');

/** The fill of one entry of the SHAPES table in Mark.tsx. */
function shapeFill(src, kind) {
  const line = src.split('\n').find((l) => new RegExp(`^\\s*${kind}:\\s*<`).test(l));
  assert.ok(line, `Mark.tsx has a ${kind} shape`);
  const m = /fill="([^"]+)"/.exec(line);
  return m ? m[1] : null;
}
const isOrb = (fill) => fill === 'url(#gt-mk-orb)';

describe('the passed mark is the glossy orb', () => {
  const mark = read('_ui', 'Mark.tsx');
  const css = read('_ui', 'primitives.css');
  const tokens = read('tokens.css');

  it('POSITIVE CONTROL: the checker rejects a flat passed circle', () => {
    assert.equal(isOrb('currentColor'), false);
    assert.equal(isOrb(shapeFill('pass: <circle cx="6" cy="6" r="5" fill="currentColor" />,', 'pass')), false);
  });

  it('the pass shape is filled with the orb gradient', () => {
    assert.equal(isOrb(shapeFill(mark, 'pass')), true);
  });

  it('CONTROL: the other marks stay flat shapes in the current colour', () => {
    for (const kind of ['blocker', 'high', 'failed']) assert.equal(shapeFill(mark, kind), 'currentColor', kind);
  });

  it('the sprite defines the gradient once, lit at 32% 28% with the three orb tokens in order', () => {
    assert.equal((mark.match(/id="gt-mk-orb"/g) || []).length, 1);
    assert.match(mark, /cx="3\.84" cy="3\.36"/);
    const stops = [...mark.matchAll(/<stop offset="([\d.]+)" style=\{\{ stopColor: "var\((--[\w-]+)\)" \}\}/g)];
    assert.deepEqual(stops.map((s) => [s[1], s[2]]), [['0', '--gt-admin-orb-hi'], ['0.48', '--gt-admin-orb-mid'], ['1', '--gt-admin-orb-lo']]);
  });

  it('the orb colours are DESIGN.md\'s, defined once, and the token the dot uses is built from them', () => {
    assert.match(tokens, /--gt-admin-orb-hi: #dce8ff;/);
    assert.match(tokens, /--gt-admin-orb-mid: #3d74f5;/);
    assert.match(tokens, /--gt-admin-orb-lo: #1b3fa8;/);
    // The CSS orb (the dot) and the SVG orb (the mark) are the same three colours.
    assert.match(tokens, /--gt-admin-orb: radial-gradient\(circle at 32% 28%, #dce8ff 0, #3d74f5 48%, #1b3fa8 100%\);/);
    assert.match(tokens, /--gt-admin-orb-glow: 0 0 10px rgba\(61, 116, 245, 0\.95\);/);
  });

  it('the pass mark glows with the orb glow token', () => {
    const rule = css.split('\n').find((l) => /^\.gt-mk\[data-mark="pass"\] \{ filter/.test(l));
    assert.ok(rule);
    assert.match(rule, /drop-shadow\(var\(--gt-admin-orb-glow\)\)/);
  });
});
