'use strict';
/**
 * The chat launcher's decision, pure (read by useLauncherAvoidance.ts, pinned by
 * tests/chat-launcher-avoidance.test.js). One step per measure:
 *  - not a phone viewport, or the launcher has KEYBOARD focus: never away;
 *  - a control under it, or a text field focused: away at once;
 *  - otherwise, once away it returns only after two clear measures at least
 *    CLEAR_MS apart (rAF timestamps), so scrolling past a row of links does not
 *    blink it; `again` says another frame is needed to finish the wait.
 */
const CLEAR_MS = 150;

/**
 * @param {{ small: boolean, keyboardFocused: boolean, covered: boolean,
 *   textField: boolean, away: boolean, clearSince: number, ts: number }} s
 * @returns {{ away: boolean, clearSince: number, again: boolean }}
 */
function launcherStep(s) {
  if (!s.small || s.keyboardFocused) return { away: false, clearSince: -1, again: false };
  if (s.covered || s.textField) return { away: true, clearSince: -1, again: false };
  if (!s.away) return { away: false, clearSince: -1, again: false };
  if (s.clearSince < 0) return { away: true, clearSince: s.ts, again: true };
  if (s.ts - s.clearSince >= CLEAR_MS) return { away: false, clearSince: -1, again: false };
  return { away: true, clearSince: s.clearSince, again: true };
}

module.exports = { CLEAR_MS, launcherStep };
