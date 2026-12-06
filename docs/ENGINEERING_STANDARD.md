# Engineering standard — the bar every PR and every session must clear

> Craig, 2026-10-10: "our coding standards across all our platforms has not
> been good enough … very mediocre or sometimes entry level coding — this
> needs to change ASAP." This is the estate-wide standard (the canonical
> copy lives in the Tallrig repo's `docs/ENGINEERING_STANDARD.md`), adopted
> into GateTest
> with each rule mapped to THIS repo's own machinery. The Bible (CLAUDE.md)
> holds the doctrine; this page is how compliance is SHOWN and CHECKED.
> Each rule names the failure that earned it.

## 1. Finish before you start

- Never abandon an unmerged or **not deployed and proven** PR in an area while starting overlapping work there. Independent subsystems advance concurrently via Dual-Lane Delivery (`AGENTS.md` §2: Lane 1 serialized hot-file ledgers; Lane 2 parallel zero-overlap worktrees), and "NOT deployed" stays an open item with an owner and next step until proven live.
- One plan per goal, in the repo. A plan not on main does not exist; a new
  plan replaces the old one in the same PR.

**GateTest mapping:** "deployed and proven" = the box auto-deploy has built
past your merge (`/api/platform-status` `commit`), AND the feature's own
probe answered live (a route's status code, a board case, a scan output).
*Earned here, 2026-10-10:* the admin secrets panel sat ten days "merged,
never proven" — complete in code, dead on the box, reading to the owner as
"not fully built".

## 2. Every PR proves itself — the evidence contract

A PR body has five sections or a reviewer returns CHANGES NEEDED and it
goes to **draft**:

1. **Why** — the failure, with where it was seen (log line, probe,
   file:line, date). Not "improve X".
2. **Red first** — the test that FAILS on the old code, with its failing
   output. A fix without a red-first test is an opinion.
3. **Checks run** — exact commands and results. For GateTest that means the
   Bible sweep: `GITHUB_ACTIONS=true node scripts/run-tests.js --timeout 60000 tests/*.test.js`
   (the Actions environment decides — see `docs/DOCTRINE.md` §8, GT-1.2), eslint, `cd website && npx tsc
   --noEmit && npx next build` when the site is touched, `--list`, and the
   quick self-scan LAST — plus the real-world corpus on any rule-scope
   change (`scripts/real-world-precision.js` locally, or a dispatch of
   `.gluecron/workflows/precision.yml` on the branch with its run number;
   a precision batch is dispatched before merge) and
   `scripts/determinism-check.js` on module/runner changes. Pre-existing failures are named as pre-existing with proof main
   has them too.
4. **Proof after deploy** — the exact production command and the output
   that means "done". The PR is not done until that output is recorded.
5. **Rollback** — the exact undo and what it leaves behind.

A PR that ships a customer-facing capability also adds or updates its row in `docs/marketing/CAPABILITY-REGISTER.md`, with the PR or commit as evidence.

## 3. Nothing may report success that did not happen

- Every success path has a false-success test (partial input, dependency
  down, zero items, a write that matched nothing).
- No silent fallbacks: a fallback logs, counts, and surfaces (medic board,
  `/api/health/deep`, PR comment "not checked").
- No badge without its probe; no dead buttons; every loading/empty/error
  state says what happened and what to do next.

**FOR GATETEST THIS RULE IS DOUBLE.** A scanner that shows green on a
broken repo, or red on a fine one, is the worst failure a test product can
have (Craig: "devops & developers hate spending time with false
positives"). That is why Doctrine already demands: three-state verdicts
(clean / found / **not checked** — and print the third), a control pair for
every rule (the line that fires it AND the idiom beside it that must stay
quiet), and precision measured on twenty third-party repos with ceilings
that only ratchet down (`reliability-corpus/real-world.json`). A rule
change is unvalidated until the corpus says otherwise.

## 4. Measure, never recall

- A statement about production carries the probe that showed it and when it
  ran. A statement taken from a doc says so, labelled unverified.
- Before calling something broken, reproduce it. Before calling it fixed,
  watch it work.

*Earned here, 2026-10-10:* "the panel was executed — a full panel" reported
to Craig from file existence; the truth was merged-never-verified-on-box.

## 5. Review is adversarial, independent, and hands off to auto-merge

- **Two-Key Read-Only Hostile Audit (Craig 2026-12-06):** Every PR commit is
  audited before merge by a separate strictly read-only agent that did not write
  it, reading the exact head SHA diff and failure logs (if any) against this
  page and posting `VERDICT: READY` or `NEEDS_REPAIR` (`file:line` findings) on
  the PR. The scanner's own findings count as one signal, never the only audit.
- **READY -> Auto-Merge on Merge Train (zero parked PRs):** Once `VERDICT: READY`
  is recorded on the exact current head SHA (with no Owner hold
  `merjax_hold_pr`, draft flag, or modernized §3 Boss Rule stop-gate), arm
  `merjax_set_auto_merge(enabled: true)` so Merjax's merge train lands the PR
  automatically once required CI checks pass green (see `AGENTS.md`, `CLAUDE.md`,
  and `docs/handoff/LEDGER.json` `mergeContract`). Direct `merjax_merge_pr` is
  strictly forbidden. On `NEEDS_REPAIR` or any failed gate, disarm (if armed),
  hand root-cause `file:line` findings to a builder to fix cleanly, verify
  locally, push, obtain a fresh read-only audit on the new head SHA, and re-arm.

## 6. The code floor

- Strict types: no `any`, no `@ts-ignore`, no non-null `!` on external
  data; every boundary (HTTP, env, DB rows, AI output, files) parsed before
  use.
- Small named functions; one module one job; no dead code; no stub
  presented as a feature — unbuilt things throw honest errors and the UI
  says "not available yet".
- Comments say WHY with dated evidence. Tests run the real path with fakes
  only at the system edge, using the repo's helpers. Touched files end
  lint- and type-clean. Secrets never in URLs, argv, logs or responses;
  identifiers allowlisted before SQL or a shell; every new endpoint states
  who may call it and is tested for who may not.

## 7. Every day, in numbers

Once a day, measured not remembered, appended to `docs/DAILY-NUMBERS.md`
and sent to the merge steward:

- PRs merged, and how many are **deployed and proven** (with the proof);
- open "NOT deployed / not proven" items, each with an owner;
- red medic-board cases (`/api/medic/status`), each with an owner;
- the one biggest risk and the next action on it.

The target is *proven in production*, never *merged*.

## 8. Accounts are interchangeable — state lives in the repo

Added 2026-10-11 (Craig, relayed estate-wide via the Tallrig session, ahead
of the ccanty48co → ccantynz account handover): "I always find the next
user account is way behind." The failure that earned the rule: work that
lives with an ACCOUNT — container scratchpads, session transcripts,
cross-session messages, scheduled routines, PR subscriptions — dies with
it, and the next account starts blind.

- **Nothing may live only in a session, its container, or an account.**
  Every in-flight branch is pushed to the code of record the moment it has
  a coherent commit — WIP included (`wip/<date>-<topic>` is fine).
- **`docs/handoff/LEDGER.json` is the one register of in-flight work**:
  one entry per open PR, unmerged branch, pending decision, box step and
  standing watch, each with its head SHA (where it has one) and the next
  action. It is updated in the same PR as the work it describes, and read
  at session start. Every reference in it must be openable by ANY account:
  PR numbers, branch names, SHAs, repo paths, run ids — never a container
  path, a scratchpad, a session id or a machine-local worktree.
- **`docs/handoff/ACCOUNT_HANDOFF.md` is the account-scoped setup
  checklist** (connectors, tokens' *locations*, routines to recreate,
  subscriptions). The next account works from that file, not from memory.
  Secret VALUES never appear in it — only where each one lives.
- Enforced by `tests/handoff-ledger.test.js`: schema, and a ban on
  account-bound reference shapes inside the ledger.

## 9. The operating system — how the work is shaped

Added 2026-10-19. Craig named it his "Mandatory Engineering Operating
System", set at 18:11Z for every platform, with "please pass onto all
platforms" at 18:12Z. It reached this repo by relay from the Tallrig
session and was confirmed by Craig directly in a GateTest session ("yes,
record it"). Rules 1-8 say what a PR must prove. This rule says how the
change itself is designed.

The failure that earned it in this repo, closed the same day:
- `config.getSuite` silently fell back to `standard` for any unknown name.
  That was a bolt-on convenience.
- It gave $199 Scan+Fix customers a shallower scan than $99 Full ones
  (2026-08-18).
- The fix then was a patch at one call site (`engineSuiteForTier`). The
  fallback itself survived until Gluecron #6592 (commit `0b941827`), and `gatetest --suite ful` and
  `--module typo` kept passing green over zero checks.

1. **No bolt-on patches.** When a requirement conflicts with the current
   design, refactor the foundation first, then implement.
   - Fix the class, not the instance: one rule enforced at every layer it
     crosses. In Gluecron #6592 that meant config, library, runner and CLI.
   - Remove the debt you touch.
2. **A ten-year architecture.**
   - Clear layers and domain boundaries.
   - Composition over inheritance.
   - Clean interface contracts.
   - Idempotent operations.
   - Consistent tenancy and identity boundaries.

   Here those boundaries are the one-definition homes in `docs/DOCTRINE.md`
   §4 and the `HostBridge` contract between git hosts.
3. **Production hardening.**
   - Strict types: no `any` (rule 6).
   - Concurrency, edge cases and races are primary concerns, not
     follow-ups.
   - Structured logging.
   - Explicit domain errors: a named error with a `code` the caller can
     act on, as `GATETEST_UNKNOWN_NAME` is. Never a silent default.
4. **Plan first.**
   - Before any multi-file change, state its structural impact, the
     trade-offs and the failure modes. Put them in the PR body, under
     rule 2's evidence contract.
   - No stubs and no truncated code (rule 6).
   - Challenge a fragile request instead of building it.
5. **Major capabilities take two turns.**
   - Turn 1 is the schema, the interfaces and the boundaries, reviewed on
     their own.
   - Turn 2 is the implementation.

6. **Every error reaches its owner, and every error gets fixed.** Craig, in
   a GateTest session, 2026-10-19: "make sure you always message a platform
   if something is not working correctly all errors must be caught and
   fixed".

   The failure that earned it: on 2026-10-19, Gluecron's repo-secrets page
   blocked Craig for hours.
   - First, saves failed for lack of a key.
   - Then edits gave him no confirmation.
   - Then delete returned 502.

   Each step surfaced only when he reported it by hand.

   How errors are handled:
   - **Ours:** fix it in this repo, with a test that fails without the fix.
   - **Another platform's** (Merjax, Tallrig, a runner, a monitor): send
     it to that platform's session the moment it is seen. Include the URL
     or route, the time in UTC, the observed result, the impact, and the
     run or PR numbers. Ask for the fix PR or run back. Then verify the fix
     and close the loop with Craig.
   - **Not checkable from here** (no DNS, no access): say so, still report
     it, and ask the owner to verify.

   An error nobody was told about counts as unhandled.

**How it is checked.** No script checks rule 9. The independent reviewer
(rule 5) checks it on every PR, against the plan in the PR body. Strict
typing in `website/` is also checked mechanically by `npx tsc --noEmit`.
A reviewer who finds a bolt-on patch or an unplanned
multi-file change reports it as a blocking finding.
For rule 6, the reviewer checks the session's report for any error that was
seen but not fixed and not sent to its owner, and treats one as a blocking
finding. Each PR's evidence (rule 2) lists the errors seen and where each
one went.

## Changing this page

By PR; Craig reviews. The canonical rules change upstream (Tallrig's
copy) first; the GateTest mappings change here. A rule arrives only with
the failure that earned it; a rule nobody can check gets a check or goes.
