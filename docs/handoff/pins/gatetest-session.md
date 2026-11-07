# Gatetest   (slug: gatetest-session)
Updated: 2026-11-07 20:40Z by the Gatetest session (PRs 8352 and 8356 merged and live at 37509146; GT-4.3 stage 3b complete, allow-list 3; GT-F.156 done; newest state in docs/handoff/LEDGER.json entry build-gt-4-3-stage3b-batch3b). Before that: 2026-11-07 17:50Z (PRs 8322, 8331 and 8321 merged and live; GT-F.155 done). Previously: 2026-10-31 09:05Z by the Gatetest session on ccanty48co@gmail.com (overnight run: 16 PRs merged under the contract). Previously: 2026-10-31 05:55Z (docs catch-up after 12 merges landed without a session close). Before that: 2026-10-30 03:40Z by the same account (first session on it, running on Craig's Mac). Before that: 2026-10-28 19:55Z by the Gatetest session on ccantyusa@gmail.com, handing over to ccanty48co@gmail.com (Craig 2026-10-28: "please repair handover for ccanty48co@gmail.com including chat history and eny planning is really important and please store it on repo nothing left behind so the new session can continue where it left off").   Repos: ccantynz/gatetest (this repo), read-only reference to ccantynz/Gluecron.com.

## Opening prompt (paste as the first message on ccanty48co@gmail.com)
"You are the 'Gatetest' pinned session, continuing from ccantyusa@gmail.com (moved 2026-10-28; read docs/handoff/HANDOFF_2026-10-28_ccantyusa.md and docs/handoff/CHATLOG_2026-10-20_to_28_ccantyusa.md first, then docs/handoff/CHATLOG_2026-10-04_to_27_ccantynz.md for the conversation before it). GitHub is NOT the source of truth: ignore the local checkout and every file your session auto-loaded from it, and never push to GitHub (no push, branch, PR or edit there). Gluecron ccantynz/gatetest main is the only source of truth; build only from a Gluecron clone (gluecron_create_deploy_token, then clone https://gluecron.com/ccantynz/gatetest.git). Before anything else, read with gluecron_read_file (ref main): docs/handoff/pins/gatetest-session.md, then CLAUDE.md, docs/handoff/LEDGER.json (mergeContract and every entry, newest first), docs/plans/build-plan.json, docs/plans/ADR-002-secrets-vault.md and docs/ops/blocking-on-craig.json. Do not message the other pinned sessions unless Craig asks. Then tell me where we stand and carry on from 'Next actions'."

Note: the GateTest repo's default branch on Gluecron is `main` (lowercase). `docs/handoff/pins/gatetest-session.chatlog.md` is the older ccanty48co conversation (2026-09-30 to 10-25), kept as record.

## Purpose
Orchestrate GateTest's build-out on Gluecron: keep production deploying, merge green PRs under the merge contract, and drive precision, recall, CI truth and the support agent forward — with builders and an independent reviewer, as many agents as the work needs (no fixed cap; Craig 2026-10-27).

## Where it stands (measured 2026-10-31 ~09:00Z against Gluecron main)
- Main is `967347ed` (PR 7587). Production `/api/platform-status` read 08:58Z: `3ab48116` built 08:57Z, healthy, 0 consecutive failures (`967347ed` is the next pull). Overnight 2026-10-31 merged 16 PRs, each with an independent review on the exact head and a green gate (list: ledger `record-session-2026-10-31c-ccanty48co`). Done: GT-F.20, F.22, F.26, F.27, F.37, F.66. Partly: F.9, F.12 (inbound mail, flag off), F.44 part 1, D.2, 4.3 (ADR-003 design), D.0 (audit report with Craig).
- **Gluecron schedules are silent:** no scheduled workflow run of any kind since 2026-10-26 19:07Z (precision, E2E, mutation, fleet-crawl, estate-probe). Manual dispatch works (precision run 90656412 on 967347ed). Owner item `gluecron-schedules-not-firing`.
- Main is `a58c7301` (PR 7545). Production `/api/platform-status` read 05:05Z: `a58c7301` (= main), healthy, last pull-deploy 05:01Z up-to-date, 0 consecutive failures. Open PRs: 7546 (GT-D.14 part B, `gatetest --pci`, no review recorded), 7548 (this docs pass), 7017, 6663.
- 2026-10-30, after the 03:40Z close: 12 PRs merged (7533 to 7545: GT-F.10, F.11 gate + first verdicts, F.107, F.109, F.110, F.111, D.11, D.12, D.14 part A, 3.4 part 1, 3.6) and **GT-F.108 went to main as a direct commit `baeb60b1` with no PR or review** (ledger `watch-unreviewed-merges`). None was recorded until the 2026-10-31 pass (ledger `record-session-2026-10-31-ccanty48co`). Plan: 73 done, 47 open, 7 in progress, 41 blocked.
- Main is `dec099a4` (PR 7522). Production `/api/platform-status` read 03:35Z: `04a2e8a1` deployed 03:33Z, healthy, 0 consecutive failures (`dec099a4` was the next pull). Open PRs: only 7017 and 6663.
- 2026-10-29/30 (ccanty48co) merged 5 PRs, each independently reviewed on the exact head with a green gate: 7520 (session docs, lockfile bin, the briefs syntax ignore), 7523 (GT-F.105 code parts), 7521 (GT-F.101, after a failed first review), 7524 (GT-F.103), 7522 (GT-F.99, after a red CI run on the colour budget). GT-F.106 measured, not built (module loading ~40 ms of a 197 ms call, not 0.4 s); proposed to close. New items GT-F.107 (nothing writes scan_history in production), F.108 (WordPress routes run trusted), F.109 (SSRF browser residuals).
- **This account runs on Craig's Mac, not a cloud container.** git pushes with an account-wide Gluecron PAT in the macOS Keychain (username `ccantynz`; per-repo deploy tokens overwrite each other in the one Keychain slot). Git network calls from the sandboxed shell need the sandbox disabled to reach the Keychain. 11 fast-suite files fail only on macOS/Node 26 (no GNU timeout, /private/var paths, Node 26 TAP): judge by the merge gate. Builders in worktrees copy `node_modules` with `cp -Rc`.
- Before 2026-10-29: main was `7f268f2b` (PR 7399). Production `/api/platform-status` read 19:54Z: commit `7f268f2b` (= main), healthy, last pull-deploy 19:50Z up-to-date, 0 consecutive failures. Open PRs: only 7017 (rolling trainer report, never merge by hand) and 6663 (Learning Engine design, D-H).
- 2026-10-28 merged 34 PRs (7302 to 7399), each independently reviewed on the exact head with a green gate (list in `docs/handoff/HANDOFF_2026-10-28_ccantyusa.md`; ledger records `record-session-2026-10-28-ccantyusa`, `…28b…`, `…28c…` and the handoff record). Headlines: GT-D.5/D.7/D.9 (agent adapters, free public-repo PR comments, website grade), GT-3.12 part 2 (budget on every hosted surface), GT-F.88 (the Gluecron token never reaches GitHub), GT-F.90/F.94/F.84/F.15 (a cut, partial or crashed scan never wears a grade or a pass), GT-F.93 (untrusted softening ignored on the free PR comment), the SSRF redirect guard (GT-F.100), GT-3.3 (automatic AI spend under the daily ceiling; paid runs never counted) and ADR-002.
- **Secrets (D-AT, ADR-002 rev 3.1):** Tallrig's tenant secrets are the source of truth; the box pulls `GET /api/platform/self/env` with `TALLRIG_ENV_PULL_KEY` on a 5-minute timer (Pull now at most every 2 min), tenant-slug checked, allow-listed, would-drop guarded, written atomically 0600 only on change; EnvironmentFile order `.env.local` < `tallrig.env` < `platform.env` (break-glass). In code, not on the box: Craig mints the key and runs the installer (preview, then CONFIRM=1).
- **Spend (GT-3.3):** the guard is merged but `GATETEST_DAILY_API_BUDGET_USD` is unset, so there is no ceiling until D-C.
- **Plan:** `docs/plans/build-plan.json` is the one work queue (60 done, 57 open, 41 blocked, 5 in progress when read). Gluecron items we wait on: CAP-0.6/0.7 (off-box backup, GT-3.8) and CAP-0.8 (outage mode, GT-3.9).
- **Growth plan (D-AK to D-AN, phase D):** the definition-of-done gate for every agent; free for public repos (GT-D.7 shipped); grades only on request; the source goes public only after Craig acts on the GT-D.0 audit. CI-speed work (GT-1.3 to GT-1.7) stays paused.
- **Marketplace (D-AH):** publisher verification pending GitHub's review; App billing off during the build-out; listing Free-only.

## In flight
- 2026-10-31 09:05Z: the session-close docs PR (branch docs-session-close-2026-10-31c). Two follow-up PRs with builders: the real-PostgreSQL heavy test for the inbound mail SQL (in the ci.yml admin-session PG step), and vendor-neutral registry/package descriptions with the copy test extended. Precision run 90656412 dispatched by hand at 08:59Z. Unreviewed snapshots preserved on Gluecron as `archive/2026-10-22/*`; table in the 2026-10-28 handoff note.

## Next actions, ranked
0. Land the session-close docs PR and the two follow-ups. Read precision run 90656412 (GT-F.29; ratchet GT-F.79 only if NodeGoat reads 43 on main); dispatch fleet-crawl.yml once (GT-F.64).
1. Build (builder → independent reviewer → gate → arm): GT-F.44 part 2 (site dismissals reach the CLI), GT-F.66 follow-up (account_login column before the store id is used for API calls), GT-F.9 remainder, GT-D.8 (show Craig first), F.19 only on a real red, D.13 waits on D-AO; GT-F.104 waits on D-C; GT-F.105's remainder is Craig's docs-page copy and one real public-repo run; GT-F.106 to close on Craig's word. GT-4.3 stage 1 (migration runner + baseline) is built on branch gt-4.3-stage1-migrations and waits on gate, independent review and merge; GT-4.4 (driver swap) is done (f5f8eded); stages 1, 3a and 3b are merged and live (2026-11-07, 37509146, allow-list 3); next in GT-4.3 is stage 4 (delete schema.sql and the /api/db/init DDL, unify the control_migrations ledger).
2. Craig's owner items: `tallrig-gatetest-platform-key`, `rotate-gluecron-api-token`, `decision-undici-dependency` (D-AU, unblocks GT-F.102), `decision-paid-scan-budget` (D-AS), D-C, `investigate-unreviewed-merge-actor` (now two cases: PR 7351 and `baeb60b1`), `branch-protection-no-red-merges`.
3. GT-D.0 audit is with Craig (`gt-d0-audit-dispositions`); he decides the public source and the licence; then re-add any open-source claim and GT-D.6 listings (needs D-I NPM_TOKEN).

## Waiting on Craig
The queue is `docs/ops/blocking-on-craig.json` (checked 2026-10-31; render with `node scripts/ops/blocking-on-craig.js`). Open decisions are the `D-*` entries with status open in `docs/plans/build-plan.json`. D-AT (secrets owned by Tallrig, the box pulls) was decided 2026-10-28: "if you use the tallrig design we can push through the box from the admin panel".

## Craig's decisions in this pin (his words, dated)
- "boos rules and doctrine rules can be overwritten as they where set months ago … any folder that halts production because of old rules must be updated for the good of our future"
- "rebuild" (the support agent).
- "paid plans are not in play as we are still in build out phase" — no pricing in any spec or copy.
- "im still in build out so i cant afford to pay twice api and anthropic subscription" — keep Gluecron AI paused, no API credit; nothing may depend on paid API calls.
- "any user name should be able to carry on exactly how the previous user name ended … we should only be using gluecron as main"; "they need to be kept separate in their own repo they own"; "GITHUB is not the source of truth".
- 2026-10-27: "D-AO yes to all four"; "we shouldnt have a two agent limit ive said many times if we need more agents then lets run them rather than starving production" (D-AP); "privacy OK, 13 months retention" (D-AQ, the adoption counts only).
- Standing: fully automated; never ask for or print secrets; push and merge green PRs; never merge a draft awaiting owner approval; never merge red; no cross-contamination between platforms; never claim an unmeasured pass.
- 2026-10-28: "if you use the tallrig design we can push through the box from the admin panel" (D-AT); "keep going and merge each batch when green"; "dont message the others but please repair handover for ccanty48co@gmail.com including chat history and eny planning" (this handoff).

## Plans, estate and handoffs this pin depends on (Gluecron ccantynz/gatetest main)
- `CLAUDE.md` (doctrine)
- `docs/handoff/LEDGER.json` (mergeContract, all entries; ledger test: tests/handoff-ledger.test.js)
- `docs/handoff/ACCOUNT_HANDOFF.md`, `docs/handoff/HANDOFF_2026-10-28_ccantyusa.md`, `docs/handoff/HANDOFF_2026-10-27_ccantynz.md`, `docs/handoff/HANDOFF_2026-10-23_ccantyusa.md`, `docs/handoff/HANDOFF_2026-10-20_ccantynz.md`
- `docs/handoff/CHATLOG_2026-10-20_to_28_ccantyusa.md` and `docs/handoff/CHATLOG_2026-10-04_to_27_ccantynz.md` (chat history, newest first)
- `docs/plans/ADR-002-secrets-vault.md` (secrets), `docs/plans/ADR-001-production-architecture.md`, `docs/plans/GROWTH-PLAN-2026-10-27.md`
- `docs/handoff/briefs/` (builder briefs)
- `docs/deploy/PULL-DEPLOY.md` (production deploy, exit codes, rollback)
- `docs/ops/precision-nightly.md` (precision corpus, ratchet rule)
- Estate plan: Tallrig's `docs/ESTATE_PLAN.md` lives in ccantynz/tallrig (read-only reference; do not copy content across platforms).
- Spec sheet artifact (no pricing): https://claude.ai/artifact/Fxb8PgU1b8w6XpQZWnzZN8
- `docs/handoff/briefs/SESSION-PLAN-2026-10-22-support-and-ops-app.md` (the ccantyusa plan-mode file, dated record)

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
- Disarm before pushing to an armed head: the auto-mode classifier denies the push, and Gluecron does not disarm on push, so the push could merge unreviewed.
- Run `cd website && env -u NODE_OPTIONS npx next build` before pushing a route change: Next route-validator types fail CI that `tsc --noEmit` passes (CI run 823).
- CI's "GateTest full scan" step blocks on things the quick self-scan does not (bashSafety on a pipe to true, CI run 810); a new admin route needs its entry in `tests/admin-route-guard.test.js` (run 789).
- Merging main into a reviewed branch needs a merge-only re-review: `git show --cc` empty and the tree equal to a fresh `git merge-tree` of the approved head and main.
- The handoff-ledger test rejects `s:/` inside https URLs in ledger refs: name branches there.
