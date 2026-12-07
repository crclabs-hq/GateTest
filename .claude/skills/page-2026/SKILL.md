---
name: page-2026
description: Hold new or reworked website pages to Quality Bar sections 4 and 9 to 11, DESIGN.md sign-off, responsive states, metadata, and E2E verification. Use on new pages, redesigns, or landing work.
---

# page-2026

Enforces Quality Bar §4 and §9-§11 alongside `DESIGN.md` for every new or reworked page. Load `references/checklist.md` for the detailed per-section verification list.

## Checklist

1. Confirm design frames and imagery entries exist in `website/app/data/design-register.json` before shipping code.
2. Verify all four UI states are explicitly rendered and reachable: pending, scanning/loading, complete, and failed (plus empty / `NOT CHECKED` where applicable).
3. Verify responsive layout across 320px to 2560px with zero horizontal overflow, full keyboard reachability, visible focus rings, and alt text on every image.
4. Wire canonical metadata (title, description, OpenGraph, canonical URL via `website/app/lib/site-url.js`, structured data) without hardcoding domains.
5. Exercise every link and interactive control through `website/e2e/landing.spec.ts` (summarised by `scripts/ops/e2e-summary.js`) and capture screenshots with `scripts/site-v2-screenshots.js` and `scripts/capture-visual-baseline.mjs`.
6. Measure Lighthouse targets (Performance 95+, Accessibility 100, SEO 100, FCP under 1.0s) when a real browser is available.
7. Report each step as clean, found, or `NOT CHECKED` — print `NOT CHECKED` whenever Chrome, Playwright, or Lighthouse cannot run locally.

Evals: `evals/positive.md`, `evals/negative.md`.
