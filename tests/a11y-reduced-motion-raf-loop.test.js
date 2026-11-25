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
  it('quiet: double-rAF idiom used once is not a loop', () => {
    assert.equal(fired('requestAnimationFrame(() => { requestAnimationFrame(() => el.focus()); });'), false);
  });
  it('quiet: a one-shot named callback that schedules once', () => {
    assert.equal(fired('function reveal(){ requestAnimationFrame(() => x()) } requestAnimationFrame(reveal)'), false);
  });
  it('fires: object-method loop', () => {
    assert.equal(fired('const o = { update(){ draw(); this.id = requestAnimationFrame(this.update.bind(this)) } }; o.update()'), true);
    assert.equal(fired('const o = { update: () => { draw(); requestAnimationFrame(o.update) } }; requestAnimationFrame(o.update)'), true);
  });
  it('fires: one-hop indirection', () => {
    assert.equal(fired('function a(){ b() } function b(){ draw(); requestAnimationFrame(a) } requestAnimationFrame(a)'), true);
  });
  it('fires: braceless arrow', () => {
    assert.equal(fired('const loop = t => requestAnimationFrame(loop); loop()'), true);
  });
  it('fires: TS return type', () => {
    assert.equal(fired('const tick = (t: number): void => { draw(t); raf.current = requestAnimationFrame(tick) }; tick(0)'), true);
  });
  it('fires: default parameter with a call', () => {
    assert.equal(fired('function tick(a = foo()){ requestAnimationFrame(tick) } requestAnimationFrame(tick)'), true);
  });
  it('quiet: a real loop with a prefers-reduced-motion guard', () => {
    assert.equal(fired('const m = matchMedia("(prefers-reduced-motion: reduce)");\nfunction tick(){ draw(); requestAnimationFrame(tick) } requestAnimationFrame(tick)'), false);
  });
});

describe('a11y:reduced-motion-js cost is linear in file size', () => {
  const cpu = (fn) => { const s = process.cpuUsage(); fn(); const u = process.cpuUsage(s); return (u.user + u.system) / 1000; };
  const best = (fn) => Math.min(cpu(fn), cpu(fn), cpu(fn));
  const flat = (n) => 'function f(a){var x=a.b(c);requestAnimationFrame(function(){g(x)})}\n'.repeat(n);
  const unbalanced = (n) => 'requestAnimationFrame(a=>{(\n'.repeat(n);
  for (const [name, make] of [['many functions', flat], ['unbalanced brackets', unbalanced]]) {
    it(`n to 8n: ${name}`, () => {
      const small = make(4000); const big = make(32000);
      fired(small);
      const t1 = Math.max(best(() => fired(small)), 2);
      const t8 = best(() => fired(big));
      assert.ok(t8 < t1 * 24, `${name}: 8x input took ${(t8 / t1).toFixed(1)}x the CPU time (limit 24x)`);
    });
  }
  it('quiet: scroll throttle, a sibling function declared before the scheduler (website Rail.tsx)', () => {
    assert.equal(fired('function Rail(){ let raf = 0; const measure = () => { raf = 0; setActive(1); }; const onScroll = () => { if (!raf) raf = requestAnimationFrame(measure); }; measure(); window.addEventListener("scroll", onScroll); }'), false);
  });
  it('fires: a real loop declared after an unrelated sibling (control for the throttle case above)', () => {
    assert.equal(fired('function Rail(){ const measure = () => { setActive(1); }; const tick = () => { measure(); raf = requestAnimationFrame(tick); }; tick(); }'), true);
  });
  it('fires: a useCallback loop started from a useEffect (call-wrapped arrow)', () => {
    assert.equal(fired('function Hero(){ const raf = useRef(0); const tick = useCallback(() => { draw(); raf.current = requestAnimationFrame(tick) }, []); useEffect(() => { tick(); return () => cancelAnimationFrame(raf.current) }, [tick]); }'), true);
  });
  it('fires: a useMemo-built loop (the factory arrow holds the rescheduling arrow)', () => {
    assert.equal(fired('function H(){ const step = useMemo(() => () => { draw(); requestAnimationFrame(step) }, []); }'), true);
  });
  it('fires: any wrapper(function () { ... }) whose body reschedules itself', () => {
    assert.equal(fired('function H(){ const tick = throttle(function () { draw(); requestAnimationFrame(tick) }, 16); }'), true);
  });
  it('quiet: a wrapped callback that schedules once and never reaches back', () => {
    assert.equal(fired('function H(){ const go = useCallback(() => { draw(); }, []); useEffect(() => { requestAnimationFrame(go) }, [go]); }'), false);
  });
  it('quiet: two same-named locals in different functions are two functions (no cross-scope cycle)', () => {
    assert.equal(fired('function A(){ const tick = () => { x() }; requestAnimationFrame(tick) } function B(){ const tick = () => { A() }; tick() }'), false);
  });
  it('fires: the same-name pair when one of them really reschedules itself', () => {
    assert.equal(fired('function A(){ const tick = () => { x() }; requestAnimationFrame(tick) } function B(){ const tick = () => { requestAnimationFrame(tick) } }'), true);
  });
});
