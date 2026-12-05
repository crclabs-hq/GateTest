'use strict';
// The public hue rule: each banned band beside the colour that must stay quiet.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { bannedHue } = require('./helpers/public-hue');

const c = (hex, a = 1) => ({ r: parseInt(hex.slice(0, 2), 16) / 255, g: parseInt(hex.slice(2, 4), 16) / 255, b: parseInt(hex.slice(4, 6), 16) / 255, a });

test('warm and green are named with their angle; the accent, greys and near-invisible tints are quiet', () => {
  assert.equal(bannedHue(c('dc2626')), 'warm 0°');
  assert.equal(bannedHue(c('ffb020')), 'warm 39°');
  assert.equal(bannedHue(c('ff00aa')), null, 'control: pink-violet below 330 is not warm');
  assert.equal(bannedHue(c('ff0066')), 'warm 336°');
  assert.equal(bannedHue(c('16a34a')), 'green 142°');
  assert.equal(bannedHue(c('d7fc00')), 'warm 69°', 'just below the boundary');
  assert.equal(bannedHue(c('d2fc00')), 'green 70°', 'the boundary itself is green');
  for (const ok of ['0f766e', '2f81f7', '808080', '000000', 'ffffff', '8a8480', '1a0500', 'fffaf0']) assert.equal(bannedHue(c(ok)), null, ok);
  assert.equal(bannedHue(c('dc2626', 0.14)), null);
  assert.equal(bannedHue(c('dc2626', 0.15)), 'warm 0°');
});
