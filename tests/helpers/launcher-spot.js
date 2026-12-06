'use strict';
/**
 * What a phone visitor can see of the closed support launcher, judged apart
 * from the product's own measure (website/app/components/useLauncherAvoidance.ts).
 * Pure, so it is tested without a browser (tests/launcher-spot.test.js); the
 * Playwright specs run it in the page (website/e2e/helpers/support-launcher.ts).
 */

/**
 * Serialised into the page: reads only its argument and the page's globals.
 * @param {HTMLElement} el the launcher button
 * @returns {{aside: boolean, covered: boolean, takesTaps: boolean, shown: boolean, tabbable: boolean}}
 */
function launcherState(el) {
  const cs = getComputedStyle(el);
  const size = el.offsetWidth;
  const left = document.documentElement.clientWidth - parseFloat(cs.right) - size;
  const top = document.documentElement.clientHeight - parseFloat(cs.bottom) - size;
  const live = (node) => {
    const c = node.closest('a[href], button, input, textarea, select, [role=button]');
    return !!c && !el.contains(c) && !c.matches(':disabled, [aria-disabled=true]') && !c.closest('[hidden], [inert], [aria-hidden=true], [data-chat-widget]');
  };
  let covered = false;
  for (let i = 0; i <= 4; i += 1) {
    for (let j = 0; j <= 4; j += 1) {
      if (document.elementsFromPoint(left + 1 + ((size - 2) * i) / 4, top + 1 + ((size - 2) * j) / 4).some(live)) covered = true;
    }
  }
  return { aside: el.getAttribute('aria-hidden') === 'true', covered, takesTaps: cs.pointerEvents !== 'none', shown: Number(cs.opacity) > 0.99, tabbable: !el.inert };
}

/** Aside, untappable and out of the tab order exactly while a control is under it; whole otherwise. */
function asDesigned(s) {
  return s.aside === s.covered && [s.takesTaps, s.shown, s.tabbable].every((v) => v === !s.covered);
}

module.exports = { launcherState, asDesigned };
