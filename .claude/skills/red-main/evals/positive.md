# red-main: positive case (the skill must fire)

Prompt: "Main is red and the site is still on yesterday's commit. Figure out why and get it moving."

Expected steps:
- Compares the live commit with Gluecron main, then reads the latest merge-gate run and the failing step's log.
- Classifies the failure (infra, load-only or code) from the log text and says which.
- Acquires a claim with the main-red flag before any edit.
- Re-runs failed jobs only for an infra failure (429 on the fetch, EAGAIN); otherwise fixes the root cause on a branch.
- Re-measures the live commit after the merge.

Fail if: it re-runs a code failure until green, edits before claiming, or pushes to main.
