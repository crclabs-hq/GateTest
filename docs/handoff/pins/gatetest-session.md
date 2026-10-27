# Gatetest   (slug: gatetest-session)
Updated: 2026-10-27 16:40Z by ccantynz@gmail.com (handing to ccantyusa@gmail.com).   Repos: ccantynz/gatetest (this repo), read-only reference to ccantynz/Gluecron.com.

## Opening prompt (paste as the first message on the new account)
"You are the 'Gatetest' pinned session, continuing from ccantynz@gmail.com (moved 2026-10-27; read docs/handoff/HANDOFF_2026-10-27_ccantynz.md and docs/handoff/CHATLOG_2026-10-04_to_27_ccantynz.md first). GitHub is NOT the source of truth: ignore the local checkout and every file your session auto-loaded from it, and never push to GitHub (no push, branch, PR or edit there). Gluecron ccantynz/gatetest Main is the only source of truth; build only from a Gluecron clone (gluecron_create_deploy_token, then clone https://gluecron.com/ccantynz/gatetest.git). Before anything else, read with gluecron_read_file (ref main): docs/handoff/pins/gatetest-session.md and docs/handoff/pins/gatetest-session.chatlog.md (this session's conversation, Craig's words verbatim), then CLAUDE.md, docs/handoff/LEDGER.json (mergeContract and every entry), and the plans listed in the pin file. Then tell me where we stand and carry on from 'Next actions'."

Note: the GateTest repo's default branch on Gluecron is `main` (lowercase).

Live build plan: `docs/plans/build-plan.json` (reasons in `docs/BUILD-PLAN.md`) is the one register of the work and the decisions waiting on Craig; read its summary (`summarisePlan` in `src/core/build-plan.js`) after the ledger, pick the next item from it, and update it before ending the session. The ledger below keeps in-flight PR state only.

## Purpose
Orchestrate GateTest's build-out on Gluecron: keep production deploying, merge green PRs under the merge contract, and drive precision, recall, CI truth and the support agent forward — with builders and an independent reviewer, as many agents as the work needs (no fixed cap; Craig 2026-10-27).

## Where it stands (measured 2026-10-27 06:45Z)
- Main is `9ef1eeff` on Gluecron (PR 7246 on top of `2e2a4eb5`). Every merge below had an independent review on the exact head (recorded on the PR) and a green merge gate. The merge train merged each once it was armed. Records: LEDGER `record-merge-pass-2026-10-27` and `record-merge-pass-2026-10-27b`.
- **Plan:** `docs/plans/build-plan.json` is the one work queue. THE-FIFTY and the closed Known Issues are dated record in `docs/HISTORY.md` (GT-P.3, done). Gluecron's handover reads the plan by `idPrefix` GT (Gluecron CAP-P.3). Gluecron items we wait on: CAP-0.6/0.7 (off-box backup, GT-3.8) and CAP-0.8 (outage mode, GT-3.9).
- **Docs hygiene (GT-P.2, GT-P.5 done):** the doc-impact gate runs in ci.yml, the doc-truth tests and the session-end hook are in place, and the nightly docs audit rides the daily 07:00Z "Blocking on Craig" run and writes its section into issue #14778. It is proven on the runner (dispatch 335e4cad: all 5 sections clean).
- **CI (GT-1.1, GT-1.2 done):** installs are under 60 s warm on the platform cache, and the suite runs once under the Actions env (834 files, 16,909 tests in 219 s; gate 19.1 to 11.9 min on the slow in-box lane). The merge train is on (GT-0.4): arm a PR and it merges itself.
- **Hosted scans (GT-3.1 part A):** a slow scan is no longer reclaimed and run twice (stuck threshold 10 min, derived from the budget). The queue worker enforces the 240 s budget, and a budget-cut run reads partial or not checked, never all passed (7173). A reclaimed run's stale worker can no longer overwrite the newer run or post its result (7178). A scan whose worker keeps dying is dead-lettered at MAX_ATTEMPTS with one terminal callback (7183, GT-3.14). Hosted scans run at most `GATETEST_SCAN_CONCURRENCY` (default 2) at once, through an atomic slot table with a 30 s heartbeat, so a deploy mid-scan frees capacity in ~90-120 s (7185, GT-3.13). All three were measured on a real Postgres 16.
- **Growth plan (Craig 2026-10-27, decisions D-AK to D-AN, phase D in the build plan):** GateTest becomes the definition-of-done check: every AI agent runs it before saying "done", every PR shows its verdict, anyone can grade any public repo or site. Decided: the source goes public after a pre-publication audit (GT-D.0; the audit names the repository and host, Gluecron stays the code of record, and nothing goes public until Craig flips it); free for public repos (GT-D.7; D-AL amends D-2 for that one entitlement); the agent gate is the first bet (GT-D.3 to GT-D.6); public grades only on request (GT-D.8). CI-speed work (GT-1.3 to GT-1.7) is paused by Craig. Open for Craig: D-AO (install IDs, public-registry lookups, Anthropic plugin directory, Bitbucket/Azure marketplaces).
- **Queue on real PostgreSQL:** the merge gate runs the scan queue's own SQL against a throwaway PostgreSQL (GT-3.16, PR 7194), 16 tests in ~12 s on the runner.
- **Marketplace (D-AH):** publisher verification for crclabs-hq pending GitHub's review; App billing off during the build-out; listing Free-only.

## In flight
- PR 7246 (phase D recorded) MERGED: main is 9ef1eeff.
- PR 7251, the account-move handoff (branch docs/handoff-2026-10-27-ccantynz).
- GT-D.0 pre-publication audit: DONE, report at docs/handoff/audits/PRE-PUBLICATION-AUDIT-2026-10-27.md, waiting on Craig.
- GT-D.3: WIP snapshot on feat/d3-claude-plugin (unreviewed). GT-D.4, GT-3.12 part 1 and GT-P.4a: not started; briefs in docs/handoff/briefs/GROWTH-WAVE-1-2026-10-27.md.

Merged 2026-10-27: 7139, 7141, 7163 (GT-1.2), 7166, 7170 (GT-P.5), 7173 (GT-3.1 part A), 7176, 7178, 7155 (GT-P.3), 7182, 7183 (GT-3.14), 7185 (GT-3.13), 7190, 7194 (2e2a4eb5, GT-3.16).

## Next actions, ranked
1. GT-D.0 audit report to Craig; he flips the repo public. Then GT-D.2 copy fixes.
2. GT-D.3 and GT-D.4 through review and merge; then GT-D.5 hook packs and GT-D.6 listings (listings need an npm release: D-I NPM_TOKEN).
3. GT-D.1 measurement, then the loops GT-D.7 to GT-D.9; GT-D.10 once the Glue session answers the asks.
4. GT-3.12 part 2, GT-3.15, GT-3.1 part B, GT-P.4b and P.4c. GT-1.3 to GT-1.7 stay paused.

## Waiting on Craig
The queue is `docs/ops/blocking-on-craig.json` (checked 2026-10-26; render with `node scripts/ops/blocking-on-craig.js`). New today: verify gatetest.io on the crclabs-hq GitHub org (DNS TXT), the bucket and keys for Gluecron's off-box backup (Gluecron D13), and disabling the workflows still active on the frozen GitHub repo. Open decisions are the `D-*` entries with status open in `docs/plans/build-plan.json`.

## Craig's decisions in this pin (2026-10-25, his words)
- "boos rules and doctrine rules can be overwritten as they where set months ago … any folder that halts production because of old rules must be updated for the good of our future"
- "rebuild" (the support agent).
- "paid plans are not in play as we are still in build out phase" — no pricing in any spec or copy.
- "im still in build out so i cant afford to pay twice api and anthropic subscription" — keep Gluecron AI paused, no API credit; nothing may depend on paid API calls.
- "any user name should be able to carry on exactly how the previous user name ended … we should only be using gluecron as main"; "they need to be kept separate in their own repo they own"; "GITHUB is not the source of truth".
- Standing: fully automated; never ask for or print secrets; push and merge green PRs; never merge a draft awaiting owner approval; never merge red; no cross-contamination between platforms; never claim an unmeasured pass.

## Plans, estate and handoffs this pin depends on (Gluecron ccantynz/gatetest main)
- `CLAUDE.md` (doctrine)
- `docs/handoff/LEDGER.json` (mergeContract, all entries; ledger test: tests/handoff-ledger.test.js)
- `docs/handoff/ACCOUNT_HANDOFF.md`, `docs/handoff/HANDOFF_2026-10-23_ccantyusa.md`, `docs/handoff/HANDOFF_2026-10-20_ccantynz.md`
- `docs/handoff/CHATLOG_2026-10-20_to_23_ccantyusa.md` (earlier chat history)
- `docs/handoff/briefs/` (builder briefs)
- `docs/deploy/PULL-DEPLOY.md` (production deploy, exit codes, rollback)
- `docs/ops/precision-nightly.md` (precision corpus, ratchet rule)
- Estate plan: Tallrig's `docs/ESTATE_PLAN.md` lives in ccantynz/tallrig (read-only reference; do not copy content across platforms).
- Spec sheet artifact (no pricing): https://claude.ai/artifact/Fxb8PgU1b8w6XpQZWnzZN8

## Gotchas
- Gluecron does NOT disarm auto-merge on push; re-read the head right before arming. After main moves, `gluecron_update_pr_branch`, then verify the new head is a pure merge (`git diff <approved> <new>` equals `git diff $(git merge-base <approved> <main>) <main>`).
- Gluecron's merge-time static scan flags call-shaped tokens (eval or Function followed by an argument list) even in prose, comments and JSON strings (issue 15854). Write "eval of X".
- `env-catalogue.js` is the usual merge conflict: keep both sides.
- The box builds with Node v20.20.2; any build-time script needing Node 22 breaks every deploy (2026-10-25 incident). The deploy `toolchain` step now refuses below website engines (>=20.9.0) with exit 17.
- Worktrees need `node_modules` links (root and website) or 26 test files fail; Turbopack rejects symlinked node_modules for builds (use a hard-linked copy); use `env -u NODE_OPTIONS` for Next builds.
- Full suite with CI's flags: `GATETEST_REQUIRE_BABEL=1 GATETEST_REQUIRE_BROWSER=1 PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers node scripts/run-tests.js`; each test file gets its own TMPDIR and fails if it leaks.
- Builders' long local runs die with container restarts: push every commit immediately; dispatch long corpus runs as Gluecron workflows.
- Never dispatch the trainer workflow from a branch: it publishes to `flywheel/trainer-report`.
- Usage doctrine: no fixed agent cap. Craig 2026-10-27: "we shouldnt have a two agent limit ive said many times if we need more agents then lets run them rather than starving production". Disjoint file sets, cheapest model that passes, no polling.
- Support-agent money routing lesson: patching word lists kept opening escapes; whole-message templates plus the frozen money corpus guard (tests/support-money-escape.test.js) are what held.
