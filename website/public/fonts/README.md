# Self-hosted fonts

## Bricolage Grotesque

`bricolage-grotesque-latin-600-800.woff2` is the display face used for
headlines (`--font-display` in `website/app/layout.tsx`, applied via the
`.font-display` utility). It is self-hosted so `next build` never depends on
a live fetch to Google's font CDN (see issue #684 — a Google Fonts fetch
failure at build time froze production deploys on 22 Sep 2026).

- **Font:** Bricolage Grotesque (variable font, weight axis 200–800; only the
  600/700/800 "latin" instance is used here, matching what
  `website/app/layout.tsx` requested from `next/font/google` before this
  change: `weight: ["600", "700", "800"]`, `subsets: ["latin"]`).
- **License:** SIL Open Font License, Version 1.1 (OFL) — permits
  self-hosting, bundling, and redistribution. Full text:
  https://scripts.sil.org/OFL
- **Copyright:** Copyright 2022 The Bricolage Grotesque Project Authors
  (https://github.com/ateliertriay/bricolage)
- **Source:** downloaded from Google Fonts' CDN
  (`https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:wght@600;700;800&display=swap`,
  which resolved to a single `fonts.gstatic.com` file for the "latin" subset
  across all three requested weights — Google serves one pre-instanced
  variable-font file for that weight range, so one physical file here covers
  weights 600, 700 and 800). Upstream project:
  https://github.com/ateliertriay/bricolage. Google Fonts specimen:
  https://fonts.google.com/specimen/Bricolage+Grotesque
- **Google Fonts metadata:** designer Mathieu Triay, `license: OFL`,
  `ofl/bricolagegrotesque/OFL.txt` in
  https://github.com/google/fonts (commit `84745e5b96261ae5f8c6c856e262fe78d1d6efdd`
  of the upstream repo).

Referenced from `website/app/layout.tsx` via `next/font/local`, once per
weight (600/700/800), all pointing at this same file — reproducing the
`next/font/google` output exactly, without the build-time network fetch.

## Schibsted Grotesk (admin text, DESIGN.md section 3)

`schibsted-grotesk-latin-400-600.woff2` is the admin's text face
(`website/app/admin/layout.tsx`, via `next/font/local`, exposed as
`--gt-admin-font-schibsted` and composed into `--gt-admin-sans` in
`website/app/admin/tokens.css`). DESIGN.md (accepted 2026-11-16) sets all
prose, headings, buttons and figures in Schibsted Grotesk at weights 400, 500
and 600 only; the public site follows in a later step.

- **Font:** Schibsted Grotesk, variable font, weight axis 400-600, "latin"
  subset (U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA,
  U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191,
  U+2193, U+2212, U+2215, U+FEFF, U+FFFD). One file covers every weight the
  admin uses.
- **License:** SIL Open Font License, Version 1.1 (OFL). The full text, as
  distributed by Google Fonts, is `schibsted-grotesk-OFL.txt` in this folder
  (`https://raw.githubusercontent.com/google/fonts/main/ofl/schibstedgrotesk/OFL.txt`).
- **Copyright:** Copyright 2023 The Schibsted-Grotesk Project Authors
  (https://github.com/schibsted/schibsted-grotesk)
- **Source:** the Google Fonts CSS API
  (`https://fonts.googleapis.com/css2?family=Schibsted+Grotesk:wght@400..600&display=swap`,
  read 2026-11-16) resolved the "latin" subset of the 400-600 variable range
  to one `fonts.gstatic.com` file,
  `https://fonts.gstatic.com/s/schibstedgrotesk/v7/Jqz55SSPQuCQF3t8uOwiUL-taUTtap9GayojdSFO.woff2`
  (46,864 bytes, a real WOFF2: `file` reports "Web Open Font Format (Version
  2)"), saved here unchanged. Self-hosted for the same reason as the faces
  below: `next build` must never depend on a font CDN. Specimen:
  https://fonts.google.com/specimen/Schibsted+Grotesk

## Geist Mono (admin data) and Geist (flagged console only)

`geist-mono-latin.woff2` is the admin's mono face (`website/app/admin/layout.tsx`,
via `next/font/local`, exposed as `--gt-admin-font-geist-mono` and composed
into `--gt-admin-mono` in `website/app/admin/tokens.css`): code, paths,
commands, rule names, commit ids, hashes, timestamps and columns of figures
(tabular numerals).

`geist-latin.woff2` (the sans) is no longer the admin's text face. It stays
declared, and not preloaded, for one reader only: the flagged console
(`GATETEST_CONSOLE=1`, `website/app/admin/(console)/_ui/ui.css` reads
`--gt-admin-font-geist`) until its own stage moves it to Schibsted Grotesk.
Delete the file and its loader in `admin/layout.tsx` in that stage
(`tests/admin-hue-ratchet.test.js` fails when the console stops reading it).

- **Fonts:** Geist and Geist Mono, variable fonts (weight axis 100–900),
  "latin" subset — one file per family covers every weight the console uses.
  The files are byte-identical to `docs/admin-audit/final-src/geist*.woff2`,
  the copies the approved mock (`docs/admin-audit/mock-final.html`) embeds.
- **License:** SIL Open Font License, Version 1.1 (OFL) — permits
  self-hosting, bundling, and redistribution. Full text:
  https://scripts.sil.org/OFL
- **Copyright:** Copyright 2024 The Geist Project Authors
  (https://github.com/vercel/geist-font)
- **Source:** the Geist upstream project above (also published on Google
  Fonts as "Geist" and "Geist Mono"). Self-hosted for the same reason as
  Bricolage Grotesque: `next build` must never depend on a font CDN.
