# GT-F.137 — Recognisable Typographic Identity (Owner Decision Spec, Research C5)

**Status:** Proposal for Owner sign-off (`D-O`). **Zero CSS or layout files are modified in this PR** (`website/**/*.css` is a Zero-Touch Zone). Once Craig selects Option A, B, or C, the chosen self-hosted WOFF2 assets and token swap ship in a single follow-up PR with full 1440px/390px browser verification.

## Current Shipped Typography (Read-Only Audit)

Inspected directly in `website/app/layout.tsx`, `website/app/globals.css`, `website/public/fonts/README.md`, and `DESIGN.md` (§3):

- **Display (`--font-display`) and UI Sans (`--font-sans`):** `Schibsted Grotesk` variable WOFF2 (`website/public/fonts/schibsted-grotesk-latin-400-600.woff2`, `46,864` bytes, weight axis `400 600`, SIL OFL 1.1). Loaded via `next/font/local` with `display: "swap"`. Both display headings and UI prose share one face, limiting brand distinction at hero scale.
- **Monospace (`--font-mono`):** `Geist Mono` variable WOFF2 (`website/public/fonts/geist-mono-latin.woff2`, `31,288` bytes, weight axis `100 900`, SIL OFL 1.1). `Geist` / `Geist Mono` sits explicitly on the practitioner research C1 slop-signal list (`docs/research/2026-11-05-practitioner-research.md` §3, alongside `Inter`, `Space Grotesk`, and `Instrument Serif`). Legacy `website/public/fonts/geist-latin.woff2` (`28,356` bytes) remains on disk solely for the flagged console (`GATETEST_CONSOLE=1`).
- **Hard constraints carried forward by all three options:**
  - **Zero external font egress:** Self-hosted `.woff2` files in `website/public/fonts/` loaded via `next/font/local` only (enforced by `tests/website-no-network-fonts.test.js`; zero Google Fonts or external CDN requests at build or runtime).
  - **Weight discipline:** `400`, `500`, and `600` only (`website/app/globals.css` locks `h1..h6, b, strong` to `font-weight: 600` and applies `text-wrap: balance` to `h1, h2, h3, .font-display`).
  - **Dark-surface legibility:** Crisp anti-aliased rendering on navy `#040B22` ground and glass plates (`--ink` `#F2F6FF`, `--ink-2` `#B9C6E4`), strict tabular numerals (`font-variant-numeric: tabular-nums`) for rule tables, timestamps, and commit SHAs.

---

## Option A — "Editorial Authority" (Commercial Foundry Display + Open Technical Pair)

- **Display (`--font-display`):** `Söhne` (Klim Type Foundry, New Zealand) — weights `500` and `600`, tight editorial tracking (`-0.03em`) at hero scale (`clamp(40px, 5.6vw, 92px)`).
- **UI Sans (`--font-sans`):** `IBM Plex Sans` (IBM, SIL OFL 1.1) — weights `400 600`, open counters and crisp `15px–18px` body rendering on dark glass.
- **Monospace (`--font-mono`):** `IBM Plex Mono` (IBM, SIL OFL 1.1) — weights `400 500`, slashed zero (`0` vs `O`), native tabular figures, matched x-height with Plex Sans.
- **Licence & cost:** Commercial webfont licence for `Söhne` Display (~USD 350–600 one-time for standard web traffic tier, self-hosted WOFF2 permitted under Klim web licence; requires Owner purchase approval) + `$0` SIL OFL 1.1 for `IBM Plex Sans` and `IBM Plex Mono`.
- **Self-hosted WOFF2 payload budget (Latin subset, zero CDN egress):** Display `~36 KB` + UI Sans `~44 KB` + Mono `~34 KB` = **`~114 KB` total**.
- **Optical legibility for dense security tables & diffs:** High contrast between editorial display headlines and clinical Plex tables; zero `1`/`l`/`I` ambiguity in rule IDs (`tls-security:py-verify-false`) or 40-char SHAs.

## Option B — "Industrial Precision" (100% Open-Licensed SIL OFL 1.1, Zero Spend)

- **Display (`--font-display`):** `Red Hat Display` (MCKL / Red Hat, SIL OFL 1.1) — variable Latin WOFF2, weights `500 600`, wide geometric-humanist stance that projects enterprise infrastructure credibility without resembling generic startup templates.
- **UI Sans (`--font-sans`):** `IBM Plex Sans` (IBM, SIL OFL 1.1) — variable Latin WOFF2, weights `400 600`, proven readability in dense dark-mode telemetry and compliance dashboards.
- **Monospace (`--font-mono`):** `JetBrains Mono` (JetBrains, SIL OFL 1.1) — variable Latin WOFF2, weights `400 500`, tall x-height (`+9%` over standard monospace), unmistakable `0`/`O` and `1`/`l`/`I` separation, clean punctuation for code diffs and SARIF traces.
- **Licence & cost:** `$0` — 100% SIL OFL 1.1 across all three families (self-hosting, subsetting, commercial distribution permitted; OFL text ships in `website/public/fonts/`).
- **Self-hosted WOFF2 payload budget (Latin subset, zero CDN egress):** Display `~32 KB` + UI Sans `~44 KB` + Mono `~38 KB` = **`~114 KB` total**.
- **Optical legibility for dense security tables & diffs:** Best-in-class code-diff and rule-table scan speed at `12.5px–14px` mono; zero licence friction to ship across website, CLI HTML reports, and admin console simultaneously.

## Option C — "Technical Humanist" (100% Open-Licensed SIL OFL 1.1, High Differentiation)

- **Display (`--font-display`):** `Fraunces` (Undercase Type, SIL OFL 1.1) — variable Latin WOFF2 with `opsz` optical-size axis, weights `500 600`, upright roman only (never a lone italic accent word per Research C1). Immediately separates GateTest from every sans-serif devtool site.
- **UI Sans (`--font-sans`):** `Source Sans 3` (Adobe, SIL OFL 1.1) — variable Latin WOFF2, weights `400 600`, wide apertures designed for long-form technical documentation, reports, and triage drawers.
- **Monospace (`--font-mono`):** `Commit Mono` (Commit Mono Project, SIL OFL 1.1) — Latin WOFF2, weights `400 500`, neutral mechanical mono with strict fixed-advance tabular alignment for numeric proof plates and diffs.
- **Licence & cost:** `$0` — 100% SIL OFL 1.1 across all three families.
- **Self-hosted WOFF2 payload budget (Latin subset, zero CDN egress):** Display `~42 KB` + UI Sans `~40 KB` + Mono `~30 KB` = **`~112 KB` total**.
- **Optical legibility for dense security tables & diffs:** Strongest visual differentiation at H1/H2 while keeping data tables quiet and compact; soft-serif display requires verifying gradient-text edge crispness (`--g-text`) at `390px` mobile width during browser review.

---

## Specimen Mapping (How Each Role Renders GateTest UI)

| Surface Slot | Size / Weight | Token | Sample Content |
|---|---|---|---|
| Public Hero H1 | `clamp(40px, 5.6vw, 92px)` / `600` | `--font-display` | `Deterministic CI gate for AI-written code.` |
| Section Heading | `clamp(32px, 4vw, 60px)` / `600` | `--font-display` | `102 proven rules. Zero silent skips.` *(illustrative specimen copy)* |
| Body / Report Prose | `16px–18px` / `400` (`500` UI labels) | `--font-sans` | `Unparsed files record NOT CHECKED and never sign PASSED.` |
| Rule / Diff / Tally Column | `12.5px–14px` / `400–500` (`tabular-nums`) | `--font-mono` | `ci-security:tag-pin   proven   470/470   LB 0.9919   37fbb02b8` |

---

## Owner Decision Matrix (`D-O`)

| Criterion | Option A (`Söhne` + `IBM Plex`) | Option B (`Red Hat Display` + `IBM Plex Sans` + `JetBrains Mono`) | Option C (`Fraunces` + `Source Sans 3` + `Commit Mono`) |
|---|---|---|---|
| **Brand Distinction (C5)** | Very High (custom NZ foundry voice) | High (crisp enterprise-infra identity) | Highest (breaks sans-serif monoculture) |
| **Licence & Cost** | Commercial Display (~USD 350–600) + SIL OFL | `$0` (100% SIL OFL 1.1) | `$0` (100% SIL OFL 1.1) |
| **External CDN Egress** | None (self-hosted WOFF2) | None (self-hosted WOFF2) | None (self-hosted WOFF2) |
| **WOFF2 Budget (Latin)** | `~114 KB` (vs `~78 KB` current) | `~114 KB` (vs `~78 KB` current) | `~112 KB` (vs `~78 KB` current) |
| **Dense Diff / Table Clarity** | High (`IBM Plex Mono`) | Highest (`JetBrains Mono`) | High (`Commit Mono`) |
| **Dark Glass (`#040B22`) Fit** | Seamless | Seamless | Needs mobile gradient check |

**Recommended single-reply decision for Craig (`D-O`):**
- Pick **Option B** for immediate `$0` open-licensed rollout with maximum security-table/code-diff legibility, **Option A** if you want to fund a flagship New Zealand foundry display face (`Söhne`), or **Option C** if you want an editorial upright-serif display contrast.
- Reply with **`Option A`**, **`Option B`**, or **`Option C`** to unblock the implementation PR (`website/public/fonts/`, `website/app/layout.tsx`, `website/app/admin/layout.tsx`, `DESIGN.md` §3, and `tests/website-no-network-fonts.test.js`).
