---
name: sweep
description: End-of-turn verification in order, self-scan last. Use when work is done or ready, when asked to run the sweep, or when the Stop hook reports findings. Also tells a pre-existing red from your own.
---

# sweep

The steps and their pass conditions are in `CLAUDE.md` under "The sweep". This skill is the order and the traps. Print every step as clean / found / NOT CHECKED. A step you did not run is NOT CHECKED, never clean.

## Order

1. Environment: a worktree needs `node_modules` (root and `website/`) or the suite fails for reasons that say nothing about your change. Symlink them, never commit them.
2. Fast suite, plain, in two foreground halves: `node scripts/run-tests.js --timeout 60000 tests/[a-m]*.test.js`, then `tests/[n-z]*.test.js`. Read the `SUITE:` line of each.
3. Fast suite again under the Actions environment when you touched a reporter, `src/index.js` or anything reading those variables (the exact variables are in the sweep section).
4. Heavy suite: `node scripts/run-tests.js --timeout 120000 tests/heavy/*.test.js`.
5. `npx eslint .` at the root, and `npx eslint` inside `website/`.
6. `npx tsc --noEmit` then `npx next build` in `website/`.
7. `node bin/gatetest.js --list` must print 124 modules.
8. Rule recall or scope changed: `node scripts/real-world-precision.js`. File set or runner changed: `node scripts/determinism-check.js`.
9. Last, after the final edit: `GATETEST_NO_TELEMETRY=1 node bin/gatetest.js --suite quick --parallel`.

## Traps

- Run tests, builds and scans in the foreground with an explicit timeout. Never background them.
- A chained command must not continue past a failed test run. `cmd && next` only helps when `cmd` exits non-zero on failure. Piping through `tail` hides the exit code, so read the `SUITE:` line yourself instead of trusting the chain.
- Write build output only inside the repo or the scratchpad, never to a path outside them.
- Pre-existing red or yours? Re-run the same failing command on a clean checkout of main and compare the counts of failures. Same count and same names: pre-existing, report it and do not fix it inside this change. More or different: yours.
- The Stop hook script `.claude/scripts/sweep.sh` is a backstop for the same checks; it does not replace running them before you hand back.
- A pass from a fallback is not a pass. If a tool was missing and a step was skipped, say so.

## Report shape

```
fast suite plain: clean | found | NOT CHECKED
fast suite Actions env: clean | found | NOT CHECKED
heavy / eslint / tsc+build / --list: clean | found | NOT CHECKED
corpus / determinism: clean | found | NOT CHECKED (say why)
self-scan: GATE line, finding count
```

Evals: `evals/positive.md` and `evals/negative.md`.
