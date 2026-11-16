---
name: session-close
description: Close a session's owner docs. Use when asked to close the session, hand off, or when the Stop hook flags stale docs. Re-measures, then updates the ledger, blocking list and build plan.
---

# session-close

The rule is "At the END of every session" in `CLAUDE.md`. This skill is the mechanics and the traps. Print each step as clean / found / NOT CHECKED.

## Steps

1. Re-measure before writing: `/api/platform-status` commit against `git rev-parse` of the Gluecron main, open PRs, `npm view` for published versions. A status copied from either owner file is not current until you have measured it or named its date.
2. Update `docs/handoff/LEDGER.json`: the entries for what happened and each `nextAction`. Set `asOf` to the real UTC time now (`date -u +%Y-%m-%dT%H:%M:%SZ`), not midnight and not a copied value.
3. Update `docs/ops/blocking-on-craig.json`: what still needs his hands, and its `updated` date. The date means checked, not edited.
4. Flip the build-plan item to its true status in `docs/plans/build-plan.json`, in the PR titled `[GT-x.y]`.
5. Resolved Known Issues move from `docs/ROADMAP.md` to `docs/HISTORY.md`.
6. Run `node scripts/ops/session-end-docs.js`. Exit 0 is clean. Exit 2 means the check could not run: report NOT CHECKED, never pass.

## Traps

- Every path written into the ledger must exist. `tests/handoff-ledger.test.js` rejects a planned file. Name the plan item (for example the GT id) instead of a path that is not there yet.
- Edit `docs/plans/build-plan.json` and `docs/handoff/LEDGER.json` as text: a one-line replacement of the exact field. Never load and re-serialize them; that rewrote about 3,000 lines on 2026-11-07 and buried the real change.
- Keep the file's bytes: check `git diff --stat` after each edit. A diff much larger than the change is a line-ending or serialization accident.
- Release the work-claim leases once the PR merges.
- Dated evidence is never rewritten; a record keeps the date it was measured.

## Report shape

```
re-measured (production commit, open PRs): clean | found | NOT CHECKED
ledger asOf and nextActions: clean | found | NOT CHECKED
blocking-on-craig updated: clean | found | NOT CHECKED
plan status flipped: clean | found | NOT CHECKED
session-end-docs.js: exit 0 | exit 2 NOT CHECKED | found
```

Evals: `evals/positive.md` and `evals/negative.md`.
