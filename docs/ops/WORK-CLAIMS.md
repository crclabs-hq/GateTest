# Work claims — the medic and Claude sessions never work on the same thing

Craig, 2026-10-01: *"all we need is to make sure we don't overlap running code
from different ends as in medic and anthropic subscription running both on
both platforms."* Then: *"build it with the gluecron leases."*

Two kinds of actor write to Craig's repositories:

| Actor | Runs on | Branches |
|---|---|---|
| **medic** — the autonomous site medic (jarvis-platform; Tallrig's own medic on box B) | its own API key, on a schedule | always `medic/…` |
| **session** — a Claude Code session on Craig's subscription | Craig's account | anything except `medic/…` |

Both follow the same rule on every platform (GitHub and Gluecron repos):

> **Before you start a change, take a lease on every file you will edit — and
> on red main if you are fixing red main. If any lease is held, do not start.**

## The lease store: Gluecron agent leases

Gluecron already has exclusive leases (`src/lib/agent-multiplayer.ts` in
`gluecron.com/ccantynz/Gluecron.com`): one active lease per exact
`(target_type, target_id)`, enforced by a partial UNIQUE index, so two actors
can never both win. An expired lease frees itself on the next acquire. They are
reached through Gluecron's MCP endpoint (`POST https://gluecron.com/mcp`,
JSON-RPC `tools/call` `gluecron_acquire_lease` / `gluecron_release_lease`,
Bearer token with `repo` scope).

### Target keys (one convention for every platform)

| target_type | target_id | Meaning |
|---|---|---|
| `repo-path` | `<host>:<owner>/<repo>:<path>` | this file is being changed |
| `repo-main-red` | `<host>:<owner>/<repo>` | this actor is fixing red main — nobody else chases it |

`<host>` is `github` or `gluecron`. Examples:
`github:crclabs-hq/GateTest:website/app/lib/sales-pause.js`,
`gluecron:ccantynz/tallrig:apps/api/src/domains/registrar.ts`,
`github:crclabs-hq/GateTest` (main-red).

Leases match on the exact string, so a change claims every file it edits.

### Rules

1. **All or nothing.** Acquire in sorted order; if any target is held, release
   what you took and back off. `scripts/work-claims.js` does this.
2. **Three answers, never a false "free".** `acquired` (go), `held` (do not
   start — someone else has it), `not_checked` (no token / no session / API
   down — never read as free). A medic that gets `not_checked` skips its
   sweep; it never assumes the coast is clear. A **session** that gets
   `not_checked` says so and runs the hand check (below) instead of stopping.
   (Until 2026-10-25 a session also had to stop; with the agent sessions
   not yet created, every acquire answers `not_checked`, so that rule
   stopped all session work.)
3. **Duration covers the PR's life** (default 3 hours). A lease cannot be
   renewed while active — if the work runs longer, release and re-acquire
   between steps. Release on merge or close.
4. **The medic yields.** If a session holds a file, the medic leaves it alone
   until the next sweep. Sessions are a person's live intent; the medic is
   background maintenance.
5. **One owner for red main.** Whoever holds `repo-main-red` fixes it; the
   other actor does not open a second fix PR.

### The hand check — a session on `not_checked`

It **detects a collision after the fact; it does not replace the lease.**
Once `work-claims-agent-sessions` is done (`docs/ops/blocking-on-craig.json`),
the lease comes first and this check is only the fallback for an outage.

1. **Draft PR first, before any edit:** open the PR as a draft on the
   repo's host with every file you will edit listed in its body. The draft
   is the claim other actors can see.
2. **Then compare:** list every open PR, drafts included, and compare their
   changed-file lists (and the file lists in their bodies) with yours.
3. **The earlier PR wins:** if a PR opened before yours touches any of the
   same files, yours yields — close it, or narrow it to files nobody else
   touches.
4. **Record it in the PR body:** the check time (UTC), the PR numbers
   compared, and "no overlap" — or the overlap and how it was resolved.
5. **Re-check before asking for review**, and record the second check the
   same way.

## Commands

```bash
# before starting (exit 0 acquired · 3 held · 2 not checked)
node scripts/work-claims.js acquire --host gluecron --repo ccantynz/gatetest \
  --files website/app/lib/a.js,website/app/lib/b.js [--main-red] [--hours 3]

# after the PR merges or closes
node scripts/work-claims.js release --leases <id>,<id>
```

Names: the script reads `MERJAX_API_TOKEN` and `MERJAX_BASE_URL` first (default
`https://merjax.com`) and still accepts the old `GLUECRON_API_TOKEN` and
`GLUECRON_BASE_URL` as compatibility aliases (`src/core/git-host-config.js`
`merjaxEnv`); the old names below keep working.

Env: `GLUECRON_API_TOKEN` (repo scope, never printed), `WORK_CLAIM_AGENT_SESSION`
(this actor's Gluecron agent-session id), optional `GLUECRON_BASE_URL`.

## The CI backstop

**Runs nowhere today (2026-10-25).** `.github/workflows/work-claims.yml` ran
`scripts/pr-overlap-check.js` on every GitHub pull request; GitHub Actions
has not run since 2026-10-08 and PRs are on Gluecron. Its port is
**portable** (`docs/ops/off-github.md`, row `work-claims.yml`: read
`GITHUB_API_URL` instead of the hard-coded GitHub API). What it did, and
will do once ported — it compares this PR's files with every other open PR:

- a **medic** PR that overlaps an open **session** PR **fails** (the medic yields);
- any other overlap **passes with a warning** naming the other PR;
- an unreadable GitHub API is reported as **not checked** and passes — the
  backstop must never block merges on an API blip (Forbidden #25).

Once ported it holds even if an actor forgets to take leases. Until then
the hand check (above) is the backstop.

## One-time setup (Craig)

1. With a Gluecron token that has **admin** scope, create two agent sessions —
   `gluecron_create_agent_session` with name `medic` and name `claude-sessions`
   (one per actor; Tallrig's medic can share `medic` or get its own). Keep each
   session's **id**. The one-time token it also returns is not needed for leases.
2. Put the ids where each actor reads them:
   - medic (jarvis box, its env file): `WORK_CLAIM_AGENT_SESSION=<medic id>` and a
     `MERJAX_API_TOKEN` (alias `GLUECRON_API_TOKEN`) with `repo` scope;
   - Claude sessions (cloud environment env vars): `WORK_CLAIM_AGENT_SESSION=<claude-sessions id>`
     and `MERJAX_API_TOKEN` (alias `GLUECRON_API_TOKEN`).
3. In jarvis-platform, make the medic use `medic/` branches and call
   `scripts/work-claims.js acquire` (or the same two MCP calls) before each fix,
   skipping anything `held` or `not_checked`.

Until steps 1–2 are done, `work-claims.js` answers `not_checked`
(`docs/ops/blocking-on-craig.json` `work-claims-agent-sessions`); with the
CI backstop not ported, the hand check is the only protection.
