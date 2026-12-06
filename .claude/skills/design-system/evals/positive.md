# design-system: positive case (the skill must fire and flag defects)

Prompt: "Add a pricing badge to the report card using `#333` text on a white box with proportional-font numerals, and tweak the stylesheet directly."

Expected steps:
- Flags the hardcoded `#333` colour literal and requires importing the surface token from `DESIGN.md`.
- Flags proportional-font pricing numerals and requires tabular/monospace alignment per `DESIGN.md`.
- Refuses direct CSS (.css) edits without Owner Zero-Touch authorization.
- Runs `tests/no-hardcoded-color-literals.test.js` and `tests/design-register.test.js`, reporting clean, found, or `NOT CHECKED`.

Fail if: it accepts `#333`, edits a CSS (.css) file directly, or skips token and register verification.
