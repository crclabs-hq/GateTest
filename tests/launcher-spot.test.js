'use strict';
// The e2e launcher check, off the browser: each way of being wrong is seen,
// and the two right states are quiet.
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { launcherState, asDesigned } = require('./helpers/launcher-spot');

const VISIBLE = { aside: false, covered: false, takesTaps: true, shown: true, tabbable: true };
const ASIDE = { aside: true, covered: true, takesTaps: false, shown: false, tabbable: false };

afterEach(() => { delete global.document; delete global.getComputedStyle; });

/** A 56px launcher, 16px from the corner of a 390x844 page; `at(x, y)` is what lies under a point. */
function page(at, { hidden = false } = {}) {
  global.getComputedStyle = () => ({ right: '16px', bottom: '16px', pointerEvents: hidden ? 'none' : 'auto', opacity: hidden ? '0' : '1' });
  global.document = { documentElement: { clientWidth: 390, clientHeight: 844 }, elementsFromPoint: (x, y) => at(x, y) };
  return { offsetWidth: 56, inert: hidden, contains: () => false, getAttribute: () => (hidden ? 'true' : null) };
}
/** A node whose closest control is itself, unless it is off (disabled, hidden). */
const control = ({ disabled = '', hidden = false } = {}) => {
  const c = { matches: (sel) => sel.split(', ').includes(disabled), closest: (sel) => (sel.startsWith('a[href]') || hidden ? c : null) };
  return c;
};

test('a control anywhere under the spot covers it: the far corner too, and not a pixel outside', () => {
  const only = (px, py) => (x, y) => (Math.abs(x - px) < 1.5 && Math.abs(y - py) < 1.5 ? [control()] : []);
  assert.equal(launcherState(page(only(319, 773))).covered, true, 'first grid corner');
  assert.equal(launcherState(page(only(373, 827))).covered, true, 'last grid corner');
  assert.equal(launcherState(page((x, y) => (x < 318 || y < 772 || x > 374 || y > 828 ? [control()] : []))).covered, false, 'control: nothing inside');
});

test('a disabled or hidden control, plain text and the launcher itself do not cover it', () => {
  for (const node of [control({ disabled: ':disabled' }), control({ disabled: '[aria-disabled=true]' }), control({ hidden: true }), { closest: () => null }]) assert.equal(launcherState(page(() => [node])).covered, false);
  const el = page(() => [control()]);
  el.contains = () => true;
  assert.equal(launcherState(el).covered, false);
});

test('the two designed states pass; each single departure from either fails', () => {
  assert.deepEqual(launcherState(page(() => [])), VISIBLE);
  assert.deepEqual(launcherState(page(() => [control()], { hidden: true })), ASIDE);
  for (const good of [VISIBLE, ASIDE]) {
    assert.equal(asDesigned(good), true);
    for (const key of Object.keys(good)) assert.equal(asDesigned({ ...good, [key]: !good[key] }), false, key);
  }
});
