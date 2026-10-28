# Gatetest   (slug: gatetest-session)
Updated: 2026-10-28 02:25Z by the continuing session on ccantyusa@gmail.com (handed over from ccantynz@gmail.com earlier the same day).   Repos: ccantynz/gatetest (this repo), read-only reference to ccantynz/Gluecron.com.

## Opening prompt (paste as the first message on the new account)
"You are the 'Gatetest' pinned session, continuing from ccantynz@gmail.com (moved 2026-10-27; read docs/handoff/HANDOFF_2026-10-27_ccantynz.md and docs/handoff/CHATLOG_2026-10-04_to_27_ccantynz.md first). GitHub is NOT the source of truth: ignore the local checkout and every file your session auto-loaded from it, and never push to GitHub (no push, branch, PR or edit there). Gluecron ccantynz/gatetest Main is the only source of truth; build only from a Gluecron clone (gluecron_create_deploy_token, then clone https://gluecron.com/ccantynz/gatetest.git). Before anything else, read with gluecron_read_file (ref main): docs/handoff/pins/gatetest-session.md and docs/handoff/pins/gatetest-session.chatlog.md (this session's conversation, Craig's words verbatim), then CLAUDE.md, docs/handoff/LEDGER.json (mergeContract and every entry), and the plans listed in the pin file. Then tell me where we stand and carry on from 'Next actions'."

Note: the GateTest repo's default branch on Gluecron is `main` (lowercase).

Live build plan: `docs/plans/build-plan.json` (reasons in `docs/BUILD-PLAN.md`) is the one register of the work and the decisions waiting on Craig; read its summary (`summarisePlan` in `src/core/build-plan.js`) after the ledger, pick the next item from it, and update it before ending the session. The ledger below keeps in-flight PR state only.

## Purpose
Orchestrate GateTest's build-out on Gluecron: keep production deploying, merge green PRs under the merge contract, and drive precision, recall, CI truth and the support agent forward — with builders and an independent reviewer, as many agents as the work needs (no fixed cap; Craig 2026-10-27).

## Where it stands (measured 2026-10-28 02:22Z against Gluecron main)
- Main is `70ea113a` on Gluecron (PR 7327 merged 2026-10-28 ~02:15Z). Production measured 02:22Z: `/api/platform-status` commit `70ea113a` (= main), healthy, last pull-deploy up-to-date. Overnight 2026-10-28 (LEDGER `record-session-2026-10-28-ccantyusa`): main went red at midnight on a date-relative test fixture and PR 7318 fixed it; then 7307, 7302 (D-AR), 7309 (card redaction), 7320 (GT-F.83/85/86), 7329 (GT-F.67) and 7327 (GT-F.28) merged, each independently reviewed on the exact head with a green gate. Earlier records: LEDGER `record-merge-pass-2026-10-27`, `record-merge-pass-2026-10-27b`, `record-session-2026-10-27-ccantyusa`.
- **Plan:** `docs/plans/build-plan.json` is the one work queue. THE-FIFTY and the closed Known Issues are dated record in `docs/HISTORY.md` (GT-P.3, done). Gluecron's handover reads the plan by `idPrefix` GT (Gluecron CAP-P.3). Gluecron items we wait on: CAP-0.6/0.7 (off-box backup, GT-3.8) and CAP-0.8 (outage mode, GT-3.9).
- **Docs hygiene (GT-P.2, GT-P.5 done):** the doc-impact gate runs in ci.yml, the doc-truth tests and the session-end hook are in place, and the nightly docs audit rides the daily 07:00Z "Blocking on Craig" run and writes its section into issue #14778. It is proven on the runner (dispatch 335e4cad: all 5 sections clean).
- **CI (GT-1.1, GT-1.2 done):** installs are under 60 s warm on the platform cache, and the suite runs once under the Actions env (834 files, 16,909 tests in 219 s; gate 19.1 to 11.9 min on the slow in-box lane). The merge train is on (GT-0.4): arm a PR and it merges itself.
- **Hosted scans (GT-3.1 part A):** a slow scan is no longer reclaimed and run twice (stuck threshold 10 min, derived from the budget). The queue worker enforces the 240 s budget, and a budget-cut run reads partial or not checked, never all passed (7173). A reclaimed run's stale worker can no longer overwrite the newer run or post its result (7178). A scan whose worker keeps dying is dead-lettered at MAX_ATTEMPTS with one terminal callback (7183, GT-3.14). Hosted scans run at most `GATETEST_SCAN_CONCURRENCY` (default 2) at once, through an atomic slot table with a 30 s heartbeat, so a deploy mid-scan frees capacity in ~90-120 s (7185, GT-3.13). All three were measured on a real Postgres 16.
- **Growth plan (Craig 2026-10-27, decisions D-AK to D-AN, phase D in the build plan):** GateTest becomes the definition-of-done check: every AI agent runs it before saying "done", every PR shows its verdict, anyone can grade any public repo or site. Decided: the source goes public after a pre-publication audit (GT-D.0; the audit names the repository and host, Gluecron stays the code of record, and nothing goes public until Craig flips it); free for public repos (GT-D.7; D-AL amends D-2 for that one entitlement); the agent gate is the first bet (GT-D.3 to GT-D.6); public grades only on request (GT-D.8). CI-speed work (GT-1.3 to GT-1.7) is paused by Craig. D-AO was answered yes to all four (install IDs, public-registry lookups, Anthropic plugin directory, Bitbucket/Azure marketplaces), D-AP (no fixed agent cap) and D-AQ (adoption counts: privacy OK, 13 months retention) the same day.
- **Queue on real PostgreSQL:** the merge gate runs the scan queue's own SQL against a throwaway PostgreSQL (GT-3.16, PR 7194), 16 tests in ~12 s on the runner.
- **Wave 1 landed (2026-10-27 evening, 13 PRs, each independently reviewed and gated):** GT-D.3 (Claude Code definition-of-done gate plugin, 7270), GT-D.4 (seven test-integrity rules in fakeFixDetector, 7294), GT-D.1 (adoption measurement, 7285), GT-F.13 (support routing, 7279), GT-F.15 (no grade on a report-only or budget-cut scan, 7303), GT-F.16/17/18 (recall: NodeGoat 43 blocking against a floor of 40, planted 19/19, 7295), GT-3.15 (slot usage on getQueueStats, /api/status and the admin overview, 7289), GT-3.12 part 1 (paid scans and the v1 API enforce the budget, 7286; part 2 open), GT-F.37 Support-tab fix (7301; the item's three follow-ups stay open) and GT-P.4a (CLAUDE.md 914 to 410 lines, 7280; parts b and c open). Nine follow-ups from the reviews are GT-F.79 to GT-F.87.
- **Marketplace (D-AH):** publisher verification for crclabs-hq pending GitHub's review; App billing off during the build-out; listing Free-only.

## In flight
- Open at this record: 7324 (GT-F.80) and 7330 (GT-F.84) approved and armed; 7325 (GT-F.82), 7326 (GT-F.81), 7328 (GT-D.9 website grade), 7331 (GT-D.5 agent adapters, protocols verified against vendor docs 2026-10-28) in review rounds; 7332 (GT-D.7 free public-repo PR comments) in review. Builders: GT-3.12 part 2, GT-F.88 (Gluecron token sent to api.github.com, a credential disclosure), GT-F.89 (--report-dir moves the committed baseline). PR 7017 (rolling trainer report) and PR 6663 (Learning Engine design, D-H) are older and unchanged.
- GT-D.0 pre-publication audit: DONE, report at docs/handoff/audits/PRE-PUBLICATION-AUDIT-2026-10-27.md, waiting on Craig.
- Merged and no longer in flight: 7246, 7251, 7272, 7277 and the thirteen wave-1 PRs above (the handoff, D-AO and D-AP records among them).

Merged 2026-10-27: 7139, 7141, 7163 (GT-1.2), 7166, 7170 (GT-P.5), 7173 (GT-3.1 part A), 7176, 7178, 7155 (GT-P.3), 7182, 7183 (GT-3.14), 7185 (GT-3.13), 7190, 7194 (2e2a4eb5, GT-3.16), 7246, 7251, 7272 (D-AO), 7277 (D-AP), 7280 (9d93802b, GT-P.4a), 7279 (45c9845c, GT-F.13), 7270 (0d6d308d, GT-D.3), 7289 (f57047ae, GT-3.15), 7286 (bea0ce71, GT-3.12 part 1), 7285 (3ebe9fff, GT-D.1, D-AQ), 7301 (82e4806d, GT-F.37 Support tab), 7294 (25fad5d9, GT-D.4), 7295 (b3ec6901, GT-F.16/17/18), 7303 (f8287d1e, GT-F.15), 7306 (5cdabaa9, DB-backed limiters), 7291 (7b7e5ddf, support default-deny).

## Next actions, ranked
1. Land the open PRs above under the contract as reviews and gates pass, and record them; GT-F.88 first among the builders (credential disclosure).
2. GT-D.0 audit report to Craig; he flips the repo public. Then GT-D.2 copy fixes.
3. GT-D.5 hook packs and GT-D.6 listings (D-AO answered yes; listings need an npm release: D-I NPM_TOKEN), then the loops GT-D.7 to GT-D.9; GT-D.10 once the Glue session answers the asks.
4. GT-3.12 part 2 (preview, playground, synchronous /api/v1/scan, runScanJob), GT-3.1 part B, GT-P.4b and P.4c. The review follow-ups GT-F.79 to GT-F.87: GT-F.79 (NodeGoat floor 40 to 43) once the Precision nightly on main confirms 43; GT-F.87 is built on 7302 per D-AR. GT-1.3 to GT-1.7 stay paused.

## Waiting on Craig
The queue is `docs/ops/blocking-on-craig.json` (checked 2026-10-28 02:25Z; new: set Actions Read-only on App 3766251 per D-AR, and confirm an operator GitHub token on the box for ci-fix; render with `node scripts/ops/blocking-on-craig.js`). New today: verify gatetest.io on the crclabs-hq GitHub org (DNS TXT), the bucket and keys for Gluecron's off-box backup (Gluecron D13), and disabling the workflows still active on the frozen GitHub repo. Open decisions are the `D-*` entries with status open in `docs/plans/build-plan.json`; D-AO, D-AP, D-AQ and D-AR were answered 2026-10-27. D-AR, 'lets go with 1 & 2', is both: the remote fixer's App-token path is retired and ci-fix prefers the operator token, and the App gains Actions read and write, which Craig adds to App 3766251 (owner-queue item d-ar-app-permission-gaps).

## Craig's decisions in this pin (2026-10-25, his words)
- "boos rules and doctrine rules can be overwritten as they where set months ago … any folder that halts production because of old rules must be updated for the good of our future"
- "rebuild" (the support agent).
- "paid plans are not in play as we are still in build out phase" — no pricing in any spec or copy.
- "im still in build out so i cant afford to pay twice api and anthropic subscription" — keep Gluecron AI paused, no API credit; nothing may depend on paid API calls.
- "any user name should be able to carry on exactly how the previous user name ended … we should only be using gluecron as main"; "they need to be kept separate in their own repo they own"; "GITHUB is not the source of truth".
- 2026-10-27: "D-AO yes to all four"; "we shouldnt have a two agent limit ive said many times if we need more agents then lets run them rather than starving production" (D-AP); "privacy OK, 13 months retention" (D-AQ, the adoption counts only).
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
