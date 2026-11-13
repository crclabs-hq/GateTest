# Handoff — 2026-10-28, account ccantyusa → ccanty48co@gmail.com

Craig asked for this handoff on 2026-10-28 at about 19:45Z: "please repair handover for ccanty48co@gmail.com including chat history and eny planning is really important and please store it on repo nothing left behind so the new session can continue where it left off." He also said not to message the other sessions, so none were contacted. Peers are reached through their own repos' ledgers.

**Read in this order:**
1. [CHATLOG_2026-10-20_to_28_ccantyusa.md](CHATLOG_2026-10-20_to_28_ccantyusa.md): this account's whole conversation from 2026-10-20 to 2026-10-28. It includes Craig's 62 messages verbatim, and it covers the Tallrig secrets decision (D-AT), the spend guard, the SSRF guard, the merge batches and why each was done.
2. [CHATLOG_2026-10-04_to_27_ccantynz.md](CHATLOG_2026-10-04_to_27_ccantynz.md): the conversation before that, including the growth plan.
3. `docs/handoff/pins/gatetest-session.md`: the pinned session's opening prompt and its current state. Paste the prompt as the first message on ccanty48co.
4. `docs/handoff/LEDGER.json` (`mergeContract`, and the newest record `record-handoff-2026-10-28-ccantyusa-to-ccanty48co`).
5. `docs/plans/build-plan.json`: the one work queue, which wins on status. Phase D is the growth plan, and GT-F.100 to GT-F.106 are today's follow-ups.
6. `docs/plans/ADR-002-secrets-vault.md`: the secrets design (Tallrig owns runtime secrets and the box pulls them).
7. `docs/ops/blocking-on-craig.json`: Craig's queue. Render it with `node scripts/ops/blocking-on-craig.js`.
8. `docs/handoff/briefs/SESSION-PLAN-2026-10-22-support-and-ops-app.md`: this account's plan-mode file, archived byte for byte. It is a dated record; status lives in the build plan.
9. `CLAUDE.md`.

The code of record is **gluecron.com/ccantynz/gatetest**, default branch `main`. GitHub `crclabs-hq/GateTest` is frozen, and nobody pushes there. Write PR links in full: `https://gluecron.com/ccantynz/gatetest/pulls/N`.

## Pinned sessions to recreate on ccanty48co (same titles, ⭐ prefix)

Start each as a new session with the title below, pointed at its own repo's handoff and ledger.

1. ⭐ Tallrig — CURRENT
2. ⭐ Tallrig vs Cloudflare
3. ⭐ Tallrig - APP
4. ⭐ Tallrig metal-1
5. ⭐ Tallrig vs Vercel
6. ⭐ Tallrig onboarding
7. ⭐ Gatetest ← this one. Opening prompt: `docs/handoff/pins/gatetest-session.md`.
8. ⭐ Gluecron

## State at handoff (measured 2026-10-28 ~19:55Z)

### Main and production

- **Gluecron main** is `7f268f2b` (PR 7399).
- **Production** `/api/platform-status` (read 19:54Z) shows:
  - commit `7f268f2b`, equal to main;
  - healthy;
  - last pull-deploy at 19:50Z was up-to-date, with 0 consecutive failures;
  - build node v20.20.2.
- **Open PRs:** only two, both older and unchanged:
  - https://gluecron.com/ccantynz/gatetest/pulls/7017 is the rolling flywheel trainer report. Never merge it by hand, and never dispatch the trainer from a branch.
  - https://gluecron.com/ccantynz/gatetest/pulls/6663 is the Learning Engine design, waiting on Craig (D-H).

### Merged on 2026-10-28

Every PR below had an independent review on its exact head and a green "CI — merge gate". Each is recorded on its PR and in the ledger.

- Overnight:
  - 7318: main went red at midnight on a date-relative fixture.
  - 7307, 7302 (D-AR), 7309 (support card redaction, PCI).
  - 7320: GT-F.83, F.85, F.86.
  - 7324 (GT-F.80), 7326 (GT-F.81), 7325 (GT-F.82).
  - 7327 (GT-F.28), 7329 (GT-F.67), 7330 (GT-F.84).
  - 7328 (GT-D.9 website grade), 7331 (GT-D.5 agent adapters), 7332 (GT-D.7 free public-repo PR comments).
  - 7333, 7334 (GT-3.12 part 2), 7335 (GT-F.88, the Gluecron token never reaches GitHub).
- Morning:
  - 7336 (GT-F.89), 7338 (GT-F.91, F.92), 7339 (GT-F.94), 7345, 7346.
  - 7347 (GT-F.90), 7359 (GT-F.43), 7379 (GT-F.72).
  - 7350 with 7351: GT-F.95 and F.96. The box pulls secrets from Tallrig, and `/admin/secrets` shows Tallrig as the source.
  - 7373 (GT-F.97, vault hygiene).
  - 7380: the SSRF redirect guard, GT-F.100.
  - 7394 (GT-F.93, untrusted softening), 7395.
  - 7378 (GT-3.3, the AI spend guard; merge `8fef67f6`).
  - 7340 (ADR-002; `f2fa97f1`).
  - 7399, the plan and ledger record.
- **This handoff PR** flips GT-3.3 and GT-F.98 to done in the build plan.
- **Main went red at 10:15Z without a merge.** Two tests merged in 7350 compared a fixed fixture time against the real clock, so every run after 10:15Z fails 2 files. Production is unaffected (main's gate was green at `7f268f2b`). The fix is https://gluecron.com/ccantynz/gatetest/pulls/7515 (branch `fix/tallrig-status-test-clock`, tests only). It must merge before any other PR can go green. This handoff branch sits on top of it.

### What is true in code but not yet on the box

- **Secrets from Tallrig (D-AT, ADR-002).** The pull unit, the timer, the installer and the admin panel are merged. Nothing pulls yet. Craig must first:
  1. mint a GateTest-tenant platform key in Tallrig;
  2. put it in the box env as `TALLRIG_ENV_PULL_KEY`, typed on the box and never pasted into chat;
  3. run `sudo bash scripts/deploy/install-env-pull.sh` to preview, then `sudo CONFIRM=1 bash scripts/deploy/install-env-pull.sh`.

  The owner-queue item is `tallrig-gatetest-platform-key`.
- **The daily AI ceiling.** The guard is merged (GT-3.3), but `GATETEST_DAILY_API_BUDGET_USD` is unset, so there is no ceiling until Craig answers D-C.

## Next actions, ranked

0. **Land https://gluecron.com/ccantynz/gatetest/pulls/7515 first** (main is red on a clock-dependent test): independent review, then the gate, then arm. Then land this handoff PR.
1. **Build items** (no Craig needed). Each gets a builder, an independent reviewer, the gate, then arm.
   - **GT-F.101:** the weekly digest can grade a cut scan as an A.
   - **GT-F.103:** three SSRF residuals that need no new dependency.
   - **GT-F.104:** GT-3.3 residuals:
     - the OpenAI second-opinion calls on the Forensic path;
     - the rest listed in the item.
   - **GT-F.105:** GT-F.93 residuals; the flaky quarantine honours only `GATETEST_TRUST`.
   - **GT-F.99:** surface a ci-fix that could not run where the customer reads it.
   - **GT-F.106:** engine boot latency, about 0.4 s.
   - Then GT-F.10, F.11, F.12 and F.19; GT-3.4 and GT-3.6; GT-D.2, D.6, D.8 and D.11 to D.14.
2. **GT-F.11:** rebuild the corpus verdict gate. The 2026-10-22 branch the plan calls lost was found unpushed in this container and is now preserved as `archive/2026-10-22/feat/corpus-verdicts` (`4dc3e8ad`). Start from it.
3. **Craig's owner items** (`docs/ops/blocking-on-craig.json`; the new ones today come first):
   - `tallrig-gatetest-platform-key` (above);
   - `rotate-gluecron-api-token`;
   - `decision-undici-dependency` (D-AU, so the SSRF guard can pin DNS; GT-F.102);
   - `decision-paid-scan-budget` (D-AS);
   - the daily ceiling (D-C);
   - `investigate-unreviewed-merge-actor`: PR 7351 was merged into its stacked base at 04:21Z by something that was neither its builder nor its reviewer, before its review was recorded. Its content was reviewed afterwards.

   Earlier items still stand:
   - the App 3766251 Actions permission set to Read-only (D-AR);
   - an operator GitHub token on the box for ci-fix;
   - D-I `NPM_TOKEN`;
   - D-U;
   - the GT-D.0 pre-publication audit confirmations;
   - the decisions with status open in the plan.

## Nothing left behind: branches and work found in this container

Archived to Gluecron without a PR. A branch push runs no workflow; CI runs only on `main` and on PRs. Each is an unreviewed, dated snapshot. Read it before reusing it; never merge it as is.

| Archive ref on Gluecron | Head | What it is |
|---|---|---|
| `archive/2026-10-22/feat/corpus-verdicts` | `4dc3e8ad` | 2 commits: `/precision` shows real vs known false positives per repo. This is the starting point for GT-F.11. |
| `archive/2026-10-22/feat/support-agent-core` | `d10b9b58` | 9 commits: support agent part A (knowledge, router). Superseded by the support rebuild (GT-F.13 and 7291); mine it only for ideas. |
| `archive/2026-10-22/feat/support-agent-store` | `93a0a418` | 6 commits: part B (store, escalation, admin, privacy copy). Superseded the same way. |
| `archive/2026-10-22/feat/support-inbound-email` | `8a53accb` | 3 commits: part D (inbound email). Relevant to GT-F.12 (the inbound mail route). |
| `archive/2026-10-22/feat/support-agent-ui` | `05246f5c` | A snapshot of part C's uncommitted worktree (widget, `/support` page, dashboard embed, 2 tests). Never committed, reviewed or tested. |
| `archive/2026-10-22/fix/fp-web-a11y-perf` | `4582ceda` | 5 local commits of FP batch 4. The remote branch `fix/fp-web-a11y-perf` (`8f88de4f`) is a different head. |

The other dirty trees in this container are agent worktrees under `.claude/worktrees/`. Each is on a branch that has since merged:
- `fix/support-money-escapes`
- `feat/d4-test-integrity`
- `docs/gt-p4a-rulebook`
- `feat/d3-claude-plugin`
- `feat/d1-adoption-measurement`
- `fix/f15-no-grade-when-cut`
- `fix/gt-3.12-budget-paid-and-v1`
- `fix/recall-f16-f17-f18`
- `fix/marketplace-sync-coverage`

Their staged changes are leftover index state from those builds, and the merged PRs are the record. No scheduled check-ins or PR subscriptions from this account are pending.

## Gotchas learned this session (also in the pin)

- **Disarm before you push to an armed head.** The auto-mode classifier denies the push ("Merge Without Review"). Gluecron itself does not disarm on push, so a push to an armed PR can merge unreviewed.
- **Run `cd website && env -u NODE_OPTIONS npx next build` before pushing any route change.** Next's route validator types (for example a `Promise<unknown>` handler) fail CI's "Website builds clean" step, and `tsc --noEmit` does not catch them (CI run 823).
- **CI's "GateTest full scan" step blocks on things the quick self-scan does not.** For example, bashSafety flags a pipe to `true` (CI run 810). Instead of `|| true`, echo the reason to stderr.
- **A new admin route needs its entry in `tests/admin-route-guard.test.js`** (CI run 789).
- **Merging main into a reviewed branch needs a merge-only re-review.** `git show --cc` is empty, and the tree equals a fresh `git merge-tree` of the approved head and main.
- **Stacked PRs.** Something merged 7351 into its base early. Arm only the bottom PR, and record the review before stacking.
- **Worktrees** need hard-linked `node_modules` (root and `website/`), or the admin-route-guard and 26 other test files fail.
- **The handoff-ledger test rejects `s:/` inside https URLs in ledger refs.** Name branches there, not PR URLs.
- **Never write call-shaped `eval`/`Function`/`exec` text.** Gluecron's merge-time scan refuses it.
- A stray `/tc.bak` sits at this container's root, outside the repo. It dies with the container and needs nothing.

## Account-bound things ccanty48co must redo

Checklist: `docs/handoff/ACCOUNT_HANDOFF.md`.

- Attach the Gluecron MCP server to the environment; `gluecron_whoami` must answer.
- Recreate the eight pins above.
- Cloud-to-Mac messaging needs Craig's one-time trusted-device approval again.
- Peer sessions (Tallrig, Gluecron): open new conversations from the new account only when coordination is needed. Their old session ids are dead to it.
