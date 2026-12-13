# GateTest Claude Code skills

Design: `docs/plans/ADR-014-claude-skills.md`. A skill is a procedure that links to the rule; the rule keeps its one home. The rules for the skills themselves are in ADR section 4 and are enforced by `tests/claude-skills.test.js`.

Check state is **not checked** for every skill until its evals have a recorded run in `evals/RESULTS.json` (GT-F.159). Verify README check-state truthfulness with `node scripts/ops/skills-eval-check.js` (add `--strict` to fail closed while any skill remains `not checked`). `not built` means the directory does not exist yet.

| # | Skill | Fires on | Stage | Check state |
|---|---|---|---|---|
| 1 | `merge-contract` | open a PR, merge, land, ship, a green gate | GT-F.155 | not checked |
| 2 | `sweep` | done, ready, run the sweep, Stop hook findings | GT-F.155 | not checked |
| 3 | `store-to-migration` | convert a store, add a column or table, migration | GT-F.156 | not checked |
| 4 | `rule-precision` | false positive, new rule, recall gap, module diff | GT-F.156 | not checked |
| 5 | `new-module` | add a module, module 125 | GT-F.156 | not checked |
| 6 | `red-main` | main is red, deploy stalled, production on an old commit | GT-F.157 | not checked |
| 7 | `session-close` | close the session, handoff, stale docs finding | GT-F.155 | not checked |
| 8 | `sync-surfaces` | tier, capability list, GitHub API call or webhook event changes | GT-F.157 | not checked |
| 9 | `adr-author` | design, architecture, plan a major capability | GT-F.157 | not checked |
| 10 | `design-system` | a `.tsx` or `.css` diff under `website/app/` | GT-F.158 | not checked |
| 11 | `page-2026` | new page, redesign, landing | GT-F.158 | not checked |
| 12 | `public-copy` | README, listing, release notes, website copy | GT-F.158 | not checked |
| 13 | `ui-craft` | UI changes, DESIGN.md craft rules, taste ratchet, screenshot verify | GT-F.136 | not checked |

Ranking is how often the work happens times what a miss costs (ADR section 3). Stage 5 of the ADR (GT-F.160) slims the procedure text out of `CLAUDE.md` once the skills exist.
