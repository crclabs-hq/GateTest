# Gatetest   (slug: gatetest-session)
Updated: 2026-10-27 05:25Z by ccantynz@gmail.com.   Repos: ccantynz/gatetest (this repo), read-only reference to ccantynz/Gluecron.com.

## Opening prompt (paste as the first message on the new account)
"You are the 'Gatetest' pinned session, continuing from ccanty48co@gmail.com. GitHub is NOT the source of truth: ignore the local checkout and every file your session auto-loaded from it, and never push to GitHub (no push, branch, PR or edit there). Gluecron ccantynz/gatetest Main is the only source of truth; build only from a Gluecron clone (gluecron_create_deploy_token, then clone https://gluecron.com/ccantynz/gatetest.git). Before anything else, read with gluecron_read_file (ref main): docs/handoff/pins/gatetest-session.md and docs/handoff/pins/gatetest-session.chatlog.md (this session's conversation, Craig's words verbatim), then CLAUDE.md, docs/handoff/LEDGER.json (mergeContract and every entry), and the plans listed in the pin file. Then tell me where we stand and carry on from 'Next actions'."

Note: the GateTest repo's default branch on Gluecron is `main` (lowercase).

Live build plan: `docs/plans/build-plan.json` (reasons in `docs/BUILD-PLAN.md`) is the one register of the work and the decisions waiting on Craig; read its summary (`summarisePlan` in `src/core/build-plan.js`) after the ledger, pick the next item from it, and update it before ending the session. The ledger below keeps in-flight PR state only.

## Purpose
Orchestrate GateTest's build-out on Gluecron: keep production deploying, merge green PRs under the merge contract, and drive precision, recall, CI truth and the support agent forward — with builders and an independent reviewer, at most two agents at a time.

## Where it stands (measured 2026-10-27 05:25Z)
- Main is `f39cca5f` on Gluecron. Every merge below had an independent review on the exact head (recorded on the PR) and a green merge gate. The merge train merged each once it was armed. Records: LEDGER `record-merge-pass-2026-10-27` and `record-merge-pass-2026-10-27b`.
- **Plan:** `docs/plans/build-plan.json` is the one work queue. THE-FIFTY and the closed Known Issues are dated record in `docs/HISTORY.md` (GT-P.3, done). Gluecron's handover reads the plan by `idPrefix` GT (Gluecron CAP-P.3). Gluecron items we wait on: CAP-0.6/0.7 (off-box backup, GT-3.8) and CAP-0.8 (outage mode, GT-3.9).
- **Docs hygiene (GT-P.2, GT-P.5 done):** the doc-impact gate runs in ci.yml, the doc-truth tests and the session-end hook are in place, and the nightly docs audit rides the daily 07:00Z "Blocking on Craig" run and writes its section into issue #14778. It is proven on the runner (dispatch 335e4cad: all 5 sections clean).
- **CI (GT-1.1, GT-1.2 done):** installs are under 60 s warm on the platform cache, and the suite runs once under the Actions env (834 files, 16,909 tests in 219 s; gate 19.1 to 11.9 min on the slow in-box lane). The merge train is on (GT-0.4): arm a PR and it merges itself.
- **Hosted scans (GT-3.1 part A):** a slow scan is no longer reclaimed and run twice (stuck threshold 10 min, derived from the budget). The queue worker enforces the 240 s budget, and a budget-cut run reads partial or not checked, never all passed (7173). A reclaimed run's stale worker can no longer overwrite the newer run or post its result (7178). A scan whose worker keeps dying is dead-lettered at MAX_ATTEMPTS with one terminal callback (7183, GT-3.14). Hosted scans run at most `GATETEST_SCAN_CONCURRENCY` (default 2) at once, through an atomic slot table with a 30 s heartbeat, so a deploy mid-scan frees capacity in ~90-120 s (7185, GT-3.13). All three were measured on a real Postgres 16.
- **Marketplace (D-AH):** publisher verification for crclabs-hq pending GitHub's review; App billing off during the build-out; listing Free-only.

## In flight
Nothing of this session's is open apart from this ledger PR (docs/ledger-2026-10-27b).

Merged 2026-10-27: 7139 and 7141 (token-secret and webhook fail-closed); 7163 (42bbdc47, GT-1.2); 7166 (verify-deploy plain-env pin); 7170 (44ef7c09, GT-P.5 docs audit); 7173 (c8f1ffaf, GT-3.1 part A); 7176 (d8f31f0d, GT-P.5 runner fixes); 7178 (e866463e, claim token); 7155 (3f0809c0, GT-P.3); 7182 (00616bd9, ledger); 7183 (7d103817, GT-3.14); 7185 (f39cca5f, GT-3.13).

## Next actions, ranked
1. GT-P.4: the rulebook rewrite (CLAUDE.md as short current truth; the KNOWN_RETIRED hits in tests/retired-names.test.js go with it; the agents stop saying gh).
2. GT-3.12 (budget not-checked through /api/scan/run, preview, playground, /api/v1/scans), GT-3.16 (real-Postgres queue test in the repo), GT-3.15 (slot usage on the status surfaces), GT-3.1 part B (systemd hardening and drain on deploy; needs a box runbook), GT-3.3.
3. GT-1.3 to GT-1.6 (parallel jobs, one self-scan, Chromium only where needed, affected tests on PRs).
4. GT-0.1, GT-0.6, GT-F.1 and GT-F.2 stay in_progress, each with the proof it waits on: regenerated docs/ops/CI-NUMBERS.md for the first two, a live Action run for F.1, the first scheduled mutation run for F.2.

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
- Usage doctrine: at most two agents at a time.
- Support-agent money routing lesson: patching word lists kept opening escapes; whole-message templates plus the frozen money corpus guard (tests/support-money-escape.test.js) are what held.
