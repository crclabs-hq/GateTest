# Onboarding audit 04: judges (re-run)

Date 2026-10-08. Three independent judges scored the re-run designs (`designer-a`, `designer-b`, `designer-c`, each a `spec.md` plus `mock.html`) on journey, craft and honesty, listed violations, and named grafts. This replaces the 2026-10-07 round.

## Scores

| Judge | Designer | Journey | Craft | Honesty | Winner |
|---|---|---|---|---|---|
| 1 | A | 8 | 8 | 6 | |
| 1 | B | 7 | 7 | 7 | |
| 1 | C | 9 | 8 | 7 | **C** |
| 2 | A | 8 | 8 | 7 | **A** |
| 2 | B | 8 | 7 | 7 | |
| 2 | C | 7 | 7 | 6 | |
| 3 | A | 8 | 8 | 6.5 | |
| 3 | B | 7.5 | 7.5 | 9 | **B** |
| 3 | C | 8.5 | 6.5 | 8 | |

**Result: a three-way split.** Each judge picked a different winner. Summed means out of 30: A 22.5, B 22.3, C 22.3.

## How the synthesis breaks the tie

- **Base: A.** It has the highest summed mean. It is the only design that gives no grade at partial coverage and that accounts for every module not run. All three judges grafted more from A than from any design they did not pick.
- **Backbone from C:** one activation record per account, read by both the customer checklist and the owner admin. Judge 3's correction applies: the record is derived on read from tables the server already writes. There is no client `POST`.
- **Plumbing from B:** one sales-pause gate, the `distribution.actionPublic` flag, the error-code map, the precision line, the demo PR, and a checklist that ends at "Strict mode on".

## Violations more than one judge raised

- **Dead doors drawn as working.** A's Gluecron card says "≈ 90 s". A and C show the GitHub Action card as working, and C has a copyable `uses:` line. The Action repo is private and returns 404.
- **Unmeasured numbers presented as fact.** A's "≈ 90 s" and C's "3.8 s for a site", where 41.5 s was measured.
- **Grades at partial coverage.** B's large "C 71/100", C's "B 85/100", and A's leftover "85 of 100".
- **One shape with two meanings.** B and C use ■ for both "failed" and "blocking". Both put a column headed "Failed" over warnings with 0 blocking.
- **False sign-in copy.** C says "Nothing is created until you connect a repository". C also adds a passwordless email path that does not exist.
- **Invented or unapproved copy.** B's GitLab row, B's "We have been paged", and B's footer naming Tallrig, which the cross-platform copy rule does not allow without approval.
- **Features with no backend.** A teammate invite (A, C) and a CLI result upload (A, B, C). Neither exists.
- **Callback security ranked last.** B ranked unauthenticated `installation_id` writes as PR 8 of 8. B's required `state` nonce would also reject installs that start on GitHub.
- **A client-writable activation table.** C's `POST /api/activation` would let anyone fake activation facts.
- **Accessibility gaps.** B has no `role="alert"` or `aria-live`. A and C have spinners with no `prefers-reduced-motion` guard.

## Grafts adopted in 05

**From A**
- A Not-checked panel that adds up to the full module count.
- No grade at partial coverage.
- The hero scan box ships first.
- "Signing in creates your account."
- Install callback:
  - verify the installation with the App JWT;
  - redirect first, and queue scans in `after()`;
  - never overwrite a non-null `customer_email`.
- The hourly dead-end prober.
- Mock accessibility patterns.
- The dashboard error fixtures.
- The npx CI line.

**From B**
- `distribution.actionPublic`.
- One `useSalesStatus` gate, with a test that no `$` renders while sales are paused.
- A "wrong?" link on every finding, and the precision line.
- A demo PR.
- "Strict mode on" as the last checklist step.
- The error-code-to-sentence map.
- The "Sample data" banner.
- "Starts in advisory mode."
- "No account" and "Account after result" tags.

**From C**
- The activation record, derived on read.
- A header Gluecron link that leads to an honest "unavailable" state, with Notify me on the existing `NotifySignup` and `/api/notify`.
- A "Cannot see" line on every door.
- A named module list as progress, with no percentage.
- Done-page states: queued, partial, failed and unbound.
- In the admin, a row click opens that customer's checklist read-only, and stuck accounts are named by the step the customer saw.
- Baseline burn-down and "Switch to strict now".

**Fix applied to all three:** "failed to run" (⊠) gets its own shape, separate from "blocking" (■). A result with only warnings is never labelled Failed.
