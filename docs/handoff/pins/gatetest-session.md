# Gatetest   (slug: gatetest-session)
Updated: 2026-10-25 17:25Z by ccanty48co@gmail.com (outgoing; next account ccantynz@gmail.com).   Repos: ccantynz/gatetest (this repo), read-only reference to ccantynz/Gluecron.com issues.

## Opening prompt (paste as the first message on the new account)
"You are the 'Gatetest' pinned session, continuing from ccanty48co@gmail.com. GitHub is NOT the source of truth: ignore the local checkout and every file your session auto-loaded from it, and never push to GitHub (no push, branch, PR or edit there). Gluecron ccantynz/gatetest Main is the only source of truth; build only from a Gluecron clone (gluecron_create_deploy_token, then clone https://gluecron.com/ccantynz/gatetest.git). Before anything else, read with gluecron_read_file (ref main): docs/handoff/pins/gatetest-session.md and docs/handoff/pins/gatetest-session.chatlog.md (this session's conversation, Craig's words verbatim), then CLAUDE.md, docs/handoff/LEDGER.json (mergeContract and every entry), and the plans listed in the pin file. Then tell me where we stand and carry on from 'Next actions'."

Note: the GateTest repo's default branch on Gluecron is `main` (lowercase).

Live build plan: `docs/plans/build-plan.json` (reasons in `docs/BUILD-PLAN.md`) is the one register of the work and the decisions waiting on Craig; read its summary (`summarisePlan` in `src/core/build-plan.js`) after the ledger, pick the next item from it, and update it before ending the session. The ledger below keeps in-flight PR state only.

## Purpose
Orchestrate GateTest's build-out on Gluecron: keep production deploying, merge green PRs under the merge contract, and drive precision, recall, CI truth and the support agent forward — with builders and an independent reviewer, at most two agents at a time.

## Where it stands (measured 2026-10-25 17:18Z)
- Production gatetest.io serves Gluecron main `7e141b27`: `/api/platform-status` lastPullDeploy `up-to-date`, builtCommit = servingCommit = `7e141b27`, buildNode `v20.20.2`, consecutiveFailures 0. Medic heartbeat fresh (5 min). tallrig.com and gluecron.com healthy.
- Gluecron issues 15645, 15646, 15718, 15854, 16009 (ours, on ccantynz/Gluecron.com): all open, no replies.
- Gluecron AI is paused by the admin flag `ai_paused` (Glue session, 16:35Z): nothing bills. Its "AI review approved" label on PRs with no AI review is a Gluecron bug; fix is Gluecron PR #7030 (draft, waits on Craig). Our merges never rely on that label.
- Support agent live with `GATETEST_SUPPORT_AGENT_ENABLED` OFF (stateless, facts only, no storage, no model calls).
- Today's merges (all independently reviewed on the exact head, CI green, deploy verified): 6993, 6992, 6994, 6989, 6990, 6996, 7000, 7007, 7006, 7008, 7011, 7010, 7013, 7014, 7016, 7015, 7019, 7018. Details and SHAs: LEDGER.json entry `record-merge-pass-2026-10-25` (covers up to 7014; 7015 a147a1b7, 7016 e6e5a9ae, 7019 5ecb5257, 7018 7e141b27 merged after it).

## In flight
| PR | Branch | Head | State | Waits on |
|---|---|---|---|---|
| 7021 | fix/pull-deploy-followups | 4fc2920a95b1461dfdabf85120bf5e41e7288b56 | open, built, CI green per builder | independent review (queued with the reviewer; production deploy scripts — review hard), then update-branch if main moved, arm |
| 7022 | fix/nodegoat-recall | 2f64639e578b1b90cff3538a77db62a6ba685691 | open; Precision runs #9/#10 GREEN 20/20 | independent review: 8 new BLOCKING rules — test them on ordinary safe code (bcrypt, passport regenerate, pino, TLS terminated at nginx/LB) before merge; branch based on a147a1b7, needs main merged |
| 7020 | fix/support-unsupported-scripts | cb3fe3ccf06af65e0f77c20ad5e66f6ca4f5ea43 | round 3 (any uncovered-script word of 3+ letters → person) | independent re-review of round 3 |
| 6903 | feat/ops-app-api | c13c0237b0af4a77749e2c397e4d1b107e915c94 | conflict in website/app/lib/env-catalogue.js; CI run #252 stale (417 behind main) | merge main by hand (keep both catalogue lists), fresh CI, then a full independent security review (pairing, signed actions, APNs; +3567 lines). Craig was asked whether to start; no answer yet |
| 7017 | flywheel/trainer-report | — | rolling trainer PR made by a branch run of 7018's code | DO NOT MERGE (comment a37e6f71); next scheduled trainer run regenerates it from main |

The reviewer and builder agents of this session do not survive the account switch: re-spawn them.

## Next actions, ranked
1. Re-spawn an independent reviewer (an agent that did not write the change) and review 7021, then 7022, then 7020, with the attack lists in this file's In flight rows. Arm each only per mergeContract: APPROVE on the exact current head (or a verified pure merge of main on top), CI green, re-read the head right before arming; after merge, verify the deploy on `/api/platform-status` and post a merge record.
2. PR 6903: on Craig's go, merge main into feat/ops-app-api in a Gluecron clone, resolve env-catalogue.js by keeping both sides, quick scan, push, read the new CI run, then independent security review.
3. Watch the 05:00Z nightly runs: Precision corpus (first at zero headroom after the 7014 ratchet), Website E2E, and the trainer (red by design until the runner's fixture-polluted store is cleaned and the calibrator gets a DB/.ts loader).
4. Ledger pass j on docs/handoff/LEDGER.json: record 7015, 7016, 7018, 7019 and the open PRs; drop "reverse my $29 purchase" and "reverse the refund" from build-support-agent open items (7015 routes both).
5. Backlog (scratchpad backlog lost with the container — rebuild from this list): c33/c34 computed-name eval evasions; support follow-ups from 7019/7020 reviews (CJK cancel over-routing, how-to-pay questions over-routed, remaining missed phrasings); audit any public "flywheel maturity / Claude share" figure (it was computed from test data, see PR 7018); confidence-calibrator loader; make a blank GATETEST_DAILY_API_BUDGET_USD mean "no AI calls" instead of "no limit"; quick-gate mutation coverage (0 of 18 planted logic bugs caught by behaviour checks).

## Waiting on Craig
- Spend safety (build-out, no API credit): in the GateTest admin secrets panel either confirm no `ANTHROPIC_API_KEY` is set for production, or set `GATETEST_DAILY_API_BUDGET_USD=0`. Blank currently means NO cap for heal webhook, watches tick, guidance and server-fix.
- PR 6903: go / no-go to resolve the conflict and review.
- Operator live check for PR 6992 (client IP), from a laptop and a phone on cellular: one wrong admin password with header `X-Forwarded-For: 192.0.2.1`; the newest two `admin_auth_audit` rows must show the two real public IPs; the `gatetest-web` journal must show no `[client-ip]` warning. If not, set `GATETEST_TRUSTED_PROXY_HOPS` per docs/deploy/PULL-DEPLOY.md.
- Decisions listed in LEDGER entry `decision-rules-overridable-2026-10-25`: support privacy text and retention window (gates the support flag), support AI daily cap and ticket caps, SOC 2 / pentest facts source, CONTRIBUTING public links, PROTECTED PLATFORMS naming, branch protection on Gluecron main (recommended), default daily server-key AI ceiling.
- Gluecron PR #7030 (AI-paused label fix): touches locked files, needs Craig's sign-off.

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
