# Off GitHub — what GateTest still needs from GitHub, and what moved to Gluecron

**Why:** GitHub Actions stopped allocating runners for `crclabs-hq/GateTest` at
about 05:20Z on 2026-10-08. Every Actions-based thing stopped with it: the
merge gate, the deploy check, and the scheduled bots. Craig's call: move
GateTest's CI, deploy source and bots to Gluecron (`gluecron.com`, our own git
host), repository `ccantynz/gatetest`.

**Status words used below**

- **moved** — runs on Gluecron today.
- **ready to switch** — built and tested here; waits on the named Craig step.
- **blocked on Gluecron** — needs a Gluecron feature that does not exist yet.
- **stays on GitHub by design** — a GitHub product sold to GitHub customers.
- **not ported** — GitHub-only mechanics with no Gluecron path yet; listed so
  the gap is visible, not hidden.

Gluecron facts are from Gluecron's own source on its `main`
(`ccantynz/Gluecron.com`), checked 2026-10-08, with file:line.

## Gluecron workflow facts this rests on

| Fact | Evidence (Gluecron repo) |
|---|---|
| Workflows live in `.gluecron/workflows/*.yml`; GitHub-Actions-shaped YAML | `src/lib/push-workflow-sync.ts:41` (`WORKFLOWS_DIR`), `src/lib/workflow-parser.ts:1-27` |
| `on: schedule` is supported: 5-field UTC cron (numbers, `*`, ranges, `/n`, lists; no `@hourly`, no named days/months, no `L W # ?`) | `src/lib/workflow-parser.ts:755` (`extractSchedules`), `src/lib/cron.ts:1-20` |
| Schedules fire from the autopilot tick (about 5 min on prod, so `*/5` is the floor); missed minutes collapse into one run; at most one run per workflow per tick and 50 scheduled runs per tick platform-wide | `src/lib/scheduled-workflows.ts:1-31`, `:49` (`MAX_RUNS_PER_TICK = 50`) |
| A scheduled run builds the default branch's HEAD | `src/lib/scheduled-workflows.ts:277` |
| A push to ANY branch upserts the workflow catalogue (keyed by repo + path), so a schedule on a feature branch is registered at once and fires against main; a run executes the file at its commit and fails `workflow_missing` when main lacks it | `src/lib/push-workflow-sync.ts:190`, `src/lib/workflow-runner.ts:2355` |
| Secrets: `${{ secrets.NAME }}` is substituted in `run:` and in a STEP's `env:` only; job- and workflow-level `env:` are dropped; a missing name stays as literal text | `src/lib/workflow-runner.ts:1308` (`declaredStepEnv`), `:1486`; `src/lib/workflow-secrets.ts:198-205` |
| Secrets are set in the UI (`/ccantynz/gatetest/settings/secrets`); name grammar `^[A-Z_][A-Z0-9_]*$`; org secrets merge under repo secrets | `src/routes/workflow-secrets.tsx:365`, `src/lib/workflow-secrets.ts:17` |
| Steps see `GITHUB_SHA`, `GITHUB_REF`, `GITHUB_REPOSITORY` (= `ccantynz/gatetest`, not the GitHub name), `GITHUB_EVENT_NAME` and `GLUECRON_*` twins; no `GITHUB_OUTPUT`, `GITHUB_ENV`, `GITHUB_STEP_SUMMARY`, `RUNNER_TEMP` | `src/lib/workflow-runner.ts:1265` (`stepGitEnv`) — the only CI variables it exports |
| `workflow_dispatch` inputs reach a step as `INPUT_<NAME>` | `src/lib/workflow-dispatch-inputs.ts:223` |
| Step `if:` (incl. `always()`), job `needs`, matrix and `concurrency` (retires QUEUED runs only) work | `src/__tests__/reland-5634-workflow-env-and-step-if.test.ts`, `src/lib/workflow-parser.ts` (concurrency) |
| `continue-on-error` is parsed but not acted on | `src/lib/workflow-parser-ext.ts:590`; no reader in `src/lib/workflow-runner.ts` |
| Only `run:` steps execute on the shared runner; `uses:` steps (checkout, setup-node, upload-artifact, cache, github-script) are skipped | `src/lib/workflow-runner.ts:1430`, `:2127`; `src/lib/runner-placement.ts:410` |
| Per-step default 10 min; `timeout-minutes` raises it, but no step may exceed 30 min and any run still running after 60 min is reaped | `src/lib/workflow-runner.ts:128`, `:136`, `:576` |
| Runner image: Node 22 / npm 10, bun 1.3, git, curl; 8 CPU, 12 GiB (measured by the dispatched CI run). No Docker in steps. | run of `.gluecron/workflows/ci.yml` on 6fccbea2 |
| Runs API, GitHub-shaped: `GET /api/v2/repos/:o/:r/actions/workflows/:file/runs?head_sha=` → `{ workflow_runs: [{ head_sha, status, conclusion, html_url, … }] }`; a private repo needs a user with read access | `src/routes/api-v2.ts:3383-3450`, `:3247` (`serializeRun`) |
| API auth is a personal access token or a session; PAT scopes are only `repo`, `user`, `admin` (no repository-scoped PAT) | `src/middleware/api-auth.ts:30-127`, `src/routes/tokens.tsx:1003` |
| Deploy tokens (`gcdt_…`, Settings → Deploy keys) are repository-scoped, read-only by default, and work for git over HTTPS only | `src/lib/deploy-keys.ts:250`, `:310`; sole consumer `src/lib/git-push-auth.ts:232` |
| Commit statuses API: reads on a private repo are OWNER-only (not collaborators), so it cannot serve a low-privilege deploy reader | `src/routes/commit-statuses.ts:130`, `:150` |
| `on: push` fires on every push; `on: pull_request` fires only when a PR is opened in the web UI; the required-check name is the workflow `name:` | Gluecron session verification, 2026-10-08 (run bd3fb25f on 6fccbea2) |
| A tag push fires a workflow whose `on.push.tags` glob matches; a filter naming only `tags` never fires on a branch push. The glob knows `*`, `**` and `?` only — `[0-9]` and `+` are literal, so GitHub's `v[0-9]+.[0-9]+.[0-9]+` never matches | `src/lib/workflow-dag.ts:41` (`refGlobMatch`), `:78` (`selectPushWorkflow`), `src/lib/push-workflow-sync.ts:285` (checked 2026-10-16) |
| Outgoing webhooks are signed `X-Gluecron-Signature: sha256=<hmac>` with payload `{branch, oldSha, newSha}` (not GitHub-shaped), 6 retries | Gluecron session verification, 2026-10-08 |
| Gluecron's npm registry (`https://gluecron.com/npm/`) works but has no npmjs proxy | Gluecron session verification, 2026-10-08 |

## Dependency table

### Deploy and merge gate

| What | Where | Status |
|---|---|---|
| Merge gate ("CI — merge gate") | `.gluecron/workflows/ci.yml` (PR #994) | **moved** — every blocking step of `.github/workflows/ci.yml`; proved green on 6fccbea2. **Needs Craig:** on Gluecron, protect `main` with "CI — merge gate" as the required check (the name must match the workflow `name:` exactly); auto-merge is Gluecron's merge train (`automation.mergeTrainMode=auto`). |
| Production deploy source | `scripts/deploy/pull-deploy.sh` | **ready to switch** — accepts `https://gluecron.com/ccantynz/gatetest` beside GitHub, and on that origin deploys only a commit whose "CI — merge gate" run succeeded, pinned to that commit (`docs/deploy/PULL-DEPLOY.md` "Deploying from Gluecron"; `tests/pull-deploy-gluecron.test.js`). **Needs Craig:** the box switch in that section — a deploy token for git and a read PAT for the runs API on the box, then `git remote set-url`. **And a decision:** which host's `main` is the source of truth once the box follows Gluecron (see "Source of truth" below). |
| Repo-scoped read credential for the runs API | — | **blocked on Gluecron** — a deploy token cannot call the API and PATs are account-wide. Worked around with a separate Gluecron user that is only a read collaborator. Feature request: let a deploy token (or a fine-grained PAT) read `actions/runs` of its one repository. |
| Push-side deploy check + "Production deploy stalled" issue | `.github/workflows/deploy-box.yml` (`poll-pull-deploy`), `scripts/ops/deploy-stalled-issue.js` | **not ported** — opens/closes a GitHub issue. Drift is still caught every 30 min by the Gluecron readiness probe (below), as a red run. |
| SSH deploy | `.github/workflows/deploy-box.yml` (`deploy`) | **retired already** — port 22 is closed; the box pulls. |
| Commit status back on GitHub PRs | — | **not built** — Gluecron posts nothing to GitHub. If GitHub PRs still need a green tick from the Gluecron gate, add a last step to `ci.yml` that `curl`s `api.github.com/repos/crclabs-hq/GateTest/statuses/<sha>` with a GitHub token secret (`GITHUB_STATUS_TOKEN`). Only worth it while PRs are reviewed on GitHub. |

### Publishing

| What | Where | Status |
|---|---|---|
| npm `@gatetest/cli`, `@gatetest/mcp-server` | `.gluecron/workflows/publish.yml` (tag push on Gluecron; npm token, no provenance) beside `.github/workflows/publish.yml` (OIDC, provenance) | **ready to switch** — built and tested (`tests/gluecron-publish-workflow.test.js`, `tests/npm-release.test.js`). **Needs Craig:** the npm token and the Gluecron secret, [npm releases](#npm-releases-from-gluecron) below. Until then no release can ship: the GitHub file needs Actions. |
| Public Action `uses: crclabs-hq/GateTest@v1` and the `v1` tag move | `action.yml`; the move was a step of the GitHub `publish.yml` | **stays on GitHub by design** — a GitHub product for GitHub customers. The Gluecron workflow does not move it; it is a manual push to the GitHub mirror after each stable release ([npm releases](#npm-releases-from-gluecron), step 6). |
| Docker images (`ghcr.io/crclabs-hq/gatetest`) | `.github/workflows/docker-publish.yml`, `docker-build.yml` (weekly + PR) | **stays on GitHub by design** — Docker is not available in Gluecron steps; ghcr stays the registry. |
| VS Code / Open VSX extension | `.github/workflows/publish-vscode.yml` (manual; `VSCE_PAT`, `OVSX_PAT`) | **not ported** — plain Node, so it could run on Gluecron as a manual workflow with those two secrets; not needed until the next extension release. |
| WordPress plugin | `.github/workflows/wp-plugin.yml` (zip + checks), zip shipped by `publish.yml` | **stays with publish.yml** — the zip is a GitHub release asset. Its checks are plain Node and could join the Gluecron gate. |
| GitHub release notes / assets | `publish.yml` (`softprops/action-gh-release`) | **stays on GitHub by design.** |

### GitHub products GateTest sells

| What | Where | Status |
|---|---|---|
| GitHub App (installs, push/PR webhooks, commit statuses, PR comments) | `website/app/api/webhook`, `src/core/github-bridge.js` | **stays on GitHub by design** — served by gatetest.io, not by Actions, so it is unaffected by the outage. |
| Marketplace listing + Marketplace webhook | `integrations/marketplace/`, `/api/marketplace/webhook` | **stays on GitHub by design.** |
| Gluecron push events into the scan queue | `/api/events/push`, `src/core/gluecron-bridge.js` | already live (dual host since 2026-04-22). |

### Scheduled bots

Each Gluecron file sits next to its GitHub original, which stays until the
Gluecron one is proven (a later PR removes the GitHub files).

| Bot | GitHub file | Gluecron file | Status | Gluecron secrets |
|---|---|---|---|---|
| Cron ticks (drains the scan queue, runs watches; `*/5`) | `cron-ticks.yml` | `cron-ticks.yml` | **ready to switch** — red until the secret exists, exactly as on GitHub | `CRON_SECRET` |
| Empire smoke (estate uptime; `*/5`) | `empire-smoke.yml` | `empire-smoke.yml` | **ready** — no secrets; report printed to the log (no artifacts) | none |
| Readiness probe (`*/30`) | `readiness-probe.yml` | `readiness-probe.yml` | **ready** — probe + deploy drift; the "deploy stalled" GitHub issue step **not ported** | none |
| Weekly digest (Mon 08:00) | `digest-weekly.yml` | `digest-weekly.yml` | **ready to switch** | `GATETEST_ADMIN_PASSWORD` |
| Nightly quarantine sweep (06:00) | `nightly-quarantine.yml` | `nightly-quarantine.yml` | **ready** — goes red naming a quarantined test that now passes (was: a GitHub issue) | none |
| Fleet crawl (05:53) | `fleet-crawl.yml` | `fleet-crawl.yml` | **ready** — crawl + verdicts; "two misses" escalation **not ported** (GitHub issue + previous run's artifact); crawl step capped at 30 min (was 45) | none |
| Flywheel training (hourly) | `flywheel-train.yml` | `flywheel-train.yml` | **ready** — schedule + manual only (push trigger dropped); no artifacts, metrics in the log | none |
| Dogfood nightly (03:15) | `dogfood-nightly.yml` | `dogfood-nightly.yml` | **partly ported** — marketing-claim check (red on drift) and the single-module self-scans. **Not ported:** the rolling site-stats/precision/changelog PR, the issues, and the full sweep + full scan (the merge gate runs those on every push; together they exceed the 60-min run cap) | none |
| Trainer nightly (03:00) | `trainer-nightly.yml` | — | **not ported** — its whole output is a rolling PR of trainer reports. Needs a Gluecron PR path: a bot write token secret + `POST /api/v2/repos/…/pulls`, and the source-of-truth decision. Also uses `DATABASE_URL`. | (would need `DATABASE_URL`, a Gluecron bot token) |
| Mutation nightly (04:15, 330 min) | `mutation-nightly.yml` | — | **blocked on Gluecron** — a run longer than 60 min is reaped and a step longer than 30 min is killed (`workflow-runner.ts:136`, `:576`). Needs long-run support or a self-hosted runner lane with a higher cap. | — |
| Head to head (Mon 05:00, 420 min) | `head-to-head.yml` | — | **blocked on Gluecron** — same run cap; also needs Python, Semgrep and the CodeQL bundle (not on the runner image), and its output is a rolling PR. | — |
| Blocking on Craig (07:00 + push) | `blocking-on-craig.yml` | — | **not ported** — creates/pins/closes a GitHub issue and commits the rendered markdown back to main. Needs a Gluecron issues path + bot token. | — |
| Pre-listing chase (Mon 09:00) | `pre-listing-chase.yml` | — | **not ported, retire with GitHub** — every item it chases (Marketplace webhook secret, GitHub repo secrets, issue #627 comments) is a GitHub item. | — |
| Post-publish smoke (every 6 h + after publish) | `post-publish-smoke.yml` | — | **partly covered** — the Gluecron `publish.yml` checks after each publish that npm serves exactly the tagged version. **Not ported:** the 6-hourly fresh-install smoke of every channel (`scripts/ops/smoke-published.js`) and its GitHub issue. | — |

**Secrets to set in Gluecron** (`https://gluecron.com/ccantynz/gatetest/settings/secrets`, names only):
`CRON_SECRET` (same value as production), `GATETEST_ADMIN_PASSWORD` (same
value as production), `NPM_TOKEN` (npm releases, below). The merge gate and
the other ported bots need none.

## npm releases from Gluecron

`.gluecron/workflows/publish.yml` publishes `@gatetest/cli` and
`@gatetest/mcp-server` when a release tag (`vX.Y.Z` or `vX.Y.Z-pre`) is
pushed to `ccantynz/gatetest` on Gluecron. The steps are those of the GitHub
`publish.yml`: the tag must equal `package.json`'s version, then install,
`--list`, the full fast suite, then `npm publish --access public` for each
package (skipped when npm already has that version), and after each publish
a check that npm serves exactly that version
(`scripts/release/npm-release.js`).

**What it does not do, and why**

- **No provenance.** The GitHub workflow publishes with `--provenance` through
  npm's OIDC trusted publishing. npm accepts OIDC (and so provenance) only
  from GitHub Actions and GitLab CI, so a Gluecron run authenticates with a
  token and the npm page shows no provenance badge for those versions.
- **No `v1` move, GitHub Release, WordPress zip asset or customer release
  e-mail.** Each lives on GitHub or needs a GitHub token. The `v1` move is
  step 6 below.
- **A pre-release goes to the `next` dist-tag**, not `latest` (the GitHub file
  let npm point `latest` at it).

**Craig's steps (once)**

1. npmjs.com, signed in as the owner of both packages → avatar → **Access
   Tokens** → **Generate New Token** → **Granular Access Token**. Name it
   `gluecron-gatetest-release`. **Packages and scopes:** *Read and write*,
   *Only select packages*: `@gatetest/cli` and `@gatetest/mcp-server`. Tick
   **Bypass two-factor authentication** — without it every publish fails
   `EOTP`, as the token attempts of 2026-07-24 did. Expiration: the longest
   npm offers for a write token, with a reminder to renew before it lapses.
   (npm retired classic "automation" tokens in late 2025; the granular token
   with 2FA bypass is the replacement. Labels are from npm's docs as of then —
   follow the page if they differ.)
2. On each package → **Settings** → **Publishing access**: anything except
   "Require two-factor authentication and disallow tokens". The trusted
   publisher entry for GitHub can stay — it does not block token publishes.
3. Gluecron → `https://gluecron.com/ccantynz/gatetest/settings/secrets` → new
   secret **`NPM_TOKEN`**, value pasted from npm. Keyboard to settings page
   only; never through chat, a file or a commit.
4. **Proof the secret works, before any release:** Gluecron → ccantynz/gatetest
   → Actions → **Publish to npm** → the **Run** button. It queues the run
   on `main` with no inputs (Gluecron event name `manual`), and a `manual` run
   is always a dry run — it cannot publish, and the page has no `dry_run`
   field to set. Green means: both publish steps print `auth: ok — the token
   publishes as <npm user>` and pack the tarball; both smoke steps print
   `NOT CHECKED — a dry run published nothing`. Red at a publish step names
   the cause (`NPM_TOKEN is not set`, `EOTP`, `E401`, `E403`) and what fixes
   it. Red at **Run test suite** means no publish step ran at all: Gluecron
   skips every step after a failed one, so a red suite blocks the release as
   surely as a bad token. The suite has to pass on Gluecron's runner, which
   exports `GITHUB_SERVER_URL=https://gluecron.com` and `GITHUB_ACTIONS=true`
   into every step — a test that reads a `GITHUB_*` variable without setting
   it turns every release red (PR #6543 fixed the one that did).

**Each release**

5. Bump `package.json` (and `packages/mcp-server/package.json` if the proxy
   changed), add `docs/releases/vX.Y.Z.md`, merge. Then tag the merged commit
   and push the tag to Gluecron:
   `git tag vX.Y.Z <sha> && git push gcom vX.Y.Z`.
   The run is done when both smoke steps print `ok — npm serves …`; confirm by
   hand with `npm view @gatetest/cli version`.
   **Finishing a release that stopped part-way** (for example one that failed
   `E403` on the MCP package, or ran before `NPM_TOKEN` existed): press
   **Re-run** on that tag's run. A re-run keeps the original ref and has no
   inputs, so on a release tag it publishes only what npm is missing (both
   publish steps are idempotent). A re-run of the **Run button's** dry run (on
   `main`) stays a dry run, and a re-run of a dispatch that passed
   `dry_run: true` keeps that input and stays a dry run. **Caution:** a re-run of
   a dispatch that passed *no* inputs carries none, and Gluecron does not tell it
   from a re-run of a tag push, so Re-run on an API/MCP dispatch *with `dry_run`
   omitted whose ref was a release tag* publishes. It only publishes a real release tag whose version matches
   `package.json`, and what npm already has is skipped, but it is a publish —
   do not press Re-run on a tag-ref dry run expecting another dry run.
   **A real publish without pushing a tag** (rare): the Run button cannot do
   it — it has no ref and no inputs. Dispatch through the API/MCP with the
   full ref and the input, e.g. the `gluecron_trigger_workflow` tool with
   `filename: "publish.yml"`, `ref: "refs/tags/vX.Y.Z"` (the full form: a bare
   `vX.Y.Z` is read as the branch `refs/heads/vX.Y.Z`) and
   `inputs: {"dry_run": false}`; the same body to
   `POST /api/v2/repos/ccantynz/gatetest/actions/workflows/publish.yml/dispatches`.
6. **Stable releases only — advance the Action tag on the GitHub mirror**
   (after the mirror has the commit):
   `git tag -f v1 vX.Y.Z && git push -f origin refs/tags/v1`.
   Never push `v1` to Gluecron: the workflow's `v*` filter admits it and the
   preflight refuses it (`not a release tag`), leaving a red run.

The GitHub `publish.yml` stays until GitHub is retired. If the same tag ever
reaches both hosts with Actions alive, the second run finds the version on
npm and skips it.

**Credentials for the box** (files on the box, not Gluecron secrets — see
`docs/deploy/PULL-DEPLOY.md`): a Gluecron deploy token (git fetch) and a
read collaborator's PAT (runs API).

## Before the schedules fire: they register from any branch

Gluecron registers a workflow the moment any branch containing it is pushed,
and fires schedules against `main`'s HEAD (facts table). So pushing this
branch to Gluecron registers the eight schedules immediately; until the files
are on Gluecron's `main`, each fire ends `workflow_missing` without running a
step (no secrets read, nothing called). Merging to Gluecron's `main` ends
that; so does disabling those workflows in Gluecron's Actions UI. Once on
`main`, cron-ticks and digest-weekly stay red until their secret is set —
deliberately, as their GitHub originals did.

**Two such registrations are ALREADY failing** (measured 2026-10-11): ids
`48526966-5739-4c05-801f-ab88cda6f840` and
`fbe027be-309f-4ac9-ade9-dd7654fde75a`, each red with `workflow_missing`
every ~5 minutes since 2026-10-10 (~576 failed runs/day combined) — stale
registrations from an earlier branch push. The registration catalogue is
keyed repo+path, so merging this PR fixes them ONLY if its workflow paths
match the registered ones. **Post-merge verification step (owner of this
PR's merge):** after Gluecron `main` carries these files, confirm the two
ids stop failing on the next scheduled fire; if either still fires
`workflow_missing`, its registered path no longer exists in this tree and
it must be disabled in Gluecron's Actions UI by id.

## Source of truth

Today Gluecron's `main` is GitHub's `main` plus the Gluecron CI commit, and
PRs are reviewed and merged on GitHub. The moment the box deploys from
Gluecron, production follows **Gluecron's** `main`. Before switching, Craig
decides one of:

1. **Gluecron primary**: merge on Gluecron (merge train), mirror Gluecron →
   GitHub for the public Action, npm releases and the Marketplace; or
2. **GitHub primary, Gluecron CI**: keep merging on GitHub and mirror
   GitHub → Gluecron on every push, so the Gluecron gate and the box see the
   same commits (the gate's result does not reach GitHub PRs unless the status
   step above is added).

The deploy code works either way; only which `main` moves differs.
