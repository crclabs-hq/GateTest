---
name: design-system
description: Enforce DESIGN.md tokens, composition rules, and register sign-off on UI diffs under website/app/. Use on any .tsx component, page, or admin view change; never edit .css files directly.
---

# design-system

The visual constitution lives in `DESIGN.md`. This skill is the check order; it does not copy the rules.

## Steps

1. Read `DESIGN.md` before designing or reviewing any component under `website/app/components/v2` or any customer/admin page.
2. Check token hygiene: every colour, gradient, shadow, radius, and type value must come from the surface's token module, never a raw hex/rgb literal or proportional-font price.
3. Respect the Zero-Touch Zone: never edit, modify, or overwrite CSS stylesheets (.css) directly without explicit Owner authorization.
4. Keep customer and admin IA distinct: unique per-page composition and imagery on customer pages, dense ruled rows with slide-over drawers and explicit confirmation on admin state changes.
5. Verify registration in `website/app/data/design-register.json` so every page carries its approved frame and screenshot entries.
6. Run `tests/no-hardcoded-color-literals.test.js` and `tests/design-register.test.js` in the foreground.
7. Report each check as clean, found, or `NOT CHECKED` (print `NOT CHECKED` for any visual or contrast check that could not be rendered locally).

## Traps

- Do not invent stand-in colours or duplicate imagery across pages.
- Do not loosen `tests/no-hardcoded-color-literals.test.js` or `tests/design-register.test.js` to make a diff pass.

Evals: `evals/positive.md`, `evals/negative.md`.
