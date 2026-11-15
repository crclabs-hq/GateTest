# Handoff: 2026-11-15, account ccantyusa@gmail.com → ccantynz@gmail.com

Craig stopped all platforms at about 15:10Z on 14 Nov (NZ 15 Nov) because usage on this account is close to its limit, and asked for a full handover and for every session to move to Opus 5.5. No code was written after that instruction; one running review agent was stopped. Read in this order:
1. This note.
2. [The chat history](CHATLOG_2026-11-13_to_14_ccantyusa.md) (314 messages; the long session that restored the merge gate).
3. `docs/handoff/LEDGER.json`, entry `record-session-2026-11-15-handoff-merge-queue-state`.
4. `docs/ops/blocking-on-craig.json` (items dated 2026-11-15).

## State at handoff (measured 2026-11-14T15:07Z)
- Gluecron (Merjax) main is `ba4c0216`; production serves `ba4c0216`. 21 pull requests have merged since the audit baseline `37509146`; re-read `/api/platform-status` before relying on this.
- The merge gate works end to end: the host calls `/api/events/push` with a bearer, GateTest scans, the verdict goes back to `/api/hooks/gatetest`. Both secrets are in place on both sides (names in the ledger entry; values were never in chat).
- The host holds a TEMPORARY rate allowance for our scanner address (1,600 reads a minute). It is to be removed when PR 8653 (one archive request per ref) is live: tell the Merjax lead then.

## The merge queue (auto-merge armed by this session; each has a review recorded on its current head)
8363, 8506, 8514, 8526, 8544 (5efdce69), 8593 (ca5c2be3), 8603 (6c673739), 8604 (7258bbc8), 8613 (c133f6b6), 8614 (9ad30e97), 8640 (02e8b44a), 8642 (f7dda28a), 8660 (5dcfca96). They merge by themselves as the host's CI frees up (six runners for every platform; waits of an hour are normal). Land order that matters: 8642, then 8640, then gatetest-30's 8653.

## Open, not armed
- **PR 8678** (browser launcher listener clean-up, 81cd430c): opened, NO review yet (the reviewer was stopped by the stop instruction).
- **PRs 8541 and 8552**: green and clean, but only delta reviews are confirmed; each needs one full independent review before arming (the stopped reviewer had been asked for these).
- **Built, not pushed as work branches; archived on the host** so nothing is lost:
  - `archive/2026-11-15/fix/hosted-truncated-tree-absence-findings` (f18de399): absence checks report NOT CHECKED on a declared-partial tree. Still owed: heavy suite (3 of 60 files failed, unidentified), the precision corpus run, the final self-scan, and two wiring lines in `scan-executor.ts` / `scan-engine-dispatch.ts` after 8642 and 8653 are on main. Also fix there: the loader excludes lockfiles, so "no lockfile" fires on every hosted tree.
  - `archive/2026-11-15/fix/host-explicit-all-callers` (eeea2288): every caller passes the repo's host; the no-host guess is removed; free preview no longer reads private repos with the server token. Merge main (after 8642) into it, re-run, push once, review.
- Worktrees on this Mac holding those: `/Users/tallrig/gt-wt-trunc`, `/Users/tallrig/gt-wt-host`, `/Users/tallrig/gt-browserfix`.

## Rules learned this session (also in the ledger entry)
- Compare EVERY server-side "update branch" and every pushed merge commit with `git merge-tree --write-tree <old-head> <main>`: on PR 8544 the host's structured merge resolved a conflict git refuses and dropped one line. Identical tree = record it; anything else = read the conflicted files and get a review.
- Arming a PR whose head has had no blocking scan makes the host ask for one (the event id includes the mode); a later verdict replaces an earlier one for the same head. Do not push empty commits to re-trigger a gate: the permission check refuses it, rightly.
- Builders must run the gate's own steps locally, not only the quick suite: the No-Slop diff step, doc-impact, and the "GateTest full scan" command in `.gluecron/workflows/ci.yml`.
- This Mac was at load 60 to 130 with several sessions' agents; timing tests fail under that load. Keep the local checkout merged with main (old wall-clock tests were the cause of repeated stop-hook failures).

## Other sessions
- `gatetest-30` owns PRs 8653, 8637, 8657 and its ledger commits on this docs branch. The Merjax lead (`gluecron-com-82`) is building the "could not judge" handling and a re-request action keyed on a new callback field we owe it: top-level `attribution` ("change" | "base_unreadable" | "no_base") and `coverage`, to ship on top of PR 8640, with contract fixtures under `docs/contracts/git-host/` (theirs are on their main at 84ff1f6e5).

## Model
Craig asked every session to change to Opus 5.5. That is a setting in the session (`/model`), not something recorded in the repo; agent definitions under `.claude/agents/` were not changed.
