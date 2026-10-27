'use strict';

// ============================================================================
// e2e-not-checked — the NOT CHECKED states a Playwright spec can raise about
// the HOST it ran on, in one place (docs/DOCTRINE.md #4, #6).
// ============================================================================
// A spec that finds it cannot measure what it exists to measure must fail —
// "cannot tell is not a pass" (DOCTRINE #1) — and the failure must be told
// apart from a code failure where the nightly's verdict is read. This module
// is that contract: the spec raises the failure with one of these messages
// as its FIRST line, and scripts/ops/e2e-summary.js (the Summarise step of
// .gluecron/workflows/e2e.yml) matches the first line of every failure
// against the list and prints the match as NOT CHECKED, with the fix.
//
//   website/e2e/admin-tokens.spec.ts   — raises COLOUR_EMOJI_NOT_CHECKED
//   scripts/ops/e2e-summary.js         — reads HOST_GAPS
//
// Why (measured): nightly run 2 on the Gluecron runner (id 52e7fc3e,
// subset=system, 2026-10-24) failed admin-tokens.spec.ts:341 GLYPH CONTROL
// PAIR on all three `pixels warm` assertions while the same test passed
// 14/14 on two developer boxes. The runner image has no colour emoji font,
// so ❌ 🧠 ⚠️ paint as monochrome fallback and the pixel check sees no
// colour — and on that host the walk could not have seen a REAL colour
// emoji breach either, so its six green walks were fake passes.
//
// CommonJS, no dependencies: required by the summariser from the workflow
// and imported by the spec through Playwright's transform.

/**
 * The spec's message when the host has no colour emoji font. The exact
 * first line of the failure; `HOST_GAPS` matches on it with startsWith.
 */
const COLOUR_EMOJI_NOT_CHECKED =
  'no colour emoji font on this host: glyph pixel checks cannot see colour — cannot tell is not a pass';

/**
 * Every host gap a spec can report. `key` is the not-checked.txt area (the
 * workflow's lines are `chromium:`, `build:`, `server:`, `playwright:`,
 * `results:`); `message` is the failure's first line; `fix` is what the
 * runner needs.
 * @type {ReadonlyArray<{key: string, message: string, fix: string}>}
 */
const HOST_GAPS = Object.freeze([
  Object.freeze({
    key: 'fonts',
    message: COLOUR_EMOJI_NOT_CHECKED,
    fix: 'install a colour emoji font on the runner image (fonts-noto-color-emoji) and re-run',
  }),
]);

module.exports = { COLOUR_EMOJI_NOT_CHECKED, HOST_GAPS };
