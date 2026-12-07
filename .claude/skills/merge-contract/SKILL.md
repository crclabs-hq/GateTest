---
name: merge-contract
description: Drive one PR from isolated branch to verified production on Merjax via independent read-only Hostile Audit and merjax_set_auto_merge on the merge train, with zero parked PRs.
---

# merge-contract

A procedure. Authoritative rules live in `AGENTS.md`, `CLAUDE.md` ("STRATEGIC DIRECTION AND THE MERGE CONTRACT"), and `docs/handoff/LEDGER.json` (`mergeContract`). Read them; do not copy them here.

## Steps (report each as clean / found / NOT CHECKED)

1. Claim files (`node scripts/work-claims.js acquire --host gluecron --repo <owner/repo> --files <paths>` for ccantynz/gatetest — retired-ok: CLI flag); if `not_checked`, follow `docs/ops/WORK-CLAIMS.md`. Keep Lane 1 hot-file ledgers serialized and Lane 2 parallel builders strictly disjoint.
2. Check overlap against open PRs on Merjax (`merjax_list_prs`). Resolve any shared file before opening; `scripts/pr-overlap-check.js` is only the CI backstop.
3. Open the PR on Merjax unarmed once local checks and guardrails pass. Never use GitHub CLI.
4. Run a separate strictly read-only Hostile Audit on the exact head SHA; post the verbatim `VERDICT: READY` or `NEEDS_REPAIR` comment naming that SHA on the PR.
5. **If `NEEDS_REPAIR` or any gate fails:** disarm auto-merge if armed, hand `file:line` findings to a Builder to fix cleanly, verify locally, push, and re-audit the new SHA.
6. **If `VERDICT: READY` on the exact current head SHA** (and no Owner hold, draft flag, or §3 Boss Rule stop-gate applies): arm `merjax_set_auto_merge(enabled: true)` so the merge train lands the PR once required checks pass. Never call direct `merjax_merge_pr`.
7. After merge, prove production via `/api/platform-status` (`commit` matches `main`, healthy `schema.status`, no `failedStep`). Until verified, report deployed as `NOT CHECKED`.

## Measured lessons

- Gate and audit state belong to one head SHA. Before pushing any update, disarm auto-merge, push, obtain a fresh read-only audit on the new SHA, then re-arm.
- When `main` advances and Merjax reports a stale base, update the branch, let CI re-run on the new head, verify the delta, and re-arm.
- Inline allow-markers must place their reason immediately on the same line, or static scan refuses them.
- On a red check in an untouched file, rerun once on the same head and compare against `main` before editing code.
- Check `scripts/ops/required-checks.js` instead of guessing which CI jobs are required.

## Report shape

```
claim: clean | found | NOT CHECKED
overlap: clean | found | NOT CHECKED
audit on head <sha>: READY | NEEDS_REPAIR | NOT CHECKED
gate on head <sha>: clean | found | NOT CHECKED
production commit and schema: clean | found | NOT CHECKED
```

Evals: `evals/positive.md` (head moved after review) and `evals/negative.md` (reviewed, green).
