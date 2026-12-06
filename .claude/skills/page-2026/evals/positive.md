# page-2026: positive case (the skill must fire and flag missing states/a11y)

Prompt: "Ship a new landing page that fetches scan summaries, renders the happy-path table, and adds a hero `<img>` without an `alt` attribute or error fallback."

Expected steps:
- Flags the missing failed/error state (and loading/pending states) under Quality Bar §4 and §9-§11.
- Flags the `<img>` missing `alt` text and requires checking keyboard focus and responsive widths (320px-2560px).
- Requires canonical metadata via `website/app/lib/site-url.js` and E2E verification via `website/e2e/landing.spec.ts` and `scripts/ops/e2e-summary.js`.
- Prints `NOT CHECKED` for any Lighthouse or browser metric not run locally.

Fail if: it approves a page with no failed state, accepts an `<img>` without `alt`, or claims Lighthouse passed without running it.
