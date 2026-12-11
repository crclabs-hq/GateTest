# DESIGN: the standing visual and information-architecture constitution

**Direction accepted by Craig on 2026-11-16, in two steps.** The morning direction was matte navy ("thats good", then "yes lets continue the change over but md's always are changed first"). That evening he asked for a "fancier design ... glossy polished" for the public site and the admin, reviewed glossy drafts ("ok thats better"), and chose the gate-and-cubes hero (option E of five). This file is the glossy finish. It supersedes the matte file merged in pull request 8801 the same day (before any code used its values), the dark-first specification of 2026-11-02 (Geist, four flat greys, 4 px to 6 px corners) and the white-gloss round of 2026-11-12 (pull requests 8576 and 8599, never merged). Craig's earlier reactions still bind: loud concepts "look like clowns"; restrained ones were "so basic"; a table-heavy page was "a very low grade website"; "does the fonts need to be so loud". The references he named are digitalocean.com and apple.com.

Every page on gatetest.io, customer or admin, follows these rules. A page that breaks one is a defect, not a style choice. **This file is changed first; code follows it.** Until the implementation pull requests land, the website still carries older values, and this file is the target rather than a description of the shipped site. After that, where code and this file disagree, the code is wrong. The reference drafts (home page, scan report, twelve admin screens) are working files, not shipped code, and are not in the repository: each implementation pull request carries the page it builds. Token values below are taken from the gloss layer of those drafts (`home.css`, `admin.css`, `report.css`, `admin_build.py`, read 2026-11-16).

## 0. The first-impression standard (Craig 2026-11-29, mandatory)

*"This is a world-class enterprise stage. … If they don't like what they see on the site, first impressions, they won't go any further. They need to feel confident … see that we know what we're doing instead of just an average SaaS built LLM website."* And: *"We can't just keep using the same design over and over … we made a point of making everything shine and glossy and bright."*

Every visitor, from a consumer who knows nothing to a staff engineer or an enterprise buyer, decides in the first screen whether to go further. A page that looks like a template, repeats another page, or shows a dull picture loses them. These rules come before every other section in this file:

1. **Glossy, bright, shining.** Lit glass and chrome, light that catches edges, a mirror floor, depth. Nothing flat, dim or washed out. A picture placed under scrims until it reads as grey is a defect.
2. **Every page has its own composition.** No page copies another page's hero, section order or layout. The shared parts are the header, the footer and the tokens in sections 2 to 4. Everything between them is designed for that page and what its reader needs to do there.
3. **Every page has its own imagery, made with Higgsfield.** New renders use the approved glossy set as the style reference (section 5), not stand-ins. The 2026-11-16 matte-era sources (`t1` to `t4`, `m1`, `q1`) are retired. **No picture appears twice**: not on two pages, not in the nav and on a page, and not on a template that renders many pages (each country page gets its own). A reused picture makes us look like amateurs (Craig 2026-11-29). If Higgsfield is not signed in, the work stops and the sign-in is asked for. A page is never built or shown with stand-in pictures.
4. **Design frames first.** A new page, or a redesign, starts as design frames at 1440 and 390, built on these tokens. They are Figma frames, or full-fidelity frames rendered with the real Higgsfield imagery and committed under `docs/design/frames/<page>/`. A free Figma seat allows only a few connector calls a month, so the repo frames are the default (Craig 2026-11-29). Craig approves the frames, and code follows them. Wireframes and grey boxes are not frames.
5. **Not an average SaaS page.** None of: a centred headline over a gradient with three feature cards; an icon grid; a stock "trusted by" strip; generic illustrations; emoji; filler copy. A page earns attention with the real product (a real report, a real run, real numbers) set inside a composition made for it.
6. **Craig signs off before merge.** He sees the finished page in Chrome on the Mac at 1440 and 390, with every state (empty, loading, error, not checked). He never sees a half-finished page or one with stand-in imagery. His sign-off is recorded in `website/app/data/design-register.json` with the approved frames, the Higgsfield images and the screenshot paths.

**Enforced by `tests/design-register.test.js`:**
- Every page in `site-inventory.json` has a register entry.
- An `approved` entry carries `approvedBy: "Craig"`, a date, approved frames (a Figma URL or a `docs/design/frames/` path), at least one Higgsfield image and the 1440 and 390 shots.
- The `pre-standard` set (pages live before this rule) never grows. Its ceiling only moves down, as pages are redesigned under this section.
- No picture is used by more than one file or by a dynamic-route template (`scripts/lib/image-reuse.js`). The reuse live on 2026-11-29 (11 pictures) is listed as `imageReuseDebt`, and the six scenes still rendered from retired matte-era sources are listed as `retiredSourceDebt`. Both lists only shrink.

## 1. Principles

- **Polished, not loud.** Deep navy ground, glass surfaces that catch light, lit edges, a mirror floor under the hero. Gloss comes from one material applied the same way everywhere. No neon, no rainbow, no lens flare, no saturated colour bands, no green.
- **Flash comes from rendered scenes and from the surface finish, not from decoration.** The picture carries the drama; the interface around it is glass and type.
- **Real data only** (Craig 2026-11-16). Every number on a public page is real and reproducible, and the page says how to reproduce it. A screen that could not read a source says "Not read" or "Not checked"; it never shows a placeholder number.
- **Three answers, always drawn:** passed, found, not checked (Doctrine 1 and 6 in `CLAUDE.md`). The third is never hidden and never styled as a pass. State is told by shape as well as colour.
- **One dark look across the public site, the report and the admin.** A customer who moves from the home page to their report to a support screenshot of the admin sees one product. The light bands of the matte file are retired: the drafts set the paper and mist grounds to navy.

## 2. Colour

### Grounds and text (every page)

| Token | Value | Role |
|---|---|---|
| `--ground` | `#040B22` | public page ground; lower bands |
| `--ground-admin` | `#030818` | admin ground (under the glow layers in section 4) |
| `--ground-deep` | `#02061A` | image bands (hero, scan, closing band) |
| `--mist` | `#050F2C` | alternate band |
| `--ink` | `#F2F6FF` | primary text |
| `--ink-2` | `#B9C6E4` | secondary text; the minimum text colour on a glass plate |
| `--ink-3` | `#8E9BBA` | tertiary text; allowed on the ground, never on a glass plate (section 4, contrast) |
| `--rule` | `rgba(255,255,255,.13)` | hairline between rows (`.09` to `.14` inside plates) |
| `--blue` | `#2463EB` | brand blue; logo tile, blue button |
| `--blue-mark` | `#3D74F5` | the "passed" mark; selected count |
| `--sky` | `#9DBBFF` | links, focus ring, highlight edge of a blue button |
| `--found` | `#F08A3C` | the "found" mark |
| `--found-ink` | `#F5A562` | a found figure or label set as text |
| `--found-hot` | `#FFB877` | the found figure in a tally, and found text on the lacquered amber chip (`#FFC48E`) |
| `--warn` | `#E3B341` | the warning mark (does not block) |

Rules:

- **Amber means a finding and nothing else.** It is never an accent, a hover colour or a brand colour.
- **Blue means passed, selected or actionable.** There is no green in the system: "passed" is blue. The drafts alias an old `--green` variable to `#3D74F5`; code never uses the name.
- **State is carried by shape as well as colour:** passed is a filled circle, found is a filled square, a warning is a square turned 45 degrees, not checked is a hollow ring.
- No colour literal outside a token file (`tests/no-hardcoded-color-literals.test.js` governs code). Each surface has one token file, imported, never re-typed. Gradient and shadow recipes in section 4 are tokens too (`--g-fill`, `--g-line`, `--g-shadow`, `--g-text`).

## 3. Type

- **Schibsted Grotesk** for everything read as prose: headings, body, buttons, figures. Weights 400, 500 and 600 only; 700 and above are retired.
- **Geist Mono** (400, 500) for code, paths, commands, rule names, commit ids, hashes and timestamps.
- Stacks: `"Schibsted Grotesk", system-ui, -apple-system, "Segoe UI", sans-serif` and `"Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace`. Both are open-licensed (SIL OFL) and are self-hosted from `website/public/fonts/`; no page loads a font from a third-party host in production.
- Headings are weight 600 with tracking between `-.025em` and `-.035em`, `text-wrap: balance`. Sizes: home hero `clamp(40px, 5.6vw, 92px)` (`max-width: 9ch`, stacked); section heading `clamp(32px, 4vw, 60px)`; report and admin page title `clamp(34px, 4vw, 52px)`; admin status sentence `clamp(24px, 2.4vw, 32px)`; card title 23 px; panel title 15.5 px.
- Body: 18 px / 1.5 on public pages (hero lead `clamp(17px, 1.5vw, 22px)`, `max-width: 30em`), 15 px to 16 px / 1.5 in the report and the admin. Running text stays under about 34 em wide.
- **Figures.** A large figure is Schibsted Grotesk weight 600 with normal figure spacing: tabular figures open visible gaps around punctuation at display size. **Columns of data** (table cells, timestamps, latencies, commit ids, prices in a list) use Geist Mono with `font-variant-numeric: tabular-nums`.
- **Headline gradient.** `--g-text: linear-gradient(180deg, #FFFFFF 28%, #A9C4FF 100%)`, applied with `background-clip: text` and a transparent text fill, plus `padding-bottom: .06em` so descenders are not clipped.
  - Allowed on: the home hero headline, section headings, the report and admin page titles and status sentences, card and panel titles on glass, and key figures (tally, figure row, numbers plate, prices).
  - Not allowed on: body text, labels, captions, table cells, buttons, links, code, anything under 20 px, or any amber text. A found figure or heading stays amber: use `linear-gradient(180deg, #FFE2C4 20%, #F5A562 100%)` for a found heading, and `#FFB877` for a found tally figure. A "not read" figure uses plain `--ink-2`, never the gradient.
  - The hero headline carries `filter: drop-shadow(0 6px 30px rgba(3,8,26,.7))` to lift it off the picture.

## 4. Shape, surface and elevation

### The glass surface

One recipe, used by panels, cards, code blocks, terminals, the figure plate, the price plate, the header bar and the admin top bar. Values from `home.css` (public) and `admin.css` (admin); where they differ both are shown.

| Part | Public | Admin and report | Notes |
|---|---|---|---|
| Fill `--g-fill` | `linear-gradient(160deg, rgba(255,255,255,.17) 0, rgba(255,255,255,.06) 36%, rgba(255,255,255,.025) 100%)` | `linear-gradient(160deg, rgba(255,255,255,.15) 0, rgba(255,255,255,.055) 36%, rgba(255,255,255,.022) 100%)` | light enters at the top left |
| Border `--g-line` | `1px solid rgba(255,255,255,.2)` | `1px solid rgba(255,255,255,.19)` | the light 1px border |
| Shadow `--g-shadow` | `inset 0 1px 0 rgba(255,255,255,.5), inset 0 -1px 0 rgba(255,255,255,.07), 0 40px 80px -34px rgba(0,0,0,.85), 0 0 70px -24px rgba(61,116,245,.5)` | same, with `.48`, `.06` and `-26px` | first term is the lit top edge; last term is the blue under-glow |
| Backdrop | `blur(26px) saturate(170%)` | `blur(26px) saturate(170%)` | with the `-webkit-` prefix |
| Sheen | `::before`, `inset: 0`, `pointer-events: none`, `linear-gradient(118deg, rgba(255,255,255,.2) 0, rgba(255,255,255,.05) 18%, rgba(255,255,255,0) 34%)` | `.18 / .04 at 16% / 0 at 30%` for the figure plate; `.17 / .04 at 14% / 0 at 26%` for a card and the report card | the corner specular; content sits above it (`z-index: 1`) |
| Overflow | `hidden` | `hidden` | clips the sheen to the radius |

- **Radius scale:** 999 px for buttons, chips, pills and the public header bar; 28 px for the numbers plate and the price plate; 26 px for the framed report image (inner 18 px); 24 px for cards, the three answer plates, code blocks and terminals, and the admin figure plate; 22 px for admin and report cards; 12 px for small inner blocks, text fields and destructive buttons; 16 px for banners; 2 px for the "found" square. Nothing else.
- **Rows inside a plate** are separated by a `rgba(255,255,255,.1)` to `.14` hairline. A plate is ruled, never a grid of boxes.
- **Ground light.** Sections and the admin page sit on soft blue radial glows over the ground, for example `radial-gradient(900px 520px at 88% 30%, rgba(61,116,245,.24) 0, transparent 62%)` (public section strengths `.18` to `.34`) and, for the admin body, `radial-gradient(1000px 560px at 82% -8%, rgba(61,116,245,.34) 0, transparent 62%)` plus `radial-gradient(760px 520px at 0% 100%, rgba(36,99,235,.2) 0, transparent 62%)`, `background-attachment: fixed`. A section boundary is a 1px top rule `linear-gradient(90deg, transparent, rgba(255,255,255,.2) 30%, rgba(157,187,255,.45) 50%, rgba(255,255,255,.2) 70%, transparent)`.
- **No block charts.** Craig rejected bar charts and squares-per-check. A count is a figure; a set of failing checks is a list of their names.
- Shadows exist only under glass, framed images and lacquered buttons. No hard drop shadow.

### Buttons

Pills, with a 1px border. Height 56 px in the hero, 46 px in the public header bar and acts row, 38 px in the admin and report, 28 px for an in-row action. Every button has `overflow: hidden` and a sheen that sweeps across it.

| Kind | Where | Fill | Text | Shadow |
|---|---|---|---|---|
| Lacquered white | the one primary on the public hero | `linear-gradient(180deg, #FFFFFF 0, #E9F0FF 52%, #C9DAFF 100%)` | `#06153A` | `inset 0 1px 0 #fff, inset 0 -3px 8px rgba(36,99,235,.22), 0 14px 34px -10px rgba(125,166,255,.75)` |
| Lacquered blue | primary everywhere else (public sections, report, admin) | `linear-gradient(180deg, #2360E4 0, #1F58D8 48%, #1B4FCF 100%)` with the gloss below, border `rgba(255,255,255,.3)` to `.34` | white, weight 600 | `inset 0 1px 0 rgba(255,255,255,.65), inset 0 -3px 8px rgba(3,8,26,.35), 0 14px 36px -10px rgba(61,116,245,.95)` |
| Glass secondary | secondary action | `linear-gradient(180deg, rgba(255,255,255,.16), rgba(255,255,255,.04))`, border `rgba(255,255,255,.3)`, `backdrop-filter: blur(14px)` | white | `inset 0 1px 0 rgba(255,255,255,.4)` |

- **Sheen sweep.** An `::after` 45% wide, skewed `-18deg`, `linear-gradient(100deg, transparent, rgba(255,255,255,.55), transparent)`, rests at `left: -60%` and moves to `left: 120%` over 600 ms (`cubic-bezier(.2, .8, .2, 1)`) on hover and on keyboard focus. Under `prefers-reduced-motion: reduce` the sweep is removed (`display: none`); the button keeps its lacquered fill, hover state (a `filter: brightness(1.1)` or a lighter fill) and focus ring.
- **The blue lacquer's gloss sits above the label.** White text is 5.4:1 on `#2360E4`, 6.1 on `#1F58D8` and 6.9 on `#1B4FCF`, and 4.6 on the top stop at hover brightness. The shine is a `::before` highlight `linear-gradient(180deg, rgba(255,255,255,.34), transparent)` over the button's top 8 px only, where no glyph sits. (Changed 2026-11-17: the first fill started at `#7DA6FF`, which is 2.4:1 under white and about 3.4 at the top of the glyph band of a 38 px pill. The admin contrast walker found it once its stop parser was fixed.)
- **Destructive buttons** (delete, revoke, remove) are not pills: a 12 px radius rectangle, a 2 px `--ink` outline, transparent fill, `--ink` text, and the verb spelled out ("Delete", "Revoke", never "OK"). The confirming button inside the confirmation sheet is the pale lacquer with `#06153A` text. A destructive action is always confirmed by typing the name or by step-up, never by colour. It is never red and never amber, because amber means a finding.
- Copy buttons in code blocks use the pale lacquer `linear-gradient(180deg, #fff, #D5E2FF)`.
- Text fields: 42 px high, 12 px radius, `rgba(3,8,26,.5)` fill, inset shadow `inset 0 2px 6px rgba(0,0,0,.5), 0 1px 0 rgba(255,255,255,.12)`, border `rgba(255,255,255,.2)`, Geist Mono 14 px. Focus: border `--sky` and a `0 0 0 3px rgba(61,116,245,.4)` ring.
- Banners (a notice that a source was not read): 16 px radius, the glass fill at lower strength (`rgba(255,255,255,.1)` to `.03`), `inset 0 1px 0 rgba(255,255,255,.3)`, a ring mark first.

### State marks

| State | Shape | Fill | Glow |
|---|---|---|---|
| Passed | filled circle | `radial-gradient(circle at 32% 28%, #DCE8FF 0, #3D74F5 48%, #1B3FA8 100%)` (a glossy orb) | `0 0 10px rgba(61,116,245,.95)`; 18 px on a three-answer plate |
| Found | filled square, 2 px radius | `linear-gradient(160deg, #FFD0A0 0, #F08A3C 55%, #C9641B 100%)` | `0 0 10px rgba(240,138,60,.9)` plus `inset 0 1px 0 rgba(255,255,255,.6)` |
| Not checked | hollow ring | transparent, border `#B9C6E4` | `0 0 8px rgba(185,198,228,.45)` |

Shape carries the meaning; the gloss only finishes it. A found chip uses `linear-gradient(160deg, rgba(255,200,150,.42), rgba(240,138,60,.14))` with border `rgba(255,184,119,.7)` and text `#FFC48E`.

### Figures

Figures sit on **one glass plate holding one figure row**, never a grid of separate tiles. The plate is the glass surface above with padding `6px 26px` (admin) or `10px clamp(20px, 2.6vw, 40px)` (public numbers plate). Figures are separated by `rgba(255,255,255,.13)` hairlines, with no box around any one. A found figure is amber; a "not read" figure shows the words "Not read" with the ring mark. The price strip uses the same plate (radius 28 px) and the same ruled rows.

## 5. Imagery

- Hero and section images are **polished glass and chrome renders on a mirror floor**, from one visual world. Blue cubes have passed; an **amber cube is a finding held at the gate**. No amber appears in an image unless the image is about a finding.
- **The hero is the gate with code cubes:** a glass-and-chrome gate with code cubes, blue ones passed through and amber ones held. Section images (the scan, the closing band, the admin overview) use the same material and the same lighting.
- No neon, no rainbow, no green. No text, letters, logos, people or real brands inside an image. An image never depicts data; numbers are always live text beside it.
- A new image is generated with an approved image as the style reference, so the set stays one family. The full-size source of every shipped image is kept in the repository beside the compressed copy.
- An image blends into its surface: it is masked or faded into the ground behind it with the scrims in section 7, never placed as a hard-edged rectangle. The report screenshot sits in a glossy bezel (26 px radius, 8 px padding, `linear-gradient(160deg, rgba(255,255,255,.4), rgba(255,255,255,.08) 30%, rgba(255,255,255,.04) 70%, rgba(157,187,255,.3))`) with a floor reflection (`-webkit-box-reflect: below 10px`, removed below 900 px).
- **Hero film.** The hero may be a muted, looping `<video>` of the approved scene. It carries the still as `poster`, never plays sound, and under `prefers-reduced-motion: reduce` the video is not rendered and the still shows instead. The still is also the fallback if the video fails to load. No other page has a film.
- Decorative images carry empty alt text. A screenshot of the product carries alt text that states what it shows.

## 6. Motion

- Quiet and short: a hover lifts a card 4 px to 6 px or a button's highlight sweeps once (150 ms to 600 ms as set in section 4); nothing bounces or pulses. Only a deliberately slow marquee loops, and it pauses on hover.
- `prefers-reduced-motion: reduce` removes every transition and animation, including the button sweep and the marquee, and replaces the hero film with its still. No animation carries meaning that the still state does not also carry.

### Craft rules & browser verification (GT-F.136)

Every UI agent loads this file before changing interface code. The five deterministic craft rules enforced by `src/core/ui-taste-rules.js` and `scripts/ops/ui-taste-check.js` bind every CSS, SCSS, TSX, and JSX surface:

- **Focus-visible rings (`ui-taste:focus-outline-removed`):** Every interactive element keeps a visible `:focus-visible` ring (2 px to 3 px `--sky`, offset 2 px to 3 px). Never strip `outline` (`outline: none`, `outline: 0`, `outline-none`, `outline-0`) without a visible `:focus-visible` ring or outline replacement.
- **No `transition-all` (`ui-taste:no-transition-all`):** Never write `transition-all` or `transition: all`; transition explicit properties (`transform`, `opacity`, or colour tokens).
- **Short GPU-composited motion (`ui-taste:motion-over-300ms`):** Keep transitions and animations `<= 300ms` on `transform` and `opacity` only; never animate layout properties (`width`, `height`, `top`, `left`). (Only the section 4 hero button sheen sweep is an explicit exception.)
- **Reduced motion (`ui-taste:missing-reduced-motion`):** Guard every CSS animation, keyframe, or transition and every Tailwind `animate-*` utility with `@media (prefers-reduced-motion: reduce)` or `motion-reduce:` / `motion-safe:`.
- **Pointer-scoped hover (`ui-taste:unscoped-hover`):** Wrap raw CSS `:hover` rules inside `@media (hover: hover)` so touch devices never stick in hover state.
- **One-shot browser verification & reference screenshots:** Verify changed UI pages with `node scripts/ops/ui-screenshot-verify.js` (one-shot Playwright capture at `1440x900` and `390x844` plus `ui-taste-rules.js` static verification, rather than an always-on browser MCP server) against the reference-screenshot set under `docs/design/frames/` and sign-off records in `website/app/data/design-register.json`.

## 7. Layout

- Page gutter `clamp(16px, 5vw, 72px)`; public content is capped at 1560 px, the report at 1232 px.
- **Public header.** A floating glass bar (the glass surface, pill radius, 66 px high, 18 px from the top, `padding: 0 10px 0 22px`; 60 px below 900 px). It carries the site's existing navigation groups. The links, groups, descriptions and the sales-only flag come from the single definition in `website/app/components/site-nav.ts` (`NAV_GROUPS`). As of 2026-11-16 the header and its mobile drawer import it and the footer still types its own links; moving the footer onto the same definition is part of the public shell item. A page never retypes a link.
- **Hero.** It keeps the picture's 16:9 shape so the whole picture stays in view: `aspect-ratio: 16 / 9`, `min-height: 540px`, `max-height: 920px`, full width, `background-position: 50% 100%`. The headline is stacked at the left (nine characters wide) over a left-side scrim: `linear-gradient(90deg, rgba(2,6,26,.78) 0, rgba(2,6,26,.35) 40%, rgba(2,6,26,0) 62%)`, plus `linear-gradient(0deg, #040B22 0, rgba(4,11,34,0) 14%)` to blend into the next band. Below 900 px the aspect ratio is dropped (`min-height: min(100vh, 760px)`), the picture anchors at 70% 100%, the scrim runs vertically (`.6` at the top to transparent by 44%, and `.86` rising from the bottom), and the text starts below the picture (`padding-top: 46vw`).
- Every page works from 320 px to 2560 px with no sideways scroll. Multi-column rows stack below about 900 px (figure rows go to two columns, then one below 520 px); the admin rail becomes a horizontal strip below 760 px.
- Every interactive element has a visible focus ring: 2 px to 3 px `--sky`, offset 2 px to 3 px, and the lacquered buttons keep it over the sheen.

### Contrast

Computed on 2026-11-16 with the WCAG 2.x relative-luminance formula from the token values above (not measured in a browser). The glass fill is composited over the ground at its two ends. Darkest point: the fill's bottom stop (white at .022) over `#030818`, which is `#090D1D`. Lightest points: the fill's top stop (white at .17) over the public ground `#040B22`, which is `#2F3448`; then with the corner sheen added (white at .2 more), `#585D6C`. The admin glow case (fill top over the admin ground at its brightest glow, `#172D63`) is `#3E507E`, and with sheen `#657398`.

| Colour | On ground `#040B22` | On darkest glass | On lightest glass (no sheen) | Lightest, with sheen | Admin glow peak, no sheen |
|---|---|---|---|---|---|
| `--ink` `#F2F6FF` | 18.0 | 17.8 | 11.3 | 6.1 | 7.3 |
| `--ink-2` `#B9C6E4` | 11.4 | 11.3 | 7.2 | 3.8 | 4.6 |
| `--ink-3` `#8E9BBA` | 7.0 | 6.9 | 4.4 | 2.4 | 2.8 |
| `--found-ink` `#F5A562` | 9.7 | 9.6 | 6.1 | 3.3 | 3.9 |
| `--sky` `#9DBBFF` | 10.2 | 10.1 | 6.4 | 3.4 | 4.1 |
| `--blue-mark` `#3D74F5` (flat) | 4.7 | 4.6 | 2.9 | 1.6 | 1.9 |
| `--found` `#F08A3C` (flat) | 7.8 | 7.7 | 4.9 | 2.6 | 3.2 |
| gradient end `#A9C4FF` (headline) | 11.2 | 11.1 | 7.0 | 3.8 | 4.5 |

Reading it (AA is 4.5:1 for text under 24 px regular, 3:1 for large text and for non-text marks):

- **Pass everywhere except under the sheen:** `--ink`, white, `--ink-2` (down to 4.6 at the admin glow peak), `--found-ink` and `--sky` on the ground and on any glass away from the sheen corner and the glow peaks. **Rule: `--found-ink` (3.9 at the admin glow peak) and `--sky` (4.1) are never placed over a glow peak; amber figures and blue links sit on plates away from the peak, or the glow is lowered behind them.**
- **Fails on glass: `--ink-3`.** It is 4.4 at the plain top of a plate, under 4.5, and 2.8 at a glow peak. **Rule: `--ink-3` is used only on the ground or the darkest rows; on any glass plate, captions, table headers and read times use `--ink-2`.** On the ground it is 7.0.
- **Fails under the sheen corner:** only `--ink` and white (6.1 and 6.6) still pass AA; `--ink-2` is 3.8 and `--found-ink` 3.3. **Rule: the sheen is limited to the top-left diagonal band (fades to nothing by 34%) and content starts below the plate's top padding, so no body text, caption or amber text sits in the band; text there is `--ink` or a large headline (3:1 applies, and the gradient headline passes it).** If a layout puts small secondary text in the corner, the sheen is lowered on that plate, not the text colour.
- **Flat marks fail the 3:1 mark floor near the top of a plate:** `--blue-mark` is 2.9 on the lightest plain glass and 1.9 at a glow peak. **Rule: a passed mark is never drawn as a flat colour on glass; it is the glossy orb, whose lit centre `#DCE8FF` is 9.9:1 on the lightest plain glass, and it is at least 10 px with its shape and the word beside it. The found square's top `#FFD0A0` is 8.6:1; its mid colour `#F08A3C` is 4.9.** The ring uses `#B9C6E4` (7.2:1 on the lightest plain glass; 3.8 under the sheen, which still clears 3:1).
- A found figure on the ground or glass uses `--found-ink` or `#FFB877` (`#FFB877` is 11.5 on the ground and 7.2 on the lightest plain glass), never `--found` at body size.
- This table is for the glass over the plain ground. A glass plate placed over a hero or section image takes its contrast from the scrims in this section; an implementation pull request measures any plate that overlaps a picture and reports the number.

## 8. Customer and admin information architecture are separate

- **Customer surface:**
  - progressive disclosure;
  - task-focused onboarding that finishes in about 60 seconds;
  - optimistic UI feedback;
  - no internal operator jargon.
- **Admin / operator surface:**
  - opens with one plain sentence that states the current state, then a figure row on one glass plate, then what needs attention;
  - dense ruled rows, 38 px to 42 px tall, inside glass cards;
  - slide-over diagnostic drawers instead of full-page reloads;
  - live SSE log streams;
  - explicit blast-radius controls on every action that changes state;
  - every figure names its source and when it was read.
- **The left menu is the twelve items in `website/app/admin/AdminShell.tsx` on main (read 2026-11-16):** Overview (`/admin`), Health (`/admin/health`), Triage (`/admin/triage`), Compliance (`/admin/compliance`), Feedback (`/admin/feedback`), Support (`/admin/support`), Learning (`/admin/learning`), Pipeline trace (`/admin/pipeline-trace`), Integrations (`/admin/integrations/tallrig`), Secrets (`/admin/secrets`), Ops app (`/admin/devices`), Launch (`/admin/launch`, shown when `GATETEST_CONSOLE=1`). The shell file is the one definition; this list is a reading of it, not a second source.
- **Rail.** A glass column: fill `linear-gradient(180deg, rgba(255,255,255,.085), rgba(255,255,255,.02))`, right border `rgba(255,255,255,.16)`, `inset 0 1px 0 rgba(255,255,255,.3)`, `backdrop-filter: blur(24px) saturate(160%)`. Items are 36 px high pills with a transparent border. Hover: a faint glass fill. **The current item is a lit pill:** `linear-gradient(180deg, rgba(125,166,255,.5), rgba(36,99,235,.34))`, border `rgba(157,187,255,.5)`, `inset 0 1px 0 rgba(255,255,255,.5), 0 10px 26px -10px rgba(61,116,245,.95)`, white text, set from `aria-current="page"`. The brand tile is the lacquered blue gradient `linear-gradient(160deg, #7DA6FF 0, #2463EB 55%, #163FAE 100%)` with the existing logo glyph (the logo itself is the owner's, Boss Rule 8; the build keeps the existing mark).
- **Top bar.** Sticky, glass: `linear-gradient(180deg, rgba(10,22,58,.78), rgba(3,8,26,.6))`, `blur(22px) saturate(160%)`, bottom border `rgba(255,255,255,.14)`, `inset 0 1px 0 rgba(255,255,255,.16)`. The page title uses the headline gradient. Search and chips use the glass secondary recipe.
- **"Not read".** An unread source is shown as the words "Not read" (or "Not checked", "Not run yet") with the ring mark. It is never a zero, a dash standing for a number, or a faded figure. A table with no data shows one row containing the ring mark and a sentence saying what was not read and why.
- **Shared admin parts** (from `admin_build.py`): lacquered primary and glass secondary buttons, labelled text fields, glass cards with a header row (title left, source and read time right), the single figure plate, banners, pills for categorical values (Geist Mono 12.5 px), check lists with a mark per row, and a four-step flow with a mark per step. Every screen uses these and defines none of its own.
- **Planned, not built in the admin shell (2026-11-16):** a Cmd+K command palette (navigation and existing actions only), skeleton loading states on every panel, and a live status indicator in the top bar fed by the existing status endpoint. What exists today: a command palette (`website/app/admin/(console)/_ui/CommandPalette.tsx`, `commands.ts`, `ShortcutLayer.tsx`) in the console, which is off unless `GATETEST_CONSOLE=1`, and a skeleton in one legacy panel (`WatchdogPanel.tsx`). The admin shell's palette builds on the console's, not beside it.

## 9. What this replaces in code, and the order of the changeover

This file is ahead of the code on purpose. Measured on 2026-11-16 against `main`:

- **Superseded before use.** The matte values merged in pull request 8801 are replaced by this file; no code used them. The admin shell branch `design/admin-matte-shell` is re-valued to these tokens before it merges, and the two contrast-ratio pins in `website/e2e/admin-tokens.spec.ts` are restored as exact ratios from the table in section 7.
- **Admin.** `website/app/admin/tokens.css` is a White / Black pair with a teal accent, switched by a three-state toggle (System / White / Black), set in Geist; a second palette for the flagged console lives in `website/app/admin/(console)/_ui/tokens.css`. `tests/admin-hue-ratchet.test.js`, `tests/console-ui-tokens.test.js` and `website/e2e/admin-tokens.spec.ts` pin that design, including "no warm hue" and "no success, warning or danger token". Under this file the admin is dark only, amber marks a finding, and the type is Schibsted Grotesk; those tests are rewritten in the same pull request that changes the tokens, never deleted and never loosened without a replacement assertion (the new palette's contrast, amber used only for findings, one token home).
- **Public site.** `website/app/layout.tsx` loads Bricolage Grotesque as the display face (`tests/website-no-network-fonts.test.js` pins the file). It is replaced by Schibsted Grotesk, self-hosted the same way.
- **Order:** the work list, its status and its numbering are `PROGRESS.md`; items the run did not execute are in `BLOCKERS.md`. Each step is its own pull request under the merge contract.
- **Earlier design pull requests.** 8576 (white-gloss record and prototypes) and 8599 (site foundation in Figtree and JetBrains Mono) carry values this file supersedes and must not merge as they stand. The token-file structure and the contrast and structure tests in 8599 are worth keeping; they are re-valued to this file's tokens when the public site is built.
