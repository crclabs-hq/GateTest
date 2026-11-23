'use strict';

// a11y:reduced-motion-js counted MENTIONS of requestAnimationFrame, not loops
// (Tallrig PR #9764: a typeof guard plus one call that sets scrollLeft once
// blocked a merge). Only a rAF whose callback reschedules rAF animates.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const AccessibilityModule = require('../src/modules/accessibility');

function fired(content, relPath = 'src/a.js') {
  const checks = [];
  new AccessibilityModule()._checkReducedMotion(relPath, content,
    { addCheck(n, p) { checks.push({ n, p }); } }, { file: relPath, projectRoot: '/nonexistent' });
  return checks.some((c) => !c.p && c.n.startsWith('a11y:reduced-motion-js:'));
}

describe('a11y:reduced-motion-js flags a real rAF loop only', () => {
  it('quiet: typeof guard plus one one-shot call (Tallrig #9764)', () => {
    assert.equal(fired('if (typeof requestAnimationFrame === "function") { requestAnimationFrame(() => revealCurrentTab(strip)); }'), false);
  });
  it('quiet: a single focus callback', () => {
    assert.equal(fired('requestAnimationFrame(() => el.focus());'), false);
  });
  it('quiet: optional-call form whose callback does not reschedule', () => {
    assert.equal(fired('function cb(){ y = 1 }\nwindow.requestAnimationFrame?.(cb);'), false);
  });
  it('quiet: mentions in comments and strings', () => {
    assert.equal(fired('// requestAnimationFrame(a)\nconst s = "requestAnimationFrame(b)"; requestAnimationFrame(() => go());'), false);
  });
  it('fires: named function that reschedules itself', () => {
    assert.equal(fired('function tick(){ x += 1; draw(); requestAnimationFrame(tick) } requestAnimationFrame(tick)'), true);
  });
  it('fires: arrow loop', () => {
    assert.equal(fired('const loop = () => { step(); raf = requestAnimationFrame(loop); }; loop();'), true);
  });
  it('fires: class method rescheduling through an arrow', () => {
    assert.equal(fired('class A { animate(){ this.step(); this.raf = requestAnimationFrame(() => this.animate()); } }'), true);
  });
  it('fires: nested rAF inside the callback', () => {
    assert.equal(fired('requestAnimationFrame(() => { a(); requestAnimationFrame(() => b()); });'), true);
  });
  it('quiet: a real loop with a prefers-reduced-motion guard', () => {
    assert.equal(fired('const m = matchMedia("(prefers-reduced-motion: reduce)");\nfunction tick(){ draw(); requestAnimationFrame(tick) } requestAnimationFrame(tick)'), false);
  });
});
