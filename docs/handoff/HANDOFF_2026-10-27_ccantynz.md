# Handoff — 2026-10-27, account ccantynz → ccantyusa (ccantynz usage exhausted)

**Read in this order:**
1. [CHATLOG_2026-10-04_to_27_ccantynz.md](CHATLOG_2026-10-04_to_27_ccantynz.md). This is the full conversation: why each decision was made, with Craig's words verbatim.
2. `docs/handoff/LEDGER.json`, for what is open.
3. `docs/plans/build-plan.json`, the work queue. Phase D is the new growth plan.
4. `docs/plans/GROWTH-PLAN-2026-10-27.md`, the prose and research behind phase D.
5. `docs/handoff/briefs/GROWTH-WAVE-1-2026-10-27.md`, the briefs for work that was mid-build.
6. `CLAUDE.md`.

The code of record is **gluecron.com/ccantynz/gatetest**. GitHub `crclabs-hq/GateTest` is frozen, and nobody pushes there. Write PR links in full: `https://gluecron.com/ccantynz/gatetest/pulls/N`.

## Pinned sessions to recreate on ccantyusa (same titles, ⭐ prefix)

Craig keeps the same pinned set on every account. Start each one as a new session with the title below, and point it at its repo's own handoff and ledger.

1. ⭐ Tallrig — CURRENT
2. ⭐ Tallrig vs Cloudflare
3. ⭐ Tallrig - APP
4. ⭐ Tallrig metal-1
5. ⭐ Tallrig vs Vercel
6. ⭐ Tallrig onboarding
7. ⭐ Gatetest ← this one. Opening prompt: `docs/handoff/pins/gatetest-session.md`.
8. ⭐ Gluecron

## State at handoff (2026-10-27 ~16:30Z)

### Main and production

- **Main** is `9ef1eeff` (PR 7246, on top of `2e2a4eb5`). Production deploys from Gluecron main by pull-deploy.
- **Merged on 2026-10-27,** each with an independent review on the exact head and a green gate:
  - 7139, 7141: fail-closed fixes.
  - 7163: GT-1.2, one test pass.
  - 7166.
  - 7170 and 7176: GT-P.5 nightly docs audit, proven on the runner.
  - 7173: GT-3.1 part A. A slow scan is no longer run twice; the worker enforces the budget; a cut-short run reads "partial".
  - 7178: claim token.
  - 7155: GT-P.3, one work queue.
  - 7182 and 7190: ledgers.
  - 7183: GT-3.14, dead-letter at MAX_ATTEMPTS.
  - 7185: GT-3.13, atomic scan-slot cap of 2 with a 30 s heartbeat.
  - 7194: GT-3.16, the queue SQL runs on real PostgreSQL in the merge gate.

### Open PRs and branches

- **https://gluecron.com/ccantynz/gatetest/pulls/7246:** phase D growth plan, decisions D-AK to D-AO, GT-3.16 marked done, and the CI pause. **MERGED**: main fast-forwarded to `9ef1eeff` after an independent APPROVE on that head.
- **https://gluecron.com/ccantynz/gatetest/pulls/7251:** this handoff.
- **`feat/d3-claude-plugin`:** GT-D.3 WIP snapshot `8c4fe219`. Unreviewed and untested, with no PR. Resume from the brief.
- **No work yet** (stopped before writing anything; restart from the briefs):
  - GT-D.4 test-integrity;
  - GT-3.12 part 1;
  - GT-P.4a rulebook.

### Craig's direction (2026-10-27)

- "keep GateTest focused on judgment and let CI stay execution".
- "go where all customers are so growth has minimal effort".
- "a tool that everybody needs, requires and talks good things about".
- The CI-speed work (GT-1.3 to GT-1.7) is **paused** ("wait lets stop the CI work").

He approved the growth plan with four answers, recorded verbatim as decisions D-AK to D-AN:
- the repo goes public after an audit;
- free for public repos;
- the agent definition-of-done gate comes first;
- public grades only on request.

## Waiting on Craig

1. **The pre-publication audit:** `docs/handoff/audits/PRE-PUBLICATION-AUDIT-2026-10-27.md`.
   - Before anything goes public, he must confirm or rotate:
     - the CRON_SECRET once pasted in chat;
     - the AKIA-shaped ID in a test fixture;
     - the docker-compose default Postgres password;
     - a password in history.
   - He decides the public-mirror shape (recommended: a fresh, squashed mirror built from a scrubbed tree).
   - He flips visibility himself.
2. **D-AO:**
   - GT-D.1 install IDs;
   - GT-D.3 public-registry lookups;
   - GT-D.6 Anthropic plugin directory;
   - GT-D.13 Bitbucket and Azure DevOps marketplaces.

   The recommendation is yes to all four.
3. **D-I `NPM_TOKEN`:** needed for any release and for the MCP registry listings.
4. **D-U:** the GitHub App's permissions (`statuses`, `contents:write`), publisher verification, domain verification, and the legal pages that still say DRAFT.
5. **Standing items** from `docs/ops/blocking-on-craig.json`, rendered daily in issue #14778 with the docs-audit section.

## Account-bound things the new account must redo

- **GT-D.10 (the native Gluecron app): the Gluecron session has answered.** Its 2026-10-27 answers are recorded in GT-D.10's `note` in `docs/plans/build-plan.json`. In short:
  - per-repo opt-in already exists;
  - required checks work today;
  - there are no per-install tokens and no app-webhook delivery yet;
  - the shared hook secret is being tightened.

  Gluecron proposed builds A1–A5 on its side, and each needs Craig's go. From the new account, open a new conversation with the Gluecron session so later replies reach you.
- **Scheduled check-ins:** none of this account's are still pending; all have fired.
- **Gluecron MCP and GitHub connectors:** attach them to the new account's environment (`docs/handoff/ACCOUNT_HANDOFF.md` §1).
- **Cloud → Mac messaging:** needs Craig's one-time trusted-device approval again.

## After every pin has saved (Craig, 2026-10-27)

"once all pins have saved we need to make sure all md's and doctrine is up to date". The doc-hygiene pass comes next:
- `node scripts/ops/docs-audit.js`;
- `node scripts/ops/session-end-docs.js`;
- the stale-living-docs list;
- GT-P.4a, the CLAUDE.md rulebook;
- GT-P.4b, DOCTRINE and ENGINEERING_STANDARD against current reality, including the parallel-agents and usage lessons from this session.
