# Gatetest   (slug: gatetest-session)
Updated: 2026-10-27 09:00Z by ccantynz@gmail.com.   Repos: ccantynz/gatetest (this repo), read-only reference to ccantynz/Gluecron.com.

## Opening prompt (paste as the first message on the new account)
"You are the 'Gatetest' pinned session, continuing from ccanty48co@gmail.com. GitHub is NOT the source of truth: ignore the local checkout and every file your session auto-loaded from it, and never push to GitHub (no push, branch, PR or edit there). Gluecron ccantynz/gatetest Main is the only source of truth; build only from a Gluecron clone (gluecron_create_deploy_token, then clone https://gluecron.com/ccantynz/gatetest.git). Before anything else, read with gluecron_read_file (ref main): docs/handoff/pins/gatetest-session.md and docs/handoff/pins/gatetest-session.chatlog.md (this session's conversation, Craig's words verbatim), then CLAUDE.md, docs/handoff/LEDGER.json (mergeContract and every entry), and the plans listed in the pin file. Then tell me where we stand and carry on from 'Next actions'."

Note: the GateTest repo's default branch on Gluecron is `main` (lowercase).

Live build plan: `docs/plans/build-plan.json` (reasons in `docs/BUILD-PLAN.md`) is the one register of the work and the decisions waiting on Craig; read its summary (`summarisePlan` in `src/core/build-plan.js`) after the ledger, pick the next item from it, and update it before ending the session. The ledger below keeps in-flight PR state only.

## Purpose
Orchestrate GateTest's build-out on Gluecron: keep production deploying, merge green PRs under the merge contract, and drive precision, recall, CI truth and the support agent forward — with builders and an independent reviewer, at most two agents at a time.

## Where it stands (measured 2026-10-26 20:05Z)
- Main is `03d6d5cb` on Gluecron. Merged today, each with an independent review on the exact head and a green merge gate: 7021, 6903, 7020, 7022, 7055, 7068, 7070, 7071, 7088 (`7bed4d2f`), 7078 (`41db3d54`), 7079 (`03d6d5cb`). Records: LEDGER entries `record-merge-pass-2026-10-26` and `record-merge-pass-2026-10-26b`.
- **Security (GT-3.7, merged 41db3d54):** hosted scans never execute anything from the customer's workspace (custom modules, npm audit with a project .npmrc, workspace tsc/prisma/lighthouse, .git/config). Production confirmation reads the Estate Probe deploy-drift step (this container cannot reach gatetest.io).
- **CI:** ci.yml is pure, so main's push run after a merge reuses the PR run's green for the identical tree (run #536, 0 s, vs 13 min 54 s before). cron-ticks.yml is deleted (D-F); the box's systemd timers are the only tick driver. Merge stall: after any merge, call update-branch on every armed PR (merge_train_mode auto is GT-0.4, pending the Glue session's four checks).
- **Plan:** `docs/plans/build-plan.json` is the work queue; Gluecron's handover reads it by `idPrefix` GT (Gluecron CAP-P.3). Gluecron items we wait on: CAP-0.6/0.7 (off-box backup, GT-3.8), CAP-0.8 (outage mode, GT-3.9).
- **Marketplace (D-AH):** publisher verification for crclabs-hq pending GitHub's review; App billing off during the build-out; listing Free-only.

## In flight
- PR 7155 (plan/gt-p3-fold, GT-P.3): `docs/THE-FIFTY.md` is a stub, the 51 moves and the 54 closed Known Issue rows are in `docs/HISTORY.md`, every open ROADMAP row names its GT item. Its gate is green; it is held by Gluecron's static security scan flagging prose in docs/HISTORY.md (Gluecron fix #7159, awaiting Craig). On merge, set GT-P.3 to done with its merge sha.
- PR 7170 (ci/gt-p5-docs-audit, GT-P.5): nightly docs audit, approved on 3f96617d and armed.

Merged 2026-10-27: 7139 and 7141 (token-secret and webhook fail-closed), 7163 (42bbdc47, GT-1.2: one suite step, 834 files and 16,909 tests in 219 s on run 572; gate 19.1 to 11.9 min), 7166 (verify-deploy plain-env pin).

Merged 2026-10-26 evening, each with an independent review on the exact head and a green merge gate: 7101 (8b11f942, GT-3.10), 7103 (03ac2b60, GT-P.2 part 1), 7110 (06b5740c, verify-deploy ahead fix), 7112 (7b0a26c7, ledger), 7130 (197e37bb, GT-P.2 part 2: doc-truth tests, KNOWN_STALE empty), 7131 (dde41d0b, GT-3.11). Production served 8b11f942 at 20:23Z.

**The merge train is on (GT-0.4, done).** 7131 was merged by the train two seconds after its run went green, onto a base that had moved, with no manual update-branch. Arm a PR and it merges itself; update-branch by hand only if one sits on "refused recently".

## Next actions, ranked
1. GT-P.3: land the fold (branch plan/gt-p3-fold, see In flight), then mark it done. The drift items it fixed: GT-0.1, GT-0.6, GT-F.1 and GT-F.2 stay in_progress, each with the exact proof it waits on (regenerated docs/ops/CI-NUMBERS.md for the first two, a live Action run for F.1, the first scheduled mutation run for F.2).
2. GT-P.4: the rulebook rewrite (CLAUDE.md short current truth; the KNOWN_RETIRED hits in tests/retired-names.test.js go with it).
3. GT-P.5: nightly docs-audit workflow calling scripts/ops/doc-truth.js (also widen its bind and cited-path patterns per the 7130 review).
4. GT-1.x (gate waste: install only what is needed, one test pass, parallel jobs, one self-scan), then GT-3.1/3.3, GT-4.x.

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
