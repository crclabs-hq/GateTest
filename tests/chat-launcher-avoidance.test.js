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

  it('does nothing at 640 px and wider: the small-viewport guard sits in the measure path', () => {
    assert.match(hook, /const SMALL = "\(max-width: 639px\)"/);
    assert.match(hook, /if \(!el \|\| !window\.matchMedia\(SMALL\)\.matches \|\| document\.activeElement === el\) \{\s*clearSince = -1;\s*set\(false\);\s*return;/);
  });

  it('re-measures on a route change and when the body resizes, and disconnects the observer', () => {
    assert.match(widget, /useLauncherAvoidance\(launcherRef, !open, pathname\)/);
    assert.match(hook, /\[ref, active, watchKey\]/);
    assert.match(hook, /new ResizeObserver\(schedule\)/);
    assert.match(hook, /observer\?\.observe\(document\.body\)/);
    assert.match(hook, /observer\?\.disconnect\(\)/);
    assert.doesNotMatch(hook, /MutationObserver/);
  });

  it('a launcher with keyboard focus is never hidden (control: a covered, unfocused one is)', () => {
    assert.match(hook, /document\.activeElement === el/);
    assert.match(hook, /textFieldFocused\(\) \|\| coversControl\(el\)\) \{\s*clearSince = -1;\s*set\(true\)/);
  });

  it('comes back only after two clear measures 150 ms apart, timed by the rAF timestamp', () => {
    assert.match(hook, /const CLEAR_MS = 150;/);
    assert.match(hook, /const measure = \(ts: number\)/);
    assert.match(hook, /ts - clearSince >= CLEAR_MS/);
  });
});
