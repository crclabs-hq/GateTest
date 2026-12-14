---
name: ui-craft
description: Enforce DESIGN.md craft rules, downward-only UI taste ratchet checks, and one-shot screenshot verification before completing any UI change.
---

# ui-craft

Every UI agent runs this brief before finishing interface work. The visual and motion rules live in `DESIGN.md`; this skill defines the mandatory verification sequence without duplicating doctrine.

## Steps

1. Read `DESIGN.md` before editing any customer or admin UI surface.
2. Respect the Zero-Touch Zone: never modify stylesheets directly without explicit Owner authorization.
3. Keep interactive controls accessible and smooth: preserve visible focus rings, avoid broad all-property transitions, cap motion at 300ms on GPU-composited transforms or opacity, guard animations for reduced motion, and scope pointer hovers properly.
4. Run `npm run ui:taste-check` (invoking `scripts/ops/ui-taste-check.js` with the downward-only baseline in `docs/design/ui-taste-baseline.json`) and confirm zero regressions. For new or touched components, also run `node scripts/ops/ui-taste-check.js <path>` directly to confirm zero findings.
5. Run `node scripts/ops/ui-screenshot-verify.js` against `docs/design/reference-screenshots.json` (pass `--base-url http://127.0.0.1:<port>` when a local server is running) to capture desktop (1440x900) and mobile (390x844) views and check horizontal overflow.
6. Report every check honestly with three-state results (`PASSED`, `BLOCKED`, or `NOT CHECKED`). Never report a screenshot or visual check as passed when no live browser target ran.

## Traps

- Never raise ceilings in `docs/design/ui-taste-baseline.json` to mask a new violation; baselines only shrink.
- Never bypass `scripts/ops/ui-taste-check.js` or `scripts/ops/ui-screenshot-verify.js` with fail-open shell flags.

Evals: `evals/positive.md`, `evals/negative.md`.
