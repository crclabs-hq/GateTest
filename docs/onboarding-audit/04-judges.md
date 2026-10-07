# Onboarding audit 04: judges

Date 2026-10-07. Three independent judges scored designers A, B and C (`designer-*/spec.md` and `mock.html`) on journey, craft and honesty, listed violations, and proposed grafts. The synthesis (`05-synthesis.md`) is built on the design favoured by two of the three judges.

## Scores

| Judge | Designer | Journey | Craft | Honesty | Winner |
|---|---|---|---|---|---|
| 1 | A | 8 | 8 | 6.5 | |
| 1 | B | 7 | 8 | 7.5 | |
| 1 | C | 9 | 9 | 6 | **C** |
| 2 | A | 9 | 8 | 7 | **A** |
| 2 | B | 8 | 8 | 7 | |
| 2 | C | 8 | 8 | 5 | |
| 3 | A | 8.5 | 8.5 | 8.5 | **A** |
| 3 | B | 8 | 7 | 6 | |
| 3 | C | 8.5 | 6.5 | 6.5 | |

**Result:** A wins 2 to 1. Means: A 8.5 / 8.2 / 7.3, B 7.7 / 7.7 / 6.8, C 8.5 / 7.8 / 5.8.

## Violations the judges agreed on

**Invented numbers.**
- A's per-rule precision decimals (0.97, 0.99, 1.00) have no source.
- B's "Measured false-block rate: 0 on 5 pinned public repositories" picks the five clean repos out of 19 ceiling repos plus NodeGoat, and labels nothing as false.
- C's "Published precision: 94.1 percent on 2,140 labelled findings" and "96 percent on the public corpus" exist in no data file.
- `precision.json` records blocking counts and ceilings per repository, per-rule finding counts, and calibration bands. It holds no false-block rate and no per-rule precision fractions.

**Dead doors drawn as working.**
- A's "Continue with Gluecron" button and its "~90 s" Gluecron card, when `/api/auth/providers` returns `gluecron:false` and gluecron.com has no install path.
- C's copyable `uses: crclabs-hq/gatetest-action@v1`, when the repository does not exist and the Action repository is private.
- C's "GitHub · GitLab · Gluecron · CI" kicker, when GitLab returns 503.

**Three-state confusion.**
- B and C both list warnings under a "Failed" heading next to "0 blocking".
- B's "full coverage" grade appears after only 4 free modules ran.

**Callback security.**
- App-JWT existence checks (A, C) prove that an installation exists, not that the caller owns it.
- B's 401-without-session rejects legitimate installs that start on github.com, and still lets a signed-in attacker claim an installation.
- `installation-store.js:90-94` uses `COALESCE(EXCLUDED.customer_email, …)`, so a new email overwrites the existing one.
- The fix is user-to-server proof (`GET /user/installations`) plus never overwriting a non-null email.

**Missing persistence.**
- `enqueueFirstScans` outcomes are only logged (`callback/route.ts:113-118`).
- `scan_queue` has no installation column.
- Every live installed page needs the outcome persisted first.

**Status-route IDOR.** A status route keyed by installation id with no ownership check would hand any visitor that installation's repo names.

**Craft notes.**
- No real `@media` rules (390 was only a toggle).
- No `prefers-color-scheme`, and no `prefers-reduced-motion` guard on spinners.
- B's not-checked glyph sits at about 2.6:1 contrast.
- C's disabled doors are focusable `<a href="#" aria-disabled>`.
- C's circles carry three meanings that differ by fill alone.
- C's redirects are 301 where Next emits 308.

**Process.**
- Copy that names Gluecron, or moves "Install Gluecron" out of the header, needs Gluecron's agreement and Craig's approval.
- A new `/admin/onboarding` route sits outside the existing `admin/tabs/*` structure.
- C's "make the Action public" is Craig-only infrastructure, not a code PR.

## Grafts the judges called out (all adopted in 05)

From C:
- one activation record (five dated facts, each with a source door and `not_checked[]`) read by the checklist, the done pages and the admin
- the unbound "sign in to claim" state
- the admin row-click that shows the customer's checklist read-only
- the stuck list with step words, and errors by name including `paywall-while-paused` = 0
- coverage-first headline with a dashed ring
- module accounting from `site-stats.json`
- "no repository access is requested at sign-in"
- the trust line
- the equal-weight Gluecron card with Notify me

From B:
- the honest, provider-driven Gluecron row
- visitor-safe failure copy with an incident id
- dashboard load-failure copy
- the local `npx` action under Not checked
- "Prove the gate", with the permission sentence covering branch creation
- the real `baseline --init` transcript
- the sales-pause render test
- the admin view as `OnboardingTab.tsx` inside `AdminPanel`
- owned status reads
- `role="progressbar"` tied to module counts

From A (the base):
- the hero scan box
- the four result states
- grade only at full coverage
- the "Found" heading
- "Not yet public" for the Action, backed by a link-check test
- operator and visitor errors kept separate
- the three-step CLI strip
- the hourly dead-end prober and git-host credential health
- the CI grep gate on colour utilities and the Geist font assertion
- never overwriting a non-null `customer_email`

From all three judges:
- every precision figure is rendered from `precision.json` or `site-stats.json` at build time, guarded by a test
- GitLab is dropped from public copy while its provider is false
