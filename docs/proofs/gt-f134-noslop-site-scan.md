# GT-F.134 noSlop design signals: corpus ceiling run and before/after site scan

Measured 2026-12-12. Evidence record: dated counts are measurements, never edit them to match later runs.

## 1. Corpus ceiling run

- Commit: `038be9075f3a81359e5c40df6221b5c9a544689d` (merjax/main).
- Command: `lockf -k ~/.claude/goal-state/heavy.lock node scripts/real-world-precision.js`
- Verdict line: `REAL-WORLD PRECISION GATE: PASSED (20 repo(s))`
- Every repo at or under its ceiling; NodeGoat at its floor: `ok 41 blocking (floor 41) ... planted 19/19 firing on their own line`, 41 real, 0 known false-positive, 0 unjudged. prisma: `ok 3 blocking (ceiling 5)`.
- noSlop runs in the corpus under the first-party grant (`scripts/lib/first-party-cli.js`, ADR-011). The 7 design signals are advisory warnings (`standing: 'advisory'`), so they cannot add a blocking finding. No ceiling was raised; no rule change was needed.

## 2. Before / after site scan (`website/app`)

- Before: `598449890`, the parent of `49613163c` (first commit adding `src/core/slop-design-signals.js`). No design signal exists at this SHA.
- After: `038be9075` (merjax/main), signals wired into `src/modules/no-slop.js`.
- Method: `git worktree add --detach <path> <sha>`, then `new (require('./src/modules/no-slop'))().run(result, { projectRoot: '<path>/website/app' })` with a recording `addCheck`; failed checks counted by rule and, for `slop-gradient`, by `signal`. All 7 signals are `slop:badge-above-h1`, `slop:icon-on-top-card-grid`, `slop:coloured-card-accent-border`, `slop:all-caps-label`, `slop:lone-serif-italic-hero`, `slop:purple-glow`, `slop:glassmorphism`.

| Check (failed) | Before `598449890` | After `038be9075` |
| --- | --- | --- |
| slop:badge-above-h1 | 0 | 0 |
| slop:icon-on-top-card-grid | 0 | 0 |
| slop:coloured-card-accent-border | 0 | 1 |
| slop:all-caps-label | 0 | 19 |
| slop:lone-serif-italic-hero | 0 | 0 |
| slop:purple-glow | 0 | 0 |
| slop:glassmorphism | 0 | 0 |
| Design-signal total | 0 | 20 |
| Errors (blocking) | 0 | 0 |
| missing-state (unrelated) | 4 | 4 |
| arbitrary-value (unrelated) | 0 | 42 |
| todo-marker (unrelated) | 1 | 0 |
| All failed checks | 5 | 66 |

The `arbitrary-value` and `todo-marker` deltas come from other commits between the two SHAs, not from the design signals (the signals only emit `slop-gradient`). All 66 are warnings, 0 errors.

The after-state design findings are real in our own markup (19 all-caps labels, 1 coloured card accent border); they are advisory and tracked under GT-F.135/GT-F.136, not silenced.
