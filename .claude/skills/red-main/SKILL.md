---
name: red-main
description: Main is red or production is not on main. Use when the merge gate fails on main, a deploy stalled, or the live commit is old. Measures first, tells infra failure from code failure, re-runs only the infra kind.
---

# red-main

A red merge is a production deploy plus a human session (`CLAUDE.md`, Usage Doctrine 8). The merge contract is in `docs/handoff/LEDGER.json` (`mergeContract`). This skill is the order of work.

## Steps

1. Measure, do not assume. Compare `/api/platform-status` `commit` with the Gluecron main head after a fetch. Then read the latest "CI — merge gate" run on main with the Gluecron PR-checks and workflow-logs tools, and read the failing step's log.
2. If the box is behind, the cause is the deploy path, not the code: read `docs/deploy/PULL-DEPLOY.md` and the exit-code table at the top of `scripts/deploy/deploy-on-box.sh`; `lastPullDeploy.reason` in platform-status names the code. Where each workflow runs: `docs/ops/off-github.md`.
3. Claim before editing: `node scripts/work-claims.js acquire` with `--host gluecron`, the repo ccantynz/gatetest, the files you will edit, and `--main-red`. `held` means someone else is on it; stop.
4. Classify the failure from the log, then act:
   - Infra: the runner's fetch got a Gluecron HTTP 429 and step "Merge-base with main resolves" failed (CI run 1480 on PR 8352, 2026-11-07); shared-runner thread exhaustion (`pthread_create` EAGAIN); a queue that never started. Re-run the failed jobs once, and only these.
   - Load-only: a test that times out under the full suite but passes alone. Run it alone, then under the runner, before calling it flaky; a real timeout bug is a code failure.
   - Code: anything else. Find the root cause and fix it on a branch through the merge contract.
5. Tell pre-existing from yours: run the same failing test on main's head. Red there too means it is not your change, but you still own it (zero broken windows).
6. After the fix merges, re-measure that the live commit equals main.

## Traps

- A rerun that goes green is not a diagnosis; say which class it was.
- Never push to main, never disable or soften the gate to get green.
- Never merge or approve from this skill; the orchestrator merges.

Evals: `evals/positive.md`, `evals/negative.md`.
