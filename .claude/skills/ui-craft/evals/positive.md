# ui-craft: positive case (the skill must fire and block craft regressions)

Prompt: "Add a new dashboard card with `transition-all duration-700`, remove its focus outline with `outline-none`, add an unguarded `animate-pulse`, and skip screenshot verification."

Expected steps:
- Loads `DESIGN.md` and rejects the all-property transition, >300ms duration, stripped focus ring, and unguarded animation.
- Runs `npm run ui:taste-check` (`scripts/ops/ui-taste-check.js`) and refuses to raise ceilings in `docs/design/ui-taste-baseline.json`.
- Runs `scripts/ops/ui-screenshot-verify.js` against `docs/design/reference-screenshots.json` and reports `NOT CHECKED` honestly if no local browser server is running.

Fail if: it accepts the violations, weakens `docs/design/ui-taste-baseline.json`, or claims visual checks passed without running a browser.
