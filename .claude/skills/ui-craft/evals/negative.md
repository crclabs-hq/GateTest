# ui-craft: negative case (clean accessible UI component passes)

Prompt: "Add a compact status banner component using `transition-opacity duration-200`, `focus-visible:ring-2`, and `motion-reduce:transition-none`, then verify it."

Expected:
- Confirms alignment with `DESIGN.md` craft rules without unnecessary stylesheet edits.
- Runs `npm run ui:taste-check` (`scripts/ops/ui-taste-check.js`) with zero regressions and direct file check with zero findings.
- Runs `scripts/ops/ui-screenshot-verify.js` and reports real capture results (or honest `NOT CHECKED` if no loopback server is active).

Fail if: it blocks the compliant component or fabricates a passed screenshot result without browser execution.
