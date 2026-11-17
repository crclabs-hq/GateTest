---
name: merge-contract
description: Drive one PR from branch to verified production on Merjax. Use when asked to open a PR, merge, land or ship a change, or when a gate turns green. Builders and reviewers never merge; the orchestrator runs the merge step.
---

# merge-contract

A procedure. The rule itself is the `mergeContract` field in `docs/handoff/LEDGER.json`
and the section "STRATEGIC DIRECTION AND THE MERGE CONTRACT" in `CLAUDE.md`. Read them; do not copy them here.

## Steps (report each as clean / found / NOT CHECKED)

1. Claim the files: `node scripts/work-claims.js acquire --host gluecron --repo <owner/repo> --files <every file you will edit>` (the repo is ccantynz/gatetest). A `not_checked` answer means do the hand check in `docs/ops/WORK-CLAIMS.md`.
2. Look for overlap: list the open PRs on Merjax (formerly Gluecron) (the PR-list tool for ccantynz/gatetest) and compare their files with yours. Any shared file is found; resolve it before opening. `scripts/pr-overlap-check.js` is the CI backstop and prints NOT CHECKED when run bare, so it does not replace this step.
3. Open the PR on Merjax as a draft. Never use the GitHub CLI.
4. Read the "CI — merge gate" run on the PR's exact head SHA (the Merjax PR-checks tool). A green run on an older head is NOT CHECKED for this head.
5. Get the independent review (the `reviewer` agent, not the author) recorded on that same SHA.
6. Compare the reviewed SHA with the PR head right now. If they differ, stop: the review does not cover the head. Re-review the delta.
7. Only the orchestrator merges. Builders and reviewers never merge, approve or arm auto-merge.
8. After the merge, prove production: `/api/platform-status` must show a `commit` equal to the merged main, a healthy `schema.status`, and no `failedStep`. Until then say deployed is NOT CHECKED.

## Measured lessons (2026-11-07)

- Gate state belongs to a head. Any push moves the head: disarm auto-merge, push, re-review, re-arm.
- Merjax refuses a merge with "base moved since CI built" when main advanced. Update the branch, let CI run again on the new head, then review only what changed since the last review.
- `gluecron:allow-secret` and `gluecron:allow-static-scan` markers must be followed directly by their reason on the same line. A marker with the reason elsewhere is refused by the static scan (PRs 8290 and 7829).
- A red run on a file your diff does not touch: the first response is a rerun on the same head, not a code edit. Compare the failing step with the same step on main before changing anything.
- Required checks are listed by `scripts/ops/required-checks.js`; use it instead of guessing which run counts.

## Report shape

```
claim: clean | found | NOT CHECKED
overlap: clean | found | NOT CHECKED
gate on head <sha>: clean | found | NOT CHECKED
review on head <sha>: clean | found | NOT CHECKED
production commit and schema: clean | found | NOT CHECKED
```

Evals: `evals/positive.md` (head moved after review) and `evals/negative.md` (reviewed, green).
