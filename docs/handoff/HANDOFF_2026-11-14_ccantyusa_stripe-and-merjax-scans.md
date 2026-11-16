# Handoff: 2026-11-14, account ccantyusa → ccantynz (session: Stripe sandbox purchase path and failing Merjax scans)

Craig stopped all sessions at about 15:05Z because usage on this account is close to its limit
(his message is the last entry in the chat log). He asked every platform to continue on Opus 5.5.
A second GateTest session on this account (it calls itself gatetest-b5, the merge-queue lead)
writes its own note and chat log. Read in this order:

1. This note.
2. [The chat history of this session](CHATLOG_2026-11-13_to_14_ccantyusa_stripe-and-merjax-scans.md).
3. `docs/handoff/LEDGER.json`, entry `record-session-2026-11-14-merjax-scans-fail-on-per-file-reads`
   (state and next actions), then the two entries below it.
4. `docs/ops/blocking-on-craig.json`.

## State at handoff (measured 2026-11-14T15:06Z; re-measure before relying on it)

- Merjax main and production are both at ba4c0216 (`/api/platform-status`, lastPullDeploy up-to-date).
- **Coding has stopped. Nothing is running in the background from this session.** Armed PRs
  still merge by themselves when their checks go green; that is the host acting, not a session.
- Merjax-hosted scans of this repository still read 200 of about 6,100 files per commit. The
  host has a temporary allowance of 1,600 reads a minute for the GateTest box (reported by the
  Merjax session, live 14:35Z; not confirmed from our journal by this session). It is to be
  removed when PR 8653 is live: tell the Merjax session when 8653 deploys.

## This session's pull requests

| PR | What | Head | State |
|---|---|---|---|
| 8636 | Checkout stops sending the parameter Stripe refuses | cc8d8c5a | merged 08:56Z, deployed |
| 8638 | Status page no longer says "No scan found" after payment | 615d92a8 | merged 08:56Z, deployed |
| 8637 | Test pinning that a paid one-time scan runs | 6ee1a8ea | armed 14:41Z; approval on 81118245 plus merge-commit check recorded; CI queued |
| 8657 | A checkout completed without payment never runs a scan; a delayed payment runs it once | 9926abea | armed 14:41Z; approval on 6c5b3390 plus merge-commit check recorded; CI queued |
| 8653 | Reads a Merjax repository as one archive request instead of per-file reads | 5d4109cc | DRAFT, not armed; approval on 5d4109cc; stacked on 8642 |
| 8390 | Owner docs for these sessions (branch `docs/session-2026-11-09-gluecron-signature`) | this commit | draft, shared with the other session |

PR 8642 (the other session's; head f7dda28a at 13:20Z, armed) carries one commit from this
session, fe2d428e: a marker for the host's static scan on the git blob id line.

## First actions for the next session

1. Re-measure: `/api/platform-status` commit against `git rev-parse origin/main`; `pr_status_summary`
   for 8637, 8657, 8642, 8640.
2. If 8637 or 8657 was refused by the host's GateTest check again, read the reason. The known
   false failures on a partial tree are the envVars rule missing-from-example for
   GATETEST_API_KEY and the deployContract rule for the api health route; the other session's
   branch `fix/hosted-truncated-tree-absence-findings` (local to it, not pushed at 14:40Z) fixes
   that class. Do not override the check.
3. When PRs 8642 and 8640 are both on main: bring `fix/gluecron-archive-read` up to date with
   main **locally with git**, never with the host's "update branch" (it settled a real conflict
   by itself on PR 8544 and produced unreviewed code). A local merge of 8642's earlier head
   1c1de120 is saved at `archive/2026-11-14/fix-gluecron-archive-read` (b4b22b90; hosted-read
   tests and tsc passed on it); it can be discarded and redone. Then: quick self-scan
   (the pr-size finding on the Gluecron client must clear), the eight tests in
   `tests/gluecron-archive-read.test.js`, a delta review recorded on the new head, mark ready, arm.
4. After 8653 deploys: read the web journal on gatetest-1 for the source `gluecron-archive`, for
   the absence of `tree=429` and `base … unreadable`, and confirm one merge-gate verdict no
   longer says "base unknown". Tell the Merjax session so the temporary allowance comes out.
5. Sales stay paused. Before the pause is lifted: 8637 and 8657 deployed; the Stripe item on
   the owner list (delayed payment events) done; one paid purchase run on production.

## Agreed split with the other GateTest session (do not duplicate)

Its work: PR 8667 (merged), 8642, 8640, 8660, 8593, 8603, 8544, 8604, 8613, 8614, the
truncated-tree absence fix, the held branch `fix/host-explicit-all-callers`, the lockfile
exclusion in the hosted loader (after 8653 lands), and an inventory of the drafts and other
open PRs. This session's: 8653, 8637, 8657.

## Not checked

- The archive route against the live host with GateTest's own token (if it is refused for
  private repositories the per-file fallback runs; ccantynz/merjax.com issue 22306, item 4).
- Whether the archive path applies the same file exclusions as the per-file path.
- The host's verdicts on the new heads of 8637 and 8657.
- Heavy suite and `next build` on the heads of 8653, 8637 and 8657.
- A full fast-suite pass on this docs branch: the machine's load average was 67 to 132 while
  several sessions built at once; the files that failed in the sweep passed when run alone,
  except two wall-clock timing files (`tests/code-quality-console-deliberate.test.js`,
  `tests/precision-batch5-adversarial-timing.test.js`) that were not shown green.

## Follow-ups found, not started

- No test pins the pending-only clause of the failed-payment UPDATE in the Stripe webhook.
- Subscription key issuance does not read `payment_status`.
- Paid scans run inline in the webhook, not through `scan_queue`; a duplicate delivery can
  leave an extra pending `scans` row.
- A Quick Scan ran 3 of its 4 modules in the local purchase test.
- Owner decision: may a capped or time-cut hosted scan post "passed" to a merge gate.

## Bound to this machine or account (not in the repo)

- Scratch files of this session under its scratchpad on Craig's Mac: a local test env file
  holding sandbox values, a local Postgres data directory and a browser status-check script.
  They are not needed again; delete them. The local `stripe listen` signing secret was
  printed once in this session's terminal; it is only valid for that CLI login.
- Stripe sandbox "Gatetest sandbox": webhook endpoint and portal exist; production holds its
  keys (entered by Craig in the secrets panel). The live account is Craig's alone.
- Host issues filed by this session on ccantynz/merjax.com: 22306 (rate allowance per
  credential, not per address) and 22324 (weak-crypto false positive on git's blob id).
- Background watchers and the session-to-session messages do not survive the account.
