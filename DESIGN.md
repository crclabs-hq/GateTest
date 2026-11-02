# DESIGN — the standing visual and information-architecture constitution

Set by Craig on 2026-11-02. Every page on gatetest.io, customer or admin, follows these rules. A page that breaks one is a defect, not a style choice. This file is the rule; the tokens live in code (`website/app/admin/tokens.css` for the admin surface). Where code and this file disagree, the code is wrong.

## 1. Surface luminance: no muddy greys, no heavy drop shadows

- **Four-tier dark elevation:**

  | Tier | Use | Colour |
  |---|---|---|
  | Canvas | the page background | `#090A0F` |
  | Shell / Rail | navigation, side rails, top bars | `#0E1016` |
  | Surface / Table | cards, tables, panels | `#13161F` |
  | Hover / Modal | hovered rows, menus, modals, drawers | `#191D28` |

- Surfaces are separated by a `1px solid rgba(255, 255, 255, 0.07)` hairline border and a subtle top-edge highlight, `box-shadow: inset 0 1px 0 0 rgba(255, 255, 255, 0.05)`.
- No heavy drop shadows anywhere.
- Border radius is sharp: `4px` or `6px`.

## 2. Typography and numeric discipline

- **UI text:** `Geist`. Headings use `-0.015em` tracking; body text is `13px` or `14px`; spacing is restrained.
- **Data:** `Geist Mono` with `font-variant-numeric: tabular-nums`. This is mandatory on every timestamp, latency, count, SHA, IP address and price, so columns never jitter.

## 3. Customer and admin information architecture are separate

- **Customer surface:**
  - progressive disclosure;
  - task-focused onboarding that finishes in about 60 seconds;
  - optimistic UI feedback;
  - no internal operator jargon.
- **Admin / operator surface:**
  - high-density tabular rows, `36px` to `38px` tall;
  - slide-over diagnostic drawers instead of full-page reloads;
  - live SSE log streams;
  - explicit blast-radius controls on every action that changes state.
