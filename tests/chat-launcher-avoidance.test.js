'use strict';

// The closed chat launcher must never sit on a control on a phone: it is 44 px
// with a 12 px inset below 640 px (56 px at 640 and up), and it fades and
// slides out of the way (inert, not focusable) while it would cover a control
// or a text field has focus. Source-level pins; the rendered overlap
// measurement is in the PR description.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..', 'website', 'app', 'components');
const { launcherStep } = require('../website/app/components/launcher-decision.js');
const widget = fs.readFileSync(path.join(dir, 'ChatWidget.tsx'), 'utf8');
const hook = fs.readFileSync(path.join(dir, 'useLauncherAvoidance.ts'), 'utf8');

describe('chat launcher avoids controls', () => {
  it('is 44 px with a 12 px inset on small screens and 56 px from 640 px up', () => {
    assert.match(widget, /\bw-11 h-11\b/);
    assert.match(widget, /sm:w-14 sm:h-14/);
    assert.match(widget, /right-3 bottom-\[calc\(0\.75rem\+env\(safe-area-inset-bottom\)\)\]/);
    assert.match(widget, /sm:bottom-6 sm:right-6/);
  });

  it('while away it is not clickable or focusable and slides only without reduced motion', () => {
    assert.match(widget, /inert=\{away\}/);
    assert.match(widget, /aria-hidden=\{away \|\| undefined\}/);
    assert.match(widget, /pointer-events-none/);
    assert.match(widget, /opacity-0/);
    assert.match(widget, /translate-y-6/);
    assert.match(widget, /motion-reduce:translate-y-0/);
  });

  it('is never hidden while the panel is open (control)', () => {
    assert.match(widget, /useLauncherAvoidance\(launcherRef, !open, pathname\)/);
    assert.match(hook, /return active && away;/);
  });

  it('measures with elementsFromPoint, throttled to a frame, with no timers', () => {
    assert.match(hook, /elementsFromPoint/);
    assert.match(hook, /requestAnimationFrame/);
    assert.doesNotMatch(hook, /setInterval|setTimeout/);
    assert.match(hook, /\(max-width: 639px\)/);
  });

  it('listens to scroll, resize and focus changes, passively, and removes every listener', () => {
    for (const ev of ['scroll', 'resize', 'focusin', 'focusout']) {
      assert.match(hook, new RegExp(`addEventListener\\("${ev}"`), `add ${ev}`);
      assert.match(hook, new RegExp(`removeEventListener\\("${ev}"`), `remove ${ev}`);
    }
    assert.match(hook, /passive: true/);
    assert.match(hook, /cancelAnimationFrame/);
  });

  it('hides for a focused text field but not for a focused button or checkbox (control)', () => {
    assert.match(hook, /textFieldFocused/);
    for (const t of ['submit', 'button', 'checkbox', 'radio']) {
      assert.match(hook, new RegExp(`:not\\(\\[type=${t}\\]\\)`), t);
    }
  });

  it('measures the viewport guard and passes it to the decision', () => {
    assert.match(hook, /const SMALL = "\(max-width: 639px\)"/);
    assert.match(hook, /const small = window\.matchMedia\(SMALL\)\.matches;/);
    assert.match(hook, /launcherStep\(\{\s*small,/);
    assert.match(hook, /covered: small && coversControl\(el\)/);
  });

  it('re-measures on a route change and when the body resizes, and disconnects the observer', () => {
    assert.match(widget, /useLauncherAvoidance\(launcherRef, !open, pathname\)/);
    assert.match(hook, /\[ref, active, watchKey\]/);
    assert.match(hook, /new ResizeObserver\(schedule\)/);
    assert.match(hook, /observer\?\.observe\(document\.body\)/);
    assert.match(hook, /observer\?\.disconnect\(\)/);
    assert.doesNotMatch(hook, /MutationObserver/);
  });

  it('only KEYBOARD focus keeps the launcher: :focus-visible, guarded, failing to the hiding side', () => {
    assert.match(hook, /el\.matches\(":focus-visible"\)/);
    assert.match(hook, /try \{\s*return el\.matches\(":focus-visible"\);\s*\} catch \{\s*return false;/);
    assert.match(hook, /keyboardFocused: keyboardFocused\(el\)/);
    assert.doesNotMatch(hook, /document\.activeElement === el\) \{\s*clearSince/);
  });

  it('times the return with the rAF timestamp, not a timer', () => {
    assert.match(hook, /const measure = \(ts: number\)/);
    assert.match(hook, /\bts,\s*\}\);/);
  });
});

describe('launcherStep decision', () => {
  const base = { small: true, keyboardFocused: false, covered: false, textField: false, away: false, clearSince: -1, ts: 1000 };
  const step = (o) => launcherStep({ ...base, ...o });

  it('covered + pointer-focused: hides at once', () => {
    assert.deepEqual(step({ covered: true, keyboardFocused: false }), { away: true, clearSince: -1, again: false });
  });

  it('covered + keyboard-focused: stays (control)', () => {
    assert.equal(step({ covered: true, keyboardFocused: true }).away, false);
    assert.equal(step({ covered: true, keyboardFocused: true, away: true }).away, false);
  });

  it('a focused text field hides it; not a phone viewport never hides it', () => {
    assert.equal(step({ textField: true }).away, true);
    assert.equal(step({ small: false, covered: true, textField: true, away: true }).away, false);
  });

  it('clear once: stays hidden and asks for another frame', () => {
    assert.deepEqual(step({ away: true, ts: 1000 }), { away: true, clearSince: 1000, again: true });
    assert.equal(step({ away: true, clearSince: 1000, ts: 1100 }).away, true);
  });

  it('clear twice at least 150 ms apart: shows again', () => {
    assert.deepEqual(step({ away: true, clearSince: 1000, ts: 1150 }), { away: false, clearSince: -1, again: false });
  });

  it('a cover in between restarts the wait', () => {
    const covered = step({ away: true, clearSince: 1000, covered: true, ts: 1100 });
    assert.equal(covered.clearSince, -1);
    assert.equal(step({ away: true, clearSince: covered.clearSince, ts: 1200 }).again, true);
  });

  it('already visible and clear: nothing to do', () => {
    assert.deepEqual(step({}), { away: false, clearSince: -1, again: false });
  });
});
