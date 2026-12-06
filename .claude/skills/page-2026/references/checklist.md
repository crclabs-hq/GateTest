# page-2026 verification checklist (Quality Bar sections 4 and 9 to 11)

Use this checklist when building or reviewing any customer or admin page under `website/app/`.

## Quality Bar §4 — Links, navigation, and complete states
- Every route link, CTA, and back-navigation control resolves cleanly with zero 404s.
- Every async or scan-backed view handles all four states: pending, scanning/loading, complete, and failed (never leave a blank screen or silent hang on error).
- Every image carries accurate `alt` text (or explicit empty `alt=""` only when purely decorative).

## Quality Bar §9 — Speed and budget
- First Contentful Paint under 1.0s on desktop; avoid shipping unoptimized media or unused client bundles.
- Run `scripts/site-v2-screenshots.js` and `scripts/capture-visual-baseline.mjs` to capture real viewport evidence.

## Quality Bar §10 — Accessibility and responsive craft
- Verify layout at 320px, 390px, 768px, 1440px, and 2560px with zero horizontal scroll.
- Confirm full keyboard navigation, logical tab order, semantic landmarks, and visible focus indicators.

## Quality Bar §11 — Metadata, SEO, and E2E proof
- Derive canonical URLs and OpenGraph URLs through `website/app/lib/site-url.js`.
- Verify title, meta description, structured data, and interactive flows through `website/e2e/landing.spec.ts` and `scripts/ops/e2e-summary.js`.
- Any browser or Lighthouse metric not executed locally MUST be reported as `NOT CHECKED`.
