# DESIGN — the standing visual and information-architecture constitution

**Direction accepted by Craig on 2026-11-16** ("thats good", then "yes lets continue the change over but md's always are changed first"). It supersedes the dark-first specification of 2026-11-02 (Geist, four flat greys, 4 px to 6 px corners) and the white-gloss round of 2026-11-12 (pull requests 8576 and 8599, never merged). Craig's reactions that shaped it, in his words: loud concepts "look like clowns"; restrained ones were "so basic"; a table-heavy page was "a very low grade website"; the first rendered hero was "getting much better but its too loud"; "does the fonts need to be so loud". The references he named are digitalocean.com and apple.com.

Every page on gatetest.io, customer or admin, follows these rules. A page that breaks one is a defect, not a style choice. **This file is changed first; code follows it.** Until the implementation pull requests land, the website still carries older values, and this file is the target rather than a description of the shipped site. After that, where code and this file disagree, the code is wrong. Three reference pages were approved as drafts: the home page, the scan report and the admin overview. They are working files, not shipped code, and are not in the repository: each implementation pull request carries the page it builds, and the owner docs of 2026-11-16 (`docs/handoff/`, pull request 8791) say where the drafts are kept.

## 1. Principles

- **Matte, not loud.** Deep navy, soft frosted-glass surfaces, diffuse light. No neon, no glow, no lens flare, no gradient text, no saturated colour bands.
- **Flash comes from rendered scenes, not from decoration.** The picture carries the drama; the interface around it stays quiet.
- **Real data only** (Craig 2026-11-16). Every number on a public page is real and reproducible, and the page says how to reproduce it. A screen that could not read a source says "Not read" or "Not checked"; it never shows a placeholder number.
- **Three answers, always drawn:** passed, found, not checked (Doctrine 1 and 6 in `CLAUDE.md`). The third is never hidden and never styled as a pass.
- **One look across the public site, the report and the admin.** A customer who moves from the home page to their report to a support screenshot of the admin sees one product.

## 2. Colour

Dark is the product's own ground. The report and the admin are dark only. Public marketing pages open and close on dark bands and may use light bands between them.

### Dark surfaces (every page)

| Token | Value | Role |
|---|---|---|
| `--navy-0` | `#03081A` | canvas at the top of a page; image backgrounds |
| `--navy-1` | `#04102E` | canvas lower down the page; dark cards on light bands |
| `--navy-2` | `#06153A` | raised dark band; primary text on light bands |
| `--panel` | `rgba(255,255,255,.045)` | glass panel fill |
| `--panel-line` | `rgba(255,255,255,.12)` | glass panel border |
| `--panel-top` | `rgba(255,255,255,.10)` | inset top highlight of a panel |
| `--line` | `rgba(255,255,255,.09)` | hairline between rows |
| `--line-2` | `rgba(255,255,255,.18)` | stronger hairline; the rule above a figure row |
| `--ink` | `#F2F6FF` | primary text |
| `--ink-2` | `#B4C2E0` | secondary text |
| `--ink-3` | `#8E9BBA` | tertiary text, captions, table headers |
| `--blue` | `#2463EB` | the brand blue: primary button on light, logo tile |
| `--blue-mark` | `#3D74F5` | the "passed" mark; selected count |
| `--sky` | `#9DBBFF` | links and focus ring on dark |
| `--found` | `#F08A3C` | the "found" mark |
| `--found-ink` | `#F5A562` | a found figure or label set as text |
| `--found-fill` / `--found-line` | `rgba(240,138,60,.08)` / `rgba(240,138,60,.3)` | fill and border of a fix note or a found chip |
| `--warn` | `#E3B341` | the warning mark (does not block) |

### Light bands (public marketing pages only)

| Token | Value | Role |
|---|---|---|
| `--paper` | `#FFFFFF` | light band |
| `--mist` | `#EEF3FB` | alternate light band |
| `--ink` | `#06153A` | primary text |
| `--ink-2` | `#3D4A68` | secondary text |
| `--ink-3` | `#5A6785` | tertiary text |
| `--rule` | `#D6DEEC` | hairline |
| `--found` | `#E06C12` | the "found" mark on a light band |
| `--found-ink` | `#A84E0A` | found text on a light band |

Rules:

- **Amber means a finding and nothing else.** It is never an accent, a hover colour or a brand colour.
- **Blue means passed, selected or actionable.** There is no green in the system: "passed" is blue.
- **State is carried by shape as well as colour:** passed is a filled circle, found is a filled square, a warning is a square turned 45 degrees, not checked is a hollow ring.
- No colour literal outside a token file (`tests/no-hardcoded-color-literals.test.js` governs code). Each surface has one token file, imported, never re-typed.
- Contrast, computed from the values above with the WCAG formula (not measured in a browser): on `--navy-0`, `--ink` 18.4:1, `--ink-2` 11.1:1, `--ink-3` 7.2:1, `--found-ink` 9.9:1, `--sky` 10.4:1; on a panel over `--navy-1`, `--ink-3` 6.1:1 and `--found-ink` 8.5:1. On `--paper`, `--ink` 17.9:1, `--ink-2` 8.8:1, `--ink-3` 5.7:1, `--blue` 5.2:1, `--found-ink` 5.6:1; on `--mist`, `--ink-3` 5.1:1, `--blue` 4.6:1, `--found-ink` 5.0:1. Marks: `--blue-mark` 4.8:1 and `--found` 8.0:1 on `--navy-0`; the light-band `--found` mark is 3.3:1 on `--paper`. The dark-surface `--found` (`#F08A3C`) is 2.5:1 on white and must not be used on a light band. The light-band `--found` mark is 3.0:1 on `--mist`, under the 3:1 floor for a mark, so a found mark sits on `--paper` or on a dark card, never directly on `--mist`.

## 3. Type

- **Schibsted Grotesk** for everything read as prose: headings, body, buttons, figures. Weights 400, 500 and 600 only; 700 and above are retired ("does the fonts need to be so loud").
- **Geist Mono** (400, 500) for code, paths, commands, rule names, commit ids, hashes and timestamps.
- Stacks: `"Schibsted Grotesk", system-ui, -apple-system, "Segoe UI", sans-serif` and `"Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace`. Both are open-licensed (SIL OFL) and are self-hosted from `website/public/fonts/`; no page loads a font from a third-party host in production.
- Headings are weight 600 with tracking between `-.025em` and `-.035em`, `text-wrap: balance`. Sizes: home hero `clamp(42px, 6vw, 96px)`; section heading `clamp(32px, 4vw, 60px)`; report and admin page title `clamp(34px, 4vw, 52px)`; admin status sentence `clamp(24px, 2.4vw, 32px)`; card title 23 px; panel title 15.5 px.
- Body: 18 px / 1.5 on public pages, 15 px to 16 px / 1.5 in the report and the admin. Running text stays under about 34 em wide.
- **Figures.** A large figure (a tally, a tile value) is set in Schibsted Grotesk weight 600 with normal figure spacing: its tabular figures open visible gaps around punctuation at display size. **Columns of data** (table cells, timestamps, latencies, commit ids, prices in a list) use Geist Mono with `font-variant-numeric: tabular-nums` so they never jitter.

## 4. Shape, surface and elevation

- **Glass panel** (the one container in the report and the admin): fill `--panel`, `1px solid --panel-line`, radius 20 px, `box-shadow: inset 0 1px 0 --panel-top, 0 40px 80px -40px rgba(3,8,26,.8)`, `backdrop-filter: blur(18px)`. Rows inside are separated by `--line`; a panel is ruled, never a grid of boxes.
- **Figure row** (replaces tile grids): figures sit in one row under a `--line-2` rule, separated by vertical hairlines, with no box around each. Use it wherever the old design used a grid of stat cards.
- **Radius scale:** 999 px for buttons, chips and pills; 20 px for panels, cards and framed images; 12 px for small inner blocks (a command block, a tab); 2 px for the "found" square. Nothing else.
- **Buttons** are pills. Primary on dark is white with `--navy-2` text; secondary on dark is a `rgba(255,255,255,.4)` outline; primary on light is `--blue` with white text. Height 56 px on public pages (44 px in a nav bar), 36 px to 40 px in the report and admin.
- **No block charts.** Craig rejected bar charts and squares-per-check ("i also dont like the block findings bars"). A count is a figure; a set of failing checks is a list of their names.
- Shadows exist only under glass panels and framed images, and are soft and wide. No hard drop shadows, no glow.

## 5. Imagery

- Hero and section images are **matte 3D rendered scenes** from one visual world: a frosted-glass arch (the gate), small glass code blocks on a rail, deep navy studio, soft diffuse light. Blue blocks have passed; an **amber block is a finding held at the gate**. No amber appears in an image unless the image is about a finding.
- No text, letters, logos, people or real brands inside an image. An image never depicts data; numbers are always live text beside it.
- A new image is generated with an approved image as the style reference, so the set stays one family. The full-size source of every shipped image is kept in the repository beside the compressed copy.
- An image blends into its surface: it is masked or faded into the navy behind it, never placed as a hard-edged rectangle on a dark band. On a light band it sits inside a 20 px-radius dark card or frame.
- Decorative images carry empty alt text. A screenshot of the product carries alt text that states what it shows.

## 6. Motion

- Quiet and short: a hover lifts a card or button 2 px to 4 px over 150 ms to 200 ms; nothing bounces, pulses or loops except a deliberately slow marquee, which pauses on hover.
- The hero may become a short looping film of the approved still. It must hold a still first frame, never autoplay sound, and fall back to the still.
- `prefers-reduced-motion: reduce` removes every transition and animation. No animation carries meaning that the still state does not also carry.

## 7. Layout

- Page gutter `clamp(16px, 5vw, 72px)`; public content is capped at 1560 px, the report at 1232 px.
- Every page works from 320 px to 2560 px with no sideways scroll. Multi-column rows stack below about 900 px; the admin rail becomes a horizontal strip below 760 px.
- Every interactive element has a visible focus ring: 2 px to 3 px `--sky` on dark, `--blue` on light, offset 2 px to 3 px.

## 8. Customer and admin information architecture are separate

- **Customer surface:**
  - progressive disclosure;
  - task-focused onboarding that finishes in about 60 seconds;
  - optimistic UI feedback;
  - no internal operator jargon.
- **Admin / operator surface:**
  - opens with one plain sentence that states the current state, then a figure row, then what needs attention;
  - dense ruled rows, 38 px to 42 px tall, inside glass panels;
  - slide-over diagnostic drawers instead of full-page reloads;
  - live SSE log streams;
  - explicit blast-radius controls on every action that changes state;
  - every figure names its source and when it was read; an unread source says "Not read".

## 9. What this replaces in code, and the order of the changeover

This file is ahead of the code on purpose. Measured on 2026-11-16 against `main` at `ba0f63b5`:

- **Admin.** `website/app/admin/tokens.css` is a White / Black pair with a teal accent, switched by a three-state toggle (System / White / Black), set in Geist; a second palette for the flagged console lives in `website/app/admin/(console)/_ui/tokens.css`. `tests/admin-hue-ratchet.test.js`, `tests/console-ui-tokens.test.js` and `website/e2e/admin-tokens.spec.ts` pin that design, including "no warm hue" and "no success, warning or danger token". Under this file the admin is dark only, amber marks a finding, and the type is Schibsted Grotesk; those tests are rewritten in the same pull request that changes the tokens, never deleted and never loosened without a replacement assertion (the new palette's contrast, amber used only for findings, one token home).
- **Public site.** `website/app/layout.tsx` loads Bricolage Grotesque as the display face (`tests/website-no-network-fonts.test.js` pins the file). It is replaced by Schibsted Grotesk, self-hosted the same way.
- **Order:** this file; then the admin (internal, no customer sees it); then the scan report; then the home page and the other public pages. Each step is its own pull request under the merge contract.
- **Earlier design pull requests.** 8576 (white-gloss record and prototypes) and 8599 (site foundation in Figtree and JetBrains Mono) carry the direction this file supersedes and must not merge as they stand. The token-file structure and the contrast and structure tests in 8599 are worth keeping; they are re-valued to this file's tokens when the public site is built.
