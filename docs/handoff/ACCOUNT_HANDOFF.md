# Account handover checklist (ENGINEERING_STANDARD §8)

The repo is the source of truth; this file lists the few things that are
bound to a claude.ai ACCOUNT and therefore must be re-established by the
next account (announced 2026-10-11: ccanty48co → ccantynz). Work state is
NOT here — read `docs/handoff/LEDGER.json` for that, and `CLAUDE.md` +
`docs/ENGINEERING_STANDARD.md` for how we work.

**Secret values never appear in this file — only where each one lives.**
Secrets travel keyboard → settings/platform intake, never through chat.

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

1. Read `CLAUDE.md` end to end, then `docs/DOCTRINE.md`,
   `docs/ENGINEERING_STANDARD.md`, `docs/THE-FIFTY.md`, Known Issues in
   `docs/ROADMAP.md` — the Bible's own session protocol.
2. Read `docs/handoff/LEDGER.json` and act on `nextAction`s in order of
   the merge contract (gates first, then builds).
3. `git fetch gcom main` (the code of record; `origin` is the GitHub mirror) and verify production:
   `curl -s https://gatetest.io/api/platform-status` — the served commit
   should be on main's history.

## 4. Credentials inventory (locations only)

| Credential | Lives at | Needed for |
|---|---|---|
| GitHub access | claude.ai connector (per account) | the mirror push of Gluecron main to GitHub main (the box still pulls it until the origin flip); never PRs, merges or Actions (Craig 2026-10-15) |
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
