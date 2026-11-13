# Account handover checklist (ENGINEERING_STANDARD §8)

The repo is the source of truth; this file lists the few things that are
bound to a claude.ai ACCOUNT and therefore must be re-established by the
next account (moves so far: ccanty48co → ccantynz 2026-10-11, ccantynz → ccantyusa
2026-10-27, ccantyusa → ccanty48co 2026-10-28, note `HANDOFF_2026-10-28_ccantyusa.md`;
accounts are interchangeable and nothing here is specific to one). Work state is
NOT here — read `docs/handoff/LEDGER.json` for that, and `CLAUDE.md` +
`docs/ENGINEERING_STANDARD.md` for how we work.

**Secret values never appear in this file — only where each one lives.**
Secrets travel keyboard → settings/platform intake, never through chat.

**The chat history ships with every handoff (Craig, 2026-10-19: "chat
history should always be included for context").** The ledger says what is
open; the chat log says why and in what order, so the next account reads
the conversation instead of burning tokens crawling for answers. It is
generated, not hand-written, and `tests/chatlog.test.js` fails any
`docs/handoff/HANDOFF_*.md` that does not link an existing `CHATLOG_*.md`.
Design: `docs/plans/HANDOFF_CHATLOG_DESIGN_2026-10-19.md`.

## 0. Outgoing account — before you hand off

- [ ] Generate the chat log from this session's transcript:
      `npm run chatlog -- --account <name>` (writes
      `docs/handoff/CHATLOG_<start>_to_<end>_<name>.md`; add
      `--transcript <file.jsonl>` per extra session). It exits 1 rather
      than write an empty log.
- [ ] Read the generated file before committing it. User messages are
      verbatim and the redactor works by shape, so a secret written as
      plain prose is not caught.
- [ ] Link it from the handoff note (`HANDOFF_*.md`, if you write one) and
      commit both together.
- [ ] Copy your plan-mode file (`~/.claude/plans/*.md`) into
      `docs/handoff/briefs/` with a dated header, and push every local branch
      or uncommitted worktree that is not on Gluecron to an
      `archive/<date>/<branch>` ref (a branch push runs no workflow). The
      container is reclaimed with the account; nothing left there survives.

## 1. Repository access

- [ ] GitHub: connect the account to **crclabs-hq/GateTest** (claude.ai
      Settings → Connectors → GitHub; the org owner grants the repo).
      Verify: `gh api repos/crclabs-hq/GateTest --jq .full_name` answers.
- [ ] Gluecron: the **Gluecron MCP server** must be attached to the
      session environment (it supplies the `gluecron_*` tools and the
      proxy-injected git credential for
      `https://gluecron.com/ccantynz/gatetest.git`). Verify:
      `gluecron_whoami` answers, and a `git ls-remote` of the Gluecron
      remote succeeds from a session.

## 2. What dies with the old account (recreate these)

- [ ] **Scheduled reminders / routines** (send_later, drain check-backs,
      the ~4h quiet estate check). They are account-bound. Recreate from
      the ledger's `watch` entries; the estate check probes
      `gatetest.io/api/platform-status`, `tallrig.com/api/version` and the
      Gluecron main-branch workflow runs. Expected reds are documented on
      the ledger entries (cron-ticks until CRON_SECRET is set;
      empire-smoke until the tallrig-01 ufw ruling).
- [ ] **PR activity subscriptions** (subscribe_pr_activity): re-subscribe
      to any PR being babysat — the ledger's `pr` entries say which are
      open.
- [ ] **Cross-session links**: session ids in old transcripts are dead to
      the new account. The peer platforms are reached by their OWN repos'
      ledgers/documents, not by session id. GateTest's peers: the Tallrig
      platform session and the Gluecron platform session — message them
      afresh from the new account when coordination is needed.

## 3. Session start, every time (any account)

0. If a handoff exists, read the newest `docs/handoff/CHATLOG_*.md` first
   (before anything that costs tokens to rediscover): the decisions and
   Craig's exact words are there.
1. Read `CLAUDE.md` end to end, then `docs/DOCTRINE.md`,
   `docs/ENGINEERING_STANDARD.md`, `docs/THE-FIFTY.md`, Known Issues in
   `docs/ROADMAP.md` — the Bible's own session protocol.
2. Read `docs/handoff/LEDGER.json` and act on `nextAction`s in order of
   the merge contract (gates first, then builds).
3. `git fetch gcom main` (the code of record; `origin`, where it is GitHub, is frozen at `9b42cb60` since 2026-10-12) and verify production:
   `curl -s https://gatetest.io/api/platform-status` — the served commit
   should be on main's history.

## 4. Credentials inventory (locations only)

| Credential | Lives at | Needed for |
|---|---|---|
| GitHub access | claude.ai connector (per account) | customer-distribution surfaces only (App, Marketplace, public Action) — no mirror push: GitHub main is frozen at `9b42cb60` and the box pulls Gluecron main since the origin flip (ledger `codeOfRecord`); never PRs, merges or Actions (Craig 2026-10-15) |
| Gluecron git + API | Gluecron MCP server attachment (per environment) | pushes to the code of record, PRs, review comments, gate runs and `merge_pr` (the merge contract, `docs/handoff/LEDGER.json`) |
| CRON_SECRET | box env + (pending) gluecron.com/ccantynz/gatetest/settings/secrets | cron-ticks schedule |
| GATETEST_ADMIN token | box env only | admin-route proofs (FP-rate, medic board) |
| npm publish | NOT provisioned on Gluecron (ledger: decision-npm-release-path) | @gatetest/cli releases |
| GATETEST_SECRETS_MASTER_KEY | box half pending (install-secrets.sh) | secrets panel |

## 5. Verify the handover worked

- [ ] A fresh session on the new account can: read this file and the
      ledger, dispatch `ci.yml` via the Gluecron tools, read a workflow
      run, push a branch to both remotes, and comment on a GitHub PR.
- [ ] The first session updates the ledger's `asOf` and removes any entry
      that reality has closed — measured, never remembered.
