# Off GitHub — every GitHub workflow, where it runs, and what is not on Tallrig yet

**Why:** GitHub Actions stopped allocating runners for `crclabs-hq/GateTest`
at about 05:20Z on 2026-10-08. Craig's call (2026-10-11): GateTest's CI,
deploy source and bots run on Merjax (formerly Gluecron) (`merjax.com`, our own git host),
repository `ccantynz/gatetest`. Craig, 2026-10-15: "stop focusing on GitHub
— we run on Merjax for repo and Tallrig for anything else". GitHub
(`crclabs-hq/GateTest`) main is FROZEN at `9b42cb60` (2026-10-12) and no
longer synced; the production box pull-deploys Merjax main since its
origin flip (`docs/deploy/PULL-DEPLOY.md`; measured 2026-10-23, ledger
`codeOfRecord`). GitHub stays the customer distribution channel (App,
Marketplace, public Action, npm provenance).

**Last updated:** 2026-12-16 (added shallow-clone unshallow step to Merjax `publish.yml` so `stale-doc-check.js` has full git history on depth-1 release runners; previously GT-F.327 added compiled `dist/` build and strict proprietary tarball audit steps — `npm run build:dist`, `scripts/sync-lib.js --check`, `scripts/generate-module-loader-map.js --check`, compiled CLI `--list` verification, and `scripts/release/npm-release.js audit` — to Merjax `ci.yml` and `publish.yml`).

**Recent updates:** GT-F.323: wired fail-closed `precision-copy` lane `scripts/ops/check-precision-copy.js` into the CI fast-fail static gate; GT-F.136: wired fail-closed `ui-taste` lane running `node scripts/ops/ui-taste-check.js --ratchet` against `docs/design/ui-taste-baseline.json` into the merge-gate fast-fail static gate; GT-F.104: the CI fixer reports its measured spend; GT-C.30: added native weekly `statute-watch-weekly.yml` schedule and deduplicated legal-review alert routing; GT-1.3 disk diet phase 2D: `Install all workspaces` passes `INSTALL_WORKSPACES_PRUNE_DIRS="vscode-extension"` to `scripts/install-workspaces.sh` so `vscode-extension/node_modules` is installed, verified, and pruned before `website/node_modules` unpacks while keeping `INSTALL_WORKSPACES_CLEAN_CACHE` at default `0` for full offline cache hits on normal runners; GT-S.20: wired `tests/gt-f124-s20-db-rls-pg.test.js` and `tests/heavy/scan-finding-ids-pg.test.js` into `pg-stores` under `GATETEST_REQUIRE_PG=1` and excluded `tests/gt-f124-s20-db-rls-pg.test.js` from `fast-suite-*` shards; GT-1.3 disk diet phase 2B: `Install all workspaces` reclaims `.gatetest/npm-cache` strictly on exact cache hit plus `vscode-extension/node_modules` safety-net reclaim after `npm ci` lockfile verification; `fast-suite-1`/`fast-suite-2` export `NODE_DISABLE_COMPILE_CACHE=1` when `df -Pm .` < 2048 MB; `scripts/run-tests.js` honors `NODE_DISABLE_COMPILE_CACHE=1` and kills live children to fail fast with exit 2 on `makeTmp` errors; `Website builds clean` deletes website/.next on EXIT alongside `tsc --incremental false` and `browser-tests` website/.pw cleanup.

**Refreshed 2026-10-16 from code, not from the 2026-10-11 version of this
page.** Merjax facts are read from Merjax's own `main`
(`ccantynz/merjax.com`) with file:line, and checked against what
merjax.com serves: `GET https://gluecron.com/api/version` answered
`sha 880e73b`, built `2026-10-15T20:12:29Z`, runner tools
`node 22.23.3, npm 10.9.9, python3 3.13.5, pip 25.1.1, php 8.4.26, git,
curl, jq, gcc, make, psql` — and **no `docker`, no `gh`**.

**This page is checked.** `tests/off-github-inventory.test.js` (via
`scripts/ops/off-github-inventory.js`) fails when a file in
`.github/workflows/` has no row below, when a row names a workflow that no
longer exists, when a `moved` row names a `.gluecron/workflows` file that
does not exist, when a `blocked` row names no capability from the
capability table, and when a file cited in the Tallrig table is missing or
shorter than the cited line. Run it alone with
`node scripts/ops/off-github-inventory.js`.

## Status words

| Status | Meaning |
|---|---|
| **moved** | Runs on Merjax from the named `.gluecron/workflows` file. The GitHub original stays until a later PR deletes it. |
| **portable** | Every Merjax capability it needs exists on Merjax `main` today; nobody has written the Merjax file yet. The row says what the port must change. |
| **blocked** | Needs a Merjax capability that does not exist; the `Needs` column names it from the capability table. |
| **stays** | Stays on GitHub by design: a GitHub product sold to GitHub customers, or a channel that only exists there. |
| **retire** | No longer needed. Delete with Craig's OK; nothing replaces it. |
| **native** | Born on Merjax: the first cell is the `.gluecron/workflows` file's own name, there is no GitHub file and never was. The row exists so the inventory stays a complete list of what runs on Merjax. |

A row may be **moved** or **portable** and still name a capability in
`Needs`: that is the part that does not come across yet.

## What changed on Gluecron since 2026-10-11 (why most "blocked" rows moved)

The 2026-10-11 page listed five Gluecron blockers. Four are closed on
Merjax `main`:

| Was blocked on | Now | Evidence (Merjax repo) |
|---|---|---|
| No bot token to open issues / PRs or push | Every job gets a `GITHUB_TOKEN` (`gcwt_…`), widened by `permissions:`; `GITHUB_API_URL` points at Gluecron's GitHub-compatible `/api/v3`. **Measured live:** GateTest run #1711 (Cron Ticks, 2026-10-16T14:52Z) logs `[runner] GITHUB_TOKEN: metadata:read, contents:read`. A push or PR made with the token starts no run (same as GitHub); `workflow_dispatch` is the exception. | `src/lib/workflow-token.ts:437` (`classifyWorkflowTokenRequest`), `docs/RUNNER.md:264`, `:287` |
| 30-min step / 60-min run cap | `timeout-minutes` honoured up to `RUNNER_MAX_RUN_MINUTES`, default **480**; the reaper waits for the declared time | `src/lib/run-timeouts.ts:29` |
| No artifacts, `uses:` skipped | `setup-node` / `setup-python`, `actions/cache`, `upload-artifact`, `download-artifact` (same run) run on the runner; local composites (`uses: ./path`) run | `docs/RUNNER.md:77`, `src/lib/local-composite-actions.ts:99` |
| No `GITHUB_OUTPUT` / `GITHUB_ENV` / `GITHUB_STEP_SUMMARY` / `continue-on-error` | All four work | Merjax `BUILD_BIBLE.md:785`, `src/__tests__/actions-runtime-compat.test.ts` |
| Python / Semgrep / PHP not on the image | `python3` + `pip` and `php` CLI on the image (measured live, `/api/version`) | `docs/RUNNER.md` tool table |
| No repo-scoped read credential for the runs API | Fine-grained repository tokens (`gcft_…`): one repository, per-scope read/write incl. `actions`, expiry ≤ 1 year | `src/lib/repo-tokens.ts`, `drizzle/0186` |

What a port still has to do by hand: `gh` is not on the runner, so every
`gh issue …` / `gh pr …` / `gh api …` step becomes `curl` against
`$GITHUB_API_URL` with `Authorization: Bearer $GH_TOKEN`; a script that
hard-codes `https://api.github.com` (e.g. `scripts/pr-overlap-check.js:50`)
must read `GITHUB_API_URL` instead. An unknown third-party `uses:` is
**skipped, not failed** (`src/lib/uses-dispatch.ts:20`), so a port must never
rely on one — it would pass having done nothing.

A tag push fires a workflow whose `on.push.tags` glob matches; a filter
naming only `tags` never fires on a branch push. The glob knows `*`, `**`
and `?` only — `[0-9]` and `+` are literal, so GitHub's
`v[0-9]+.[0-9]+.[0-9]+` never matches: a port filters on `v*` and checks
the tag's shape itself (`src/lib/workflow-dag.ts:41` (`refGlobMatch`), `:78`
(`selectPushWorkflow`), `src/lib/push-workflow-sync.ts:285`; checked
2026-10-16).

## Public Action distribution (PR 6535, decided 2026-10-16; PR 6546)

The public Action `uses: crclabs-hq/GateTest@v1` and the `v1` tag move:
**decided 2026-10-16 (Craig); Not live yet.** The published action is a thin
public repository on Merjax (`action.yml` + `scripts/run.sh` running
`npx -p @gatetest/cli gatetest …`; no engine), named in
`vendor/thin-action/SOURCE.json` (`https://gluecron.com/crclabs-hq/GateTest`,
tag `v1`), then mirrored to GitHub for the Marketplace. It is built locally
(directory `gatetest-action`) and has never been pushed: Merjax cannot yet
create an org-owned repository, `https://gluecron.com/crclabs-hq/GateTest`
returned HTTP 404 on 2026-10-20, and `@v1` is served as before.
`tests/thin-action-sync.test.js` keeps its inputs in step with the root
`action.yml`. `publish.yml` still moves `v1` on this repository until the
GitHub mirror sequence in `docs/marketplace/THIN-ACTION.md` is done.

The thin action ships nothing of its own: a customer gets whatever
`@gatetest/cli` on npm carries. The helper steps it needs — `gatetest grade` /
`comment-summary` / `ci-fix` / `suggestions` / `track-non-fixable`, the step
table in `src/core/action-steps.js` — are in the package from the release
after 1.62.0 (PR 6546 lists the scripts in package.json `files`; the helpers
post to the host in `GITHUB_API_URL`, GitHub or Merjax, so the thin action
needs no host switch).

**Needs the next `@gatetest/cli` release.** 1.62.0 on npm has none of the
helper steps, so until a release carries them the thin action prints "not
available in this version" for the grade, the PR summary comment, auto-fix,
inline suggestions and issue tracking. Release path: `publish.yml` (above;
waits for GitHub Actions), or the Merjax tag-push publish workflow (PR g2)
once Craig sets `NPM_TOKEN` in Merjax secrets. Then the thin action calls
the same `gatetest <step>` lines `action.yml` calls and pins
`cli-version.txt` to that release.

## Workflow inventory

One row per file in `.github/workflows/` (28 on 2026-10-16), plus one
**native** row per workflow born on Merjax with no GitHub twin. Test-enforced.

Every remote `uses:` in both `.gluecron/workflows/` and `.github/workflows/`
names a 40-hex commit SHA with a `# vX.Y.Z` comment, never a mutable tag
(GT-S.4, 2026-11-15); `tests/own-workflows-pinned.test.js` fails on any
unpinned line. Only `./` local actions are exempt.

| GitHub workflow | Status | Gluecron file | Needs | What it does and what is left |
|---|---|---|---|---|
| `action-dogfood.yml` | **stays** | — | — | Runs the public Action (`uses: ./`) the way a GitHub customer does. What it proves is GitHub's runtime and GitHub's PR-comment token, so it only means something on GitHub. |
| `ai-ci-fixer-remote.yml` | **stays** | — | `G-THIRD-PARTY-ACTIONS` | The GitHub App's CI fixer for CUSTOMER repos, dispatched by `website/app/api/scan/ci-fix/route.ts:37`; mints an App installation token with `actions/create-github-app-token`. A GitHub App product. Calls the model provider directly (Tallrig table). Since GT-F.104 the run reports its measured token use to `/api/scan/ci-fix/reconcile` with a per-run token (`src/core/ci-fix-spend.js`); only a shortfall over the dispatch estimate is booked, and usage above the cap is booked at the cap and flagged. Known limits: a holder of that run's token can post one small early report that suppresses the later real one (one booking per run and sha); the frozen GitHub repo's copy of this workflow declares only 5 inputs, so a dispatch there answers 422, is retried without the new inputs, and stays on the estimate. |
| `ai-ci-fixer.yml` | **blocked** | — | `G-WORKFLOW-RUN-TRIGGER` | Fires on a failed run of GitHub's `ci.yml` workflow (named "GitHub mirror CI (frozen 2026-10-12; not the merge gate)" since 2026-11-19, "CI" before) — which is no longer the gate, so on GitHub it now watches a non-gate. On Merjax it needs `on: workflow_run`. Its `gh api` rate check becomes `curl`. Calls the model provider directly (Tallrig table). |
| `blocking-on-craig.yml` | **moved** | `.gluecron/workflows/blocking-on-craig.yml` | `G-ISSUE-PIN` | Validates `docs/ops/blocking-on-craig.json`, then keeps ONE open `craig-only` issue in step with it (`scripts/ops/blocking-on-craig.js --sync-issue` over the REST API, no `gh`); on push to main touching the queue files (or the docs-audit scripts), daily 07:00 UTC, and manual. **Also runs the docs audit (GT-P.5, 2026-10-27):** before the sync, `scripts/ops/docs-audit.js` runs every doc-truth checker (`scripts/ops/doc-truth.js`: cadences, bind address, cited paths and links, retired names) plus the living docs in `docs/LIVING-DOCS.json` untouched for 30 days, with no AI call, and `--sync-issue --append docs-audit.md` puts its section in the issue under the queue (no audit file: the issue says `docs audit: not checked`). The audit step cannot fail the sync; a final verdict step turns the run red when the audit exits 1 (findings) or 2 (not checked). No new schedule: this daily run is the nightly audit. Permissions are `issues: write` and `contents: read`: the audit deepens the shallow checkout with the job token, which without `contents: read` gets "Repository not found" (dispatch run 636f55f2, 2026-10-27). The job installs nothing, so the audit step unsets the token after the fetch, then `scripts/ops/docs-audit-deps.js` writes a lockfile holding only `js-yaml`'s closure copied from `package-lock.json`, and `npm ci --ignore-scripts` installs it into a temp prefix on `NODE_PATH` (a tarball whose hash differs from ours is refused); if that fails, the cadence section says NOT CHECKED (dispatch run 4c699da0; review of PR 7176). Not carried over: **no commit of the rendered markdown to main** (the Gluecron file's header: which host's main is the source of truth is undecided; render on demand with `--markdown`), and **no pin** — Gluecron has no pin endpoint (`G-ISSUE-PIN`). Exits 3, red, with `NOT CHECKED` when the token is missing, refused or the host unreachable. The GitHub original stays beside it until this one is proven. |
| `ci.yml` | **moved** | `.gluecron/workflows/ci.yml` | — | Merge gate: every blocking step (#994). Pure (`reuse-results: true`), `speculative: true` (starts preview CI on branch push before PR open), and zero `concurrency:` group so Merjax Parallel Prefix Speculation and Stacked Batches stay unlocked (stale queued PR runs are auto-superseded natively). After the merge-base check and before the static gate, "Full PR commit range for trailer guardrails (G7)" deepens a shallow checkout (`git fetch origin main --unshallow`) so guardrail G7 reads `Loc-Justification` trailers on every commit of the PR, not only the tip, and prints the commit range and trailer count it will read; a failed deepen is printed, and G7 itself stays the gate. Restores a workspace-local npm cache (`.gatetest/npm-cache`, already gitignored and walker-excluded, step id `npm-cache`) before `scripts/install-workspaces.sh` (invoked with `INSTALL_WORKSPACES_PRUNE_DIRS="vscode-extension"` so `vscode-extension/node_modules` is installed, verified, and pruned BEFORE `website/node_modules` unpacks while leaving `INSTALL_WORKSPACES_CLEAN_CACHE` at its default `0` so normal runners retain offline cache hits and tight-disk `< 1536 MiB` runners auto-switch inside the installer; also uses `--no-package-lock` for lockfile-less workspaces so CI never leaves untracked lockfiles), then reclaims `.gatetest/npm-cache` strictly when `steps.npm-cache.outputs.cache-hit` is `true` (preserving cache population on miss while freeing ~600-800 MB) and runs an idempotent `rm -rf` safety net on `vscode-extension/node_modules` (~250-350 MB, unused by any merge-gate step) before static checks, tests, and build. Next (GT-F.327), "Build compiled dist/ and verify proprietary tarball audit" runs `npm run build:dist`, `scripts/sync-lib.js --check`, `scripts/generate-module-loader-map.js --check`, verifies the compiled CLI bundle loads with `--list`, and runs `scripts/release/npm-release.js audit` once before the static gate, parallel test shards, and `package-smoke` so concurrent shards see the compiled tarball layout with zero race conditions. **Fast-fail static gate + concurrent lanes:** after the compiled bundle audit, a dedicated fail-fast `run-lanes.js` step (`--max-parallel 4`) runs `tsc` (`--incremental false` so no `tsconfig.tsbuildinfo` is written to disk), `lint`, `modules-load` (`scripts/ci/check-modules-load.sh`), `secrets` (`scripts/ci/check-key-shapes.sh`), `stale-doc` (`scripts/ops/stale-doc-check.js`, GT-F.150 living-doc date lag and dead-reference gate), `ui-taste` (`scripts/ops/ui-taste-check.js --ratchet` against `docs/design/ui-taste-baseline.json`, GT-F.136 downward-only UI taste ratchet), `precision-copy` (`scripts/ops/check-precision-copy.js`, GT-F.323 anti-hand-typed precision/recall/FP figure gate), and `sovereign-oracles` (`scripts/adversarial-probes.mjs`, `demos/sovereign-100k/run-demo.js`, `scripts/ci/verify-merge-group-guardrails.mjs` invoking `scripts/build-goal-proof.mjs` and `scripts/enforce-goal-guardrails.mjs --mode=ci`, verifying each PR merge commit individually on multi-PR `merge_group` batches while keeping single-PR budgets strict on `pull_request`) so static/type/lint/guardrail failures abort in under 35 s. Next, "Independent checks as concurrent lanes (tests, heavy files)" packs each 2-seat (`maxSteps: 2`) 8-core runner at `--max-parallel 2` (GT-1.3 + GT-1.5): the broken Chromium `actions/cache` step (runtime directory website/.pw with expression key and 279 MB archive over the 100 MiB cap) and top-level Chromium setup step are removed so Slots 1 & 2 immediately run `fast-suite-1` (`--shard 1/2 --concurrency 3 --timeout 60000`) and `fast-suite-2` (`--shard 2/2 --concurrency 3 --timeout 60000`) concurrently via deterministic round-robin sharding (`scripts/lib/test-shards.js`) with `--exclude` on the four real-browser test files plus `tests/gt-f124-s20-db-rls-pg.test.js` (so the PG16 RLS proof never runs silently without `GATETEST_REQUIRE_PG=1`) and **0 MB** of Chromium downloaded (each shard checks `df -Pm .` and exports `NODE_DISABLE_COMPILE_CACHE=1` when free space is `< 2048 MB`, honored by `scripts/run-tests.js`, which also kills in-flight children and exits 2 immediately on `makeTmp` errors such as `ENOSPC`), capping peak concurrency strictly at `3 + 3 = 6` workers per job (never running 2 shards alongside `pg-stores`). Once the two non-browser shards drain, Slots 1 & 2 drain `browser-tests` (the only merge-gate lane that runs `scripts/ops/playwright-chromium.sh install && probe` with `GATETEST_REQUIRE_BROWSER=1` over `tests/browser-required-ci.test.js`, `tests/mcp-eyes-tools.test.js`, `tests/mobile-clipped-text.test.js`, and `tests/not-checked-live-table.test.js`, with an `EXIT` trap deleting runtime directory website/.pw on pass or fail before self-scan and `next build`) and the six sibling heavy lanes in LPT order: the real-PostgreSQL lanes `pg-stores` (`--concurrency 2`: `admin-session-store-pg`, `support-inbound-pg`, `installation-store-pg`, `noise-dismissals-pg`, `control-core-pg`, `db-backup-pg`, `db-migrate-pg`, the ADR-015 console core PG files, `tests/gt-f124-s20-db-rls-pg.test.js`, and `tests/heavy/scan-finding-ids-pg.test.js`, each starting its own throwaway PostgreSQL on a private unix socket with `GATETEST_REQUIRE_PG=1`) and `pg-queue` (`scan-queue-real-postgres.test.js`), `app-server-untrusted` (`tests/heavy/app-server-no-exec.test.js` and `tests/heavy/app-server-untrusted.test.js`), `ci-templates`, `package-smoke`, and `inert-sweep`. Each lane keeps its own env, log, exit code, and timeout; failing lanes never cancel sibling lanes and the step fails naming each failing lane. After the test lanes, a `run-lanes.js --timeout-ms 1200000` step (`unified-self-scan`, GT-1.4) runs `scripts/ci/unified-self-scan.js` (`scripts/lib/first-party-cli.js --suite full --confidence-threshold 0.95 --parallel` once into a private temp `GATETEST_REPORT_DIR` outside the checkout, skipping `cveFeed`, module 125 OSV.dev live advisories, which runs for customers and in `dogfood-nightly.yml`) with 20-minute timeout + 30 s heartbeat and derives the `quick` self-scan verdict at confidence >= 0.70 (including deferred `security:secret:*` checks) via `src/core/unified-suite-derivation.js`, enforcing both gates without running the 42 quick modules twice. It remains one job (one runner seat), pipes `scripts/run-tests.js` through `tee` with `2>&1` and `PIPESTATUS[0]` for runner heartbeat visibility, and runs `Website builds clean` last because prebuild writes tracked files (with an `EXIT` trap deleting build directory website/.next on pass or fail). Left on GitHub only: SARIF upload to GitHub code scanning (`github/codeql-action/upload-sarif`) and the advisory heavy-tests job. <!-- retired-ok: .gluecron/workflows is the compatibility directory name --> |
| `ci-numbers.yml` | **native** | `.gluecron/workflows/ci-numbers.yml` | — | GT-0.2: regenerates `docs/ops/CI-NUMBERS.md` from the Gluecron runs API (`scripts/ci-numbers.js`); weekly schedule (Mondays 06:30Z; thinned on 2026-11-21 to keep scheduled runs under the 60 a day ceiling) plus `workflow_dispatch`. Gluecron schedules have not fired since 2026-10-26, so dispatch is the working path. It prints the page into the run log and does not commit it (no bot write path yet); a number the API cannot give is NOT CHECKED and the run is red. Its job token needs `permissions: actions: read` to list runs (Gluecron's job-token allowlist); with `contents: read` alone the runs API answered HTTP 403 (issues #22344, #22821). |
| `cron-ticks.yml` | **retire** | — | — | **Deleted from Gluecron 2026-10-26 (Craig, decision D-F; GT-0.6).** It drained the scan queue and ran the watches every 5 min (two POSTs: `/api/scan/worker/tick`, `/api/watches/tick`) as an off-box secondary driver: 288 runs a day on the shared CI lane. It had turned green by 2026-10-26 (the `CRON_SECRET` was set), but the box's own systemd timers (`scripts/deploy/systemd/gatetest-tick.timer`, `gatetest-watches.timer`) are the driver, and the estate probe's readiness steps catch a dead queue. The GitHub original stays only as the frozen mirror. |
| `deploy-box.yml` | **retire** | — | — | SSH deploy: port 22 is closed and the box pulls (`scripts/deploy/pull-deploy.sh`). Its push-side stall check is covered by the Merjax readiness probe's drift step; its "deploy stalled" issue could be added there with the workflow token. |
| `digest-weekly.yml` | **retire** | — | — | **Deleted from Gluecron 2026-11-21 (bug hunt).** Measured cause of the stall since 2026-10-08: the Gluecron cron never fired (its stored schedule list was never populated, see the file's own 2026-10-31 note), and the POST needed the production admin password as a Gluecron secret, a cross-platform secret ADR-007 forbids. The box timer `scripts/deploy/systemd/gatetest-digest.timer` (schedule in the unit file) now POSTs `/api/digest` with the `CRON_SECRET` bearer through `tick.sh`; the route sends at most one digest per repository per ISO week (`digest_sends`, migration 0007). |
| `docker-build.yml` | **blocked** | `.gluecron/workflows/docker-build.yml` | `G-DOCKER` | Ported, and **red by design until a runner carries the `docker` label**: `runs-on: [self-hosted, docker]`, `docker build` with no push, start the image, ask `/api/health`. Rootless docker in CI steps shipped on Gluecron 2026-10-18 (#6551) but is opt-in, and per the file's header no runner holds the label yet and a runner needs rootless podman (a box step pending with Craig). **On demand only (GT-0.1, 2026-10-26):** the weekly schedule (Mon 04:30 UTC) is removed — every scheduled run was red by design and failed in about 5 s (measured on the Gluecron runs API, run of 2026-10-26T04:34Z), so it bought one guaranteed-red run a week and no information. The file stays because the image is a shipped surface (the README tells customers to `docker run ghcr.io/crclabs-hq/gatetest`); the inventory has no `retired` status (`retire` means "delete with Craig's OK"), so the row keeps `blocked`. A `pull_request` trigger blocked every PR it touched, so schedule and trigger are both restored when a docker runner exists (the file lists the paths). **Not ported, not run anywhere:** the `docker compose config` step (`docker compose` is unsupported in Gluecron steps). |
| `docker-publish.yml` | **stays** | — | `G-DOCKER` | Publishes `ghcr.io/crclabs-hq/gatetest`, the image the README tells customers to `docker run`. ghcr is the public registry by design; a move would also need Docker. |
| `daily-full-scan.yml` | **native** | `.gluecron/workflows/daily-full-scan.yml` | — | Craig 2026-11-21: the full suite, uncapped, on this repo every day at 07:40 UTC and on dispatch, signed report verified with `gatetest verify-report`, uploaded as an artifact, RED on a crash, an unsigned or unverified report, files not read, or a blocking finding on main. Needs no secrets (a per-run signing key). Runtime, meaning of red and the copy-ready template for other platforms: `docs/ops/daily-full-scan.md`. |
| `dogfood-nightly.yml` | **moved** | `.gluecron/workflows/dogfood-nightly.yml` | — | Marketing-claim check and single-module self-scans moved. The single-module self-scans include `cveFeed` since 2026-11-19 (the merge gate skips it; see `ci.yml`). **Portable remainder:** the rolling site-stats PR and issues (workflow token, `pull-requests: write`, then `workflow_dispatch` the gate on the branch because token-made PRs start no run) and the full sweep (fits the 480-min cap). |
| `e2e.yml` | **native** | `.gluecron/workflows/e2e.yml` | — | The website Playwright matrix (512 tests / 21 files on 2026-10-24) nightly at 04:00 UTC and on dispatch (`subset` full/matrix/system, `workers`, `probe_only`), against a production build, **non-blocking** and red by design: anything that did not run (Chromium install or launch, build, server, results) is `NOT CHECKED` and the verdict step is red; no stored secrets. Born on Gluecron 2026-10-24 — never had a GitHub file. The first dispatch (`probe_only=true`) is the runner's Chromium probe and seeds the browser cache. The log prints each distinct failing assertion (message, throwing line, projects), not only the test's name. The `website-e2e` artifact is trimmed towards 80 MB (`scripts/ops/e2e-artifact-bound.js`: the largest `test-results/` files are left out first and counted in the log; error contexts, the JSON results, the summary and the Playwright log always stay, even when they alone are larger), because run 39's 332 MB was refused (HTTP 413) while the `continue-on-error` upload step read `success`; the real limit is not measured. The verdict does not claim the upload happened: it says the artifact holds the evidence only if the Upload evidence log names no refusal, and a green night whose upload was refused stays green. Page: [e2e-nightly.md](e2e-nightly.md). <!-- retired-ok: the workflow directory keeps its compatibility name --> |
| `empire-smoke.yml` | **moved** | `.gluecron/workflows/estate-probe.yml` | — | Estate uptime, now the **Empire** steps of `estate-probe.yml` (every 3 hours, with the readiness and medic probes; merged 2026-10-26, GT-0.1). Report in the log; `upload-artifact` now works if wanted. The box timer is the tight cadence. |
| `estate-probe.yml` | **native** | `.gluecron/workflows/estate-probe.yml` | — | ONE run every 3 hours (:11) in place of three: **Readiness** (production probe, deploy drift, JSON report, the "Production deploy stalled" issue — the old `readiness-probe.yml`), **Empire** (estate uptime with one retry, JSON report — the old `empire-smoke.yml`) and **Medic** (the medic's OUTSIDE monitor, docs/ROADMAP.md KI #119 phase 2 rung d: `GET gatetest.io/api/medic/heartbeat`, red unless the last sweep is fresh — the old `medic-heartbeat.yml`, born on Gluecron 2026-10-23, never had a GitHub file). Each probe is its own step; every step after the first runs under `if: always()` so one red never hides the next, and the run is red when any step is. Merged 2026-10-26 (GT-0.1): 144 scheduled runs a day became 48. The old run names end at the merge; nothing in this repo looks a run up by them (the ops app matches only "merge gate"). The issue step keeps its own `GITHUB_TOKEN` env and the job asks for `issues: write` only. |
| `fleet-crawl.yml` | **moved** | `.gluecron/workflows/fleet-crawl.yml` | — | Crawl + verdicts moved. **Portable remainder:** the "two misses" escalation read the PREVIOUS run's artifact; Merjax's `download-artifact` is same-run only (`docs/RUNNER.md` built-ins table), so the port keeps the miss count in the escalation issue instead. |
| `flywheel-train.yml` | **moved** | `.gluecron/workflows/flywheel-train.yml` | — | **Daily at 02:20 UTC** since 2026-10-26 (GT-0.1; it ran hourly, 24 full installs a day). Mines mutations, replays the flywheel, cleans fixture-polluted `fix-attempts.jsonl` via `scripts/ops/clean-fix-attempts.js --apply`, runs the honest `confidence-calibrator` check, and prints a fail-closed `Verdict — what was NOT checked` (exactly one `NOT CHECKED` reason when `DATABASE_URL` is unset on Merjax). <!-- retired-ok: .gluecron/workflows is the compatibility directory name --> |
| `head-to-head.yml` | **portable** | — | — | Weekly corpus vs other scanners, 420 min. Fits 480; Semgrep installs with `pip`; the CodeQL CLI bundle is not on the image and is downloaded per run (size and time not measured on Gluecron). Rolling PR via the workflow token + `workflow_dispatch` of the gate. |
| `answer-keys.yml` | **native** | `.gluecron/workflows/answer-keys.yml` | — | Born on Merjax (ADR-034 stage 1; no GitHub file). The labelled answer-key precision scorer, nightly at 05:30 UTC and on dispatch (`dataset` input): provisions the pinned optional `typescript` peer from `website/package.json` into an isolated scratch prefix (`.gatetest-answer-keys/ts-peer`, exposed via `NODE_PATH` and cleaned up after scoring) so TypeScript keys parse honestly, then `scripts/answer-key-precision.js` fetches pinned OWASP Benchmark (Java, Python) and Juice Shop coding-challenge data into a scratch cache outside the checkout, scores every mapped rule (TP/FP/FN/TN, precision, recall, 95% lower bound) and uploads `results-<date>.json`. Three states: a key that failed to fetch, verify its checksums and licence, or scan is `NOT CHECKED`, and a failed control marks its numbers untrusted; both are red. Non-blocking, like `precision.yml`. **Not verified:** that Merjax registers the cron from this file (the first scheduled run decides, as for `precision.yml`). <!-- retired-ok: .gluecron/workflows is the compatibility directory name --> |
| `holdout-weekly.yml` | **native** | `.gluecron/workflows/holdout-weekly.yml` | — | Born on Merjax (ADR-034 section 2, tier 7; no GitHub file). The weekly UNSEEN holdout, Sunday 02:00 UTC and on dispatch (`shards` 1-5): `scripts/holdout-scan.js` clones the 30 repositories of `reliability-corpus/holdout/list.json` at their pinned SHAs into a scratch cache outside the checkout and runs the full suite and every audit pack over each, writing the raw JSON and SARIF reports plus a manifest (url, sha, checkout path) for the judging harness. Findings are not failures; a repository that could not be fetched or scanned is `NOT CHECKED` and the run is red on purpose. Non-blocking, like `precision.yml`. **Not verified:** the per-repository wall-clock on the shared pool (the first dispatch measures it) and that Merjax registers the cron from this file. <!-- retired-ok: .gluecron/workflows is the compatibility directory name --> |
| `heavy-nightly.yml` | **native** | `.gluecron/workflows/heavy-nightly.yml` | — | EVERY `tests/heavy/*.test.js` nightly at 07:20 UTC and on dispatch, with `GATETEST_REQUIRE_PG=1`, **non-blocking**: installs, builds the website once, then runs the files in three round-robin shard steps plus the CI-templates file alone (each file capped at 10 minutes, that one at 15; every step `if: always()` so one red hides nothing). Born on Gluecron 2026-11-01 — never had a GitHub file. Why: the merge gate runs only the heavy files it names, so `admin-signed-in-smoke.test.js` failed on main for a day after GT-3.4 PR-b (`c9614c96`) with no workflow noticing. `tests/heavy-coverage.test.js` fails the fast suite for any heavy file no workflow runs. The admin smoke now signs in against a real PostgreSQL through `tests/helpers/neon-http-shim.js`. |
| `holden-mercer-gate.yml` | **retire** | — | — | Gate for an external "Holden Mercer" dashboard's `claude/**`, `holden/**`, `hm/**` branches. Last task file in `.holdenmercer/tasks/` is dated 2026-05-06; nothing in code dispatches it. Needs Craig: confirm the dashboard is gone. |
| `holden-mercer-task.yml` | **retire** | — | — | That dashboard's 6-hour agent loop: commits with `GITHUB_TOKEN`, calls the model provider directly (`holden-mercer-task.yml:63`). Same Craig confirmation. |
| `mutation-nightly.yml` | **moved** | `.gluecron/workflows/mutation-nightly.yml` | — | **Born again on Gluecron 2026-10-26: from 2026-10-08 mutation ran in no gate** (`quick` defers it, the Gluecron merge gate passes `--skip-module mutation`). Nightly at 06:02 UTC and on dispatch (`max_mutants`, `budget_minutes`): `bin/gatetest.js --module mutation --format json`, 400-minute job, three-state verdict (no score = `NOT CHECKED`, score under 80 = `FAIL`, both red; a run that stopped at its cap prints `SAMPLE`). The port fixed what the GitHub file never did: it left `timeBudgetMs` at the module's 120 s default and the runner's 10-minute heavy-module timeout in force (so the "uncapped" nightly was a two-minute sample), wrote a `baselineTimeoutMs` nothing reads, and saved console text as `mutation-run.json`. **Run #6 (2026-10-31, dispatched) measured nothing: the baseline suite failed in the sandbox copy** (the copy lacked tracked files under excluded dirs, a git index, and leaked `GATETEST_REPORT_DIR` into the suite; the 120 s baseline cap was also below this repo's ~125 s suite). Fixed by GT-F.2: the copy carries tracked files and a fresh index, the suite runs in a scrubbed env, `modules.mutation.baselineTimeoutMs` (default 600 s) is now read, and a skipped baseline names its failing tests. A truncated SAMPLE below the threshold is `sample-below` in `classifyScore` (src/core/mutation-engine.js, the one definition): the module reports it as a warning, and this job stays red on it by design because it is a measurement job, not a build. **Not verified:** that Gluecron lets a single step run for hours (precision.yml and fleet-crawl.yml cite a 30-minute step cap; this page says `timeout-minutes` is honoured up to 480): the first run decides, and a stopped step is `NOT CHECKED`, red. **Not ported:** the "score dropped" GitHub issue (`gh` is not on the runner; the red run is the signal). **Module limit, open:** the module walks source files in a fixed order with no rotation or shard option, so a capped run measures the same first files every night. **Evidence since 2026-11-30:** runs 34 and 35 lost their checkout mid-run (run 35 after 9,488 s; cause not proven) and the records in it. The JSON report, the console log, the exit file and the mutant journal (one line per event, written before each mutant runs) now go to a directory of the run's own under `/var/tmp` (`gatetest-mutation-nightly.*`; base `MUTATION_EVIDENCE_DIR`), outside the checkout; the journal is followed into the step log; the collection step copies all four back for the artifact. If the checkout is gone the run step itself is red with `NOT CHECKED` and the last journal event, because no later step can run; a run that did not finish gets that event in its verdict. Directories older than 14 days are removed at the start of a run. The suite runs on copied dependencies with a sandbox-owned HOME and temp directory (`src/core/suite-sandbox.js`); a mutant that computes an absolute path outside the copy, or a process that starts its own session, is not contained, and Windows ends the suite by `taskkill` (not tested). <!-- retired-ok: the workflow directory keeps its compatibility name --> |
| `nightly-quarantine.yml` | **moved** | `.gluecron/workflows/nightly-quarantine.yml` | — | Goes red naming a quarantined test that now passes. |
| `post-publish-smoke.yml` | **portable** | — | `G-WORKFLOW-RUN-TRIGGER` | Installs every published artifact anonymously (npm, VS Code, ghcr, Action listing) every 6 h. The schedule half is portable (anonymous, plain Node; issue via token). The "right after publish" half needs `on: workflow_run`; partly covered meanwhile: the Merjax `publish.yml` checks after each publish that npm serves exactly the tagged version, not the fresh-install smoke of every channel (`scripts/ops/smoke-published.js`) or its issue. |
| `pre-listing-chase.yml` | **stays** | — | — | Chases GitHub Marketplace pre-listing items on GitHub issue 627. Every item is a GitHub item; retire it with the listing work. |
| `publish-vscode.yml` | **portable** | — | — | Manual `vsce` / `ovsx` publish of `vscode-extension/`; plain Node, secrets `VSCE_PAT`, `OVSX_PAT`. Not needed until the next extension release. |
| `publish.yml` | **moved** | `.gluecron/workflows/publish.yml` | `G-THIRD-PARTY-ACTIONS` | npm publish of `@gatetest/cli` and `@gatetest/mcp-server` on a release tag pushed to Merjax (`v*` filter; the preflight admits only `vX.Y.Z[-pre]`): the GitHub file's pre-publish checks plus `npm run build:dist` before the test suite and a pre-publish compiled-bundle and strict proprietary tarball audit (`npm run build:dist`, `scripts/sync-lib.js --check`, `scripts/generate-module-loader-map.js --check`, compiled CLI `--list`, and `scripts/release/npm-release.js audit`), then `npm publish --access public` per package (skipped when npm already has that version) and after each publish a check that npm serves exactly the tagged version (`scripts/release/npm-release.js`; pinned by `tests/gluecron-publish-workflow.test.js`, `tests/npm-release.test.js`). Authenticates with an npm token, so **no provenance** — npm's OIDC trusted publishing accepts GitHub Actions and GitLab CI only; Craig's trade. A pre-release goes to the `next` dist-tag. **Needs Craig:** `NPM_TOKEN` in Merjax secrets ([npm releases from Merjax](#npm-releases-from-merjax)); until it is set every run, dry or tag, is red at the publish step and no release can ship — the GitHub file needs Actions. **Not carried over:** the `v1` tag move for the public Action (a manual push to the GitHub mirror after each stable release, step 6 there), the GitHub Release and its assets (`softprops/action-gh-release`), the WordPress zip asset and the customer release e-mail — each lives on GitHub or needs a GitHub token. The GitHub original stays until GitHub is retired; if the same tag reaches both hosts with Actions alive, the second run finds the version on npm and skips it. <!-- retired-ok: .gluecron/workflows is the compatibility directory name --> |
| `patch-floors.yml` | **native** | `.gluecron/workflows/patch-floors.yml` | — | Born on Merjax 2026-11-21 (GT-S.18): regenerates the Node and Postgres patch floors (`scripts/generate-patch-floors.js`) into a scratch file on dispatch and fails visibly on not checked. No cron: the 60-a-day scheduled-run ceiling is at 59.1. Page: [patch-sla.md](patch-sla.md). |
| `readiness-probe.yml` | **moved** | `.gluecron/workflows/estate-probe.yml` | — | Production probe + deploy drift every 3 hours, now the **Readiness** steps of `estate-probe.yml` (merged 2026-10-26, GT-0.1), including the "Production deploy stalled" issue step. |
| `reliability-corpus.yml` | **moved** | `.gluecron/workflows/precision.yml` | — | **The false-positive gate (Doctrine §2).** Until 2026-10-24 the biggest gap on this page: the Merjax merge gate runs none of it, so from 2026-10-11 a rule change could merge without the corpus. Now nightly at 05:00 UTC and on dispatch (`job` all/known/determinism/real-world, `shards` 1–4): known-good and known-bad corpus (strict), determinism, and the 20-repo real-world corpus as shard steps (a step is capped at 30 min; `--shard k/N`, every repo in exactly one shard), judged by `scripts/ops/precision-verdict.js` — a repo no shard measured is `NOT CHECKED` and the verdict is red. `npm audit` and `unit-tests:run` findings are printed and not judged (not evidence about rule precision). On `job=all`, `scripts/ops/precision-standing-pr.js --apply` regenerates rule standing through `src/core/standing-ratchet-guard.js` (no-op on zero diff, fail-closed `BLOCKED` on any loosening, `NOT CHECKED` on missing token, draft PR on `precision/nightly-standing-update` with zero auto-merge when standing changes, dispatching the merge gate on that branch). **Still not ported:** the GitHub `push`/`pull_request` trigger — on Merjax this is a non-blocking nightly, not a PR gate; the ceiling ratchet stays a whole-corpus run on the merged tree. Page: [precision-nightly.md](precision-nightly.md). <!-- retired-ok: .gluecron/workflows is the compatibility directory name --> |
| `statute-watch-weekly.yml` | **native** | `.gluecron/workflows/statute-watch-weekly.yml` | — | GT-C.30: weekly on Monday at 06:15 UTC and manual statute-watch run (`scripts/ops/statute-watch.mjs --json` + `scripts/ops/statute-watch-alert.mjs`); opens or updates one deduplicated `legal-review` issue on `CHANGED` and a distinct `statute-watch-alert` issue on `NOT CHECKED` without claiming a change; read-only contents + `issues: write`, never commits back to main. <!-- retired-ok: .gluecron/workflows is the compatibility directory name --> |
| `trainer-nightly.yml` | **moved** | `.gluecron/workflows/trainer-nightly.yml` | — | Nightly 03:00 UTC and manual: ingest 30 days of git history, clean fixture-polluted `fix-attempts.jsonl` via `scripts/ops/clean-fix-attempts.js --apply`, run the trainers (pattern-miner, recipe-promoter, regression-test-generator, adversarial-mutator, recipe-auto-promoter, cross-repo-promoter, confidence-calibrator, hacker-news-monitor), then open or update one rolling PR over the REST API (branch pushed with the job token, in a fresh clone under `$RUNNER_TEMP`) and dispatch `ci.yml` on it. **No auto-merge** (the merge contract needs a green gate run and an independent review) and no artifact upload (the reports are committed under `docs/trainer/` in the PR). The publish carries forward only the dated reports main does not have and never rewrites one main already holds (`scripts/ops/trainer-dated-reports.sh`, used by both trainer workflows; a same-day rerun had been writing over main's 2026-10-25 reports, PR 7017). After placing the night's files it runs `pack`: each whole month before the previous calendar month that no test pins is written to `docs/trainer/archive/YYYY-MM.tar.gz` (deterministic `git archive | gzip -n`), extracted and `cmp`-verified file by file, and only then are the loose copies removed; a mismatch fails the run and deletes nothing, and `carry` skips nights an archive on main already covers (GT-F.232, KI 181). Reads `DATABASE_URL` from Merjax secrets — Craig's call, since it is production's credential; unset, the calibrator report is empty and the run goes red with `NOT CHECKED`. The GitHub original stays beside it until this one is proven. <!-- retired-ok: .gluecron/workflows is the compatibility directory name --> |
| `work-claims.yml` | **portable** | — | — | Backstop for the medic/session overlap rule. `scripts/pr-overlap-check.js:50` hard-codes `https://api.github.com`; port reads `GITHUB_API_URL` and runs on Merjax `pull_request` with `pull-requests: read`. |
| `wp-plugin.yml` | **portable** | — | `G-THIRD-PARTY-ACTIONS` | `php -l` over the plugin + the zip build. `php` 8.4 is on the runner; `shivammathur/setup-php` (the 7.4–8.3 matrix) is a third-party action and would be skipped, so the port lints on 8.4 only. The package pins (`tests/wp-plugin-package.test.js`) already run in the Merjax gate via `tests/*.test.js`. |

**The self-scan publish (`scripts/publish-self-scan.js`, once the stalled GitHub `ci.yml` step) runs on the box, not in CI** (decided 2026-11-22): `scripts/deploy/systemd/gatetest-self-scan.timer` -> `scripts/deploy/systemd/gatetest-self-scan.service` -> `scripts/self-scan-if-stale.js`. The live "we scan ourselves" figure (`POST /api/internal/self-scan-status`). Decided 2026-11-22 (option c of three: the merge gate, the dogfood self-scan workflow, the box). It is its own unit, not a deploy step: the deploy unit hides the vault (`InaccessiblePaths=-/var/lib/gatetest/unit-env`) where `GATETEST_INTERNAL_TOKEN` lives (ADR-007), and a scan inside the deploy lock would hold every later deploy. The unit loads `platform.env`, runs as `gatetest` with `Nice=15`, `CPUWeight=20`, `IOWeight=20`, `MemoryMax=1G`, `TimeoutStartSec=420` and the sandbox drop-in, on a 15-minute timer, and runs only when `/api/platform-status` says the served commit has no `selfScan.status: current` and the 1-minute load is under 1.5 (otherwise one `[self-scan] skipped:` line, exit 0; a skipped run is retried by the next tick). It posts to `http://127.0.0.1:3000` (the publisher accepts only https on the site's own host or http on loopback), so the HMAC signature never leaves the box. Measured on a laptop: quick self-scan 52 s, 585 MB. `/api/platform-status` `selfScan` reads `current` (the latest published scan is of the deployed commit; `gateStatus` beside it says PASSED or BLOCKED), `stale` (another commit, also true for minutes after each deploy) or `not_checked` (nothing published yet, or the site still shows the build-time fallback). A publish older than the stored one, or with `scannedAt` over 24 h old or 5 min ahead, is refused. The unit loads `unit-env/self-scan.env`, a one-credential render (`GATETEST_INTERNAL_TOKEN` only) the vault writes on every apply, never `platform.env`; its scan and publisher children get an explicit minimal environment. **Needs the owner on an existing box:** install the unit, timer and drop-in (block in `scripts/deploy/systemd/README.md`; `bootstrap.sh` does it on a new box), make sure `GATETEST_INTERNAL_TOKEN` is stored in the vault, then press Apply once in `/admin/secrets` so `self-scan.env` is written.


## Gluecron capabilities still missing

Each one is engineered on Merjax, not routed around through GitHub.

| Id | Capability | Evidence (Merjax repo / live) | Rows it blocks |
|---|---|---|---|
| `G-DOCKER` | Docker (`docker build`, `docker compose`) inside a job | `docs/RUNNER.md:69` ("Not installed: Docker"); live `/api/version` tools list has no docker (2026-10-16). Since 2026-10-18 (#6551) rootless docker steps exist but only for a job on a runner labelled `docker`; none is registered, and `docker compose` is unsupported (`.gluecron/workflows/docker-build.yml` header, 2026-10-19) | docker-build, docker-publish |
| `G-THIRD-PARTY-ACTIONS` | Running third-party JavaScript / Docker actions (`docker/*`, `softprops/action-gh-release`, `github/codeql-action/*`, `actions/create-github-app-token`, `shivammathur/setup-php`) | `docs/RUNNER.md:77` ("no third-party action code runs"); `src/lib/local-composite-actions.ts:99` refuses JavaScript and Docker actions; unknown `uses:` are skipped (`src/lib/uses-dispatch.ts:20`). Gluecron's 2026-10-15 handoff lists "run `.github/workflows` unmodified, including third-party actions, pinned by content hash" as a direction Craig agreed to explore | docker-build, docker-publish (if moved), publish (the GitHub Release and its assets only — the npm publish moved), ai-ci-fixer-remote, wp-plugin (PHP matrix) |
| `G-WORKFLOW-RUN-TRIGGER` | `on: workflow_run` (start a workflow when another finishes) | Not on Gluecron `main`: PR #6365 ("workflow_run, issues and other triggers") awaits the owner (`docs/handoff/2026-10-14-gluecron-overnight.md:45`). Only an outgoing `workflow_run` webhook exists (`src/lib/workflow-run-webhook.ts`) | ai-ci-fixer, post-publish-smoke (after-publish half) |
| `G-ISSUE-PIN` | Pinning an issue (GitHub `gh issue pin`) | No pin route or table on Gluecron `main` (code search `pinIssue` / `issues/:number/pin` / `pinned_issues`: 0 matches, 2026-10-16) | blocking-on-craig (the pin only) |

## Tallrig — what is still on another vendor in code

The platform is Tallrig (`website/app/lib/platform-config.js`; box-side flip
in `docs/ops/tallrig-cutover.md`). Read from code on 2026-10-16. Each row
moves only in a commit that also changes the legal sub-processor list
(`website/app/legal/_facts.js`), per the Sync Rule. None of these is a
session's own initiative: each is a Craig-sequenced migration.

| Vendor | Where in code | What it does | Switch it needs |
|---|---|---|---|
| Resend (e-mail) | `website/app/lib/mail-transport.js:134` (`api.resend.com/emails`), provider choice `website/app/lib/mail-transport.js:63`; `website/app/lib/digest-mailer.js:256` (`RESEND_FROM`); legal row `website/app/legal/_facts.js:79` | Every transactional mail (receipts, API keys, digests) while `MAIL_PROVIDER` is unset and `RESEND_API_KEY` is present | Already built: `MAIL_PROVIDER=tallrig` + `TALLRIG_API_KEY` on the box after `node scripts/ops/mail-test.js` proves a send (`docs/ops/tallrig-cutover.md` §2). Then remove `RESEND_API_KEY` from the box and the Resend legal row. **Craig.** |
| Neon (database) | `website/app/lib/db.ts:9` (`@neondatabase/serverless`), plus four files that import the driver directly instead of `db.ts`: `website/app/api/score/route.ts:22`, `website/app/lib/audit-log-store.js:299`, `website/app/lib/server-spend-guard.js:94`, `website/app/lib/usage-ledger.js:374`; ops `scripts/ops/secrets-common.js:40`; legal row `website/app/legal/_facts.js:73` | All persistent data | PostgreSQL on the box (127.0.0.1) needs a `pg`-class driver — a new dependency (Boss Rule 2, **Craig**) — and a data migration. Dependency-free first step a session can do: route the four direct importers through `db.ts` so the switch is one file (the heal webhook moved onto `db.ts` on 2026-10-24, KI #119 rung a). |
| Sentry (errors) | `website/sentry.server.config.ts:19`, `website/sentry.edge.config.ts:15`, `website/instrumentation-client.ts:20` (`SENTRY_DSN`, `NEXT_PUBLIC_SENTRY_DSN`); inbound `website/app/api/heal/sentry-webhook/route.ts:21`; legal row `website/app/legal/_facts.js:78` | Error reports and sampled session replay | Tallrig has no error-intake API named in this repo (`platform-config.js` knows mail and status only). Needs Tallrig to name one; until then unsetting both DSNs on the box should stop sending (`Sentry.init` is given `dsn: undefined`; not verified on the box). **Craig + Tallrig.** |
| Model provider, called directly with our key | `website/app/lib/anthropic-config.js:27` (default base URL), override read at `website/app/lib/anthropic-config.js:43` (`ANTHROPIC_BASE_URL`); callers: `website/app/lib/scan-modules/ai.ts`, `website/app/api/scan/fix`, `scan/server-fix`, `scan/guidance`, `chat`, `watches/tick` (which carries the medic surgeon rung, `website/app/lib/heal/diagnose.js`), `admin/health`, `website/app/lib/secrets/liveness.js`; workflows `.github/workflows/ai-ci-fixer.yml:31`, `.github/workflows/ai-ci-fixer-remote.yml:43`, `.github/workflows/holden-mercer-task.yml:63`; legal row `website/app/legal/_facts.js:71` | AI review and fixes on the hosted paths, metered by the daily budget | One env var: point `ANTHROPIC_BASE_URL` at Tallrig's AI gateway once Tallrig confirms a provider-compatible route (the code already accepts a gateway prefix). Not verified that the route exists. **Craig + Tallrig.** The engine's own copy (`src/core/anthropic-config.js:27`) runs on the CUSTOMER's machine with the customer's key — not ours to move, listed so it is not mistaken for a gap. |
| Cloudflare (DNS, registrar) | No code. Legal row `website/app/legal/_facts.js:75`. (`src/runtime/cache-manager.js:102` purges a CUSTOMER's Cloudflare zone with their `CF_ZONE_ID` — a product feature, not our vendor.) | `gatetest.io` DNS, DNS-only (not proxied) | Domain/DNS change: Boss Rule 4, **Craig only**. |

## Deploy and merge gate

| What | Status |
|---|---|
| Merge gate ("CI — merge gate", `.gluecron/workflows/ci.yml`) | **moved.** Merge contract: a recorded green run of this workflow on the exact head + an independent review recorded on the PR; the orchestrator arms auto-merge on the reviewed head; see `docs/handoff/LEDGER.json` `mergeContract`. **Needs Craig:** protect `main` on Gluecron with "CI — merge gate" as a required check (Gluecron has branch protection over REST with `require_pr_run`); read 2026-10-25: `protected: false`. |
| Production deploy source (`scripts/deploy/pull-deploy.sh`) | **moved** — the box deploys from `https://gluecron.com/ccantynz/gatetest` only a commit whose "CI — merge gate" run succeeded (`tests/pull-deploy-gluecron.test.js`). Measured 2026-10-23T23:14Z: `/api/platform-status` commit `304e8c27` (the PR 6541 merge) within ~2 minutes of the merge, healthy. Every merge to main is a production deploy. |
| Commit status back on GitHub PRs | Not built; only worth it while PRs are reviewed on GitHub, which they no longer are. |

**Secrets to set in Merjax** (`https://gluecron.com/ccantynz/gatetest/settings/secrets`, names only):
`CRON_SECRET` (no longer read by any Merjax workflow since cron-ticks was
deleted 2026-10-26; it still guards the tick endpoints on the box), `GATETEST_ADMIN_PASSWORD` (same value as production),
`NPM_TOKEN` (npm releases, below).

## npm releases from Merjax

`.gluecron/workflows/publish.yml` publishes `@gatetest/cli` and
`@gatetest/mcp-server` when a release tag (`vX.Y.Z` or `vX.Y.Z-pre`) is
pushed to `ccantynz/gatetest` on Merjax. The steps are those of the GitHub
`publish.yml`: the tag must equal `package.json`'s version, then install,
`--list`, `npm run build:dist`, the full fast suite, then the compiled-bundle
and strict proprietary tarball audit (`npm run build:dist`,
`scripts/sync-lib.js --check`, `scripts/generate-module-loader-map.js --check`,
compiled CLI `--list`, and `scripts/release/npm-release.js audit`), then
`npm publish --access public` for each
package (skipped when npm already has that version), then a check per
package that npm serves exactly that version
(`scripts/release/npm-release.js`). Both publishes run before either check, so
a slow-propagating CLI cannot keep the MCP server from shipping. Each check
polls with a growing interval for up to 10 minutes
(`VERIFY_BUDGET_MS`; npm says a fresh package "may take a few minutes"), fails
at once on any registry error other than 404, and fails when the budget runs
out (run #6 gave up after about 2 minutes on a release that was live minutes
later).

**Release commands (GT-F.33).** The header of `publish.yml` now carries the
exact release sequence, so the tag push is the only credential step:
`git fetch merjax && git checkout main && git pull --ff-only merjax main`,
`node scripts/release/npm-release.js preflight` (mode and tag check), then an
annotated `v<package.json version>` tag pushed to `merjax`. Everything before
the tag is verified on main without a token: `npm pack --dry-run` for both
packages plus `tests/publish-readiness.test.js` (bins ship with a shebang, the
tarballs carry README and LICENSE and exclude tests, the MCP server requires
`@gatetest/cli` `^1.62.0` and never the version being released, and the header
names these commands and never runs `npm publish` by hand). The workflow's
steps did not change; only that comment block did.

**What it does not do, and why**

- **No provenance.** The GitHub workflow publishes with `--provenance` through
  npm's OIDC trusted publishing. npm accepts OIDC (and so provenance) only
  from GitHub Actions and GitLab CI, so a Merjax run authenticates with a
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
3. Merjax → `https://gluecron.com/ccantynz/gatetest/settings/secrets` → new
   secret **`NPM_TOKEN`**, value pasted from npm. Keyboard to settings page
   only; never through chat, a file or a commit.
4. **Proof the secret works, before any release:** Merjax → ccantynz/gatetest
   → Actions → **Publish to npm** → the **Run** button. It queues the run
   on `main` with no inputs (Merjax event name `manual`), and a `manual` run
   is always a dry run — it cannot publish, and the page has no `dry_run`
   field to set. Green means: both publish steps print `auth: ok — the token
   publishes as <npm user>` and pack the tarball; both smoke steps print
   `NOT CHECKED — a dry run published nothing`. Red at a publish step names
   the cause (`NPM_TOKEN is not set`, `EOTP`, `E401`, `E403`) and what fixes
   it. Red at **Run test suite** means no publish step ran at all: Merjax
   skips every step after a failed one, so a red suite blocks the release as
   surely as a bad token. The suite has to pass on Merjax's runner, which
   exports `GITHUB_SERVER_URL=https://gluecron.com` and `GITHUB_ACTIONS=true`
   into every step — a test that reads a `GITHUB_*` variable without setting
   it turns every release red (PR #6543 fixed the one that did).

**Each release**

5. Bump `package.json` (and `packages/mcp-server/package.json` if the proxy
   changed), add `docs/releases/vX.Y.Z.md`, merge. Then tag the merged commit
   and push the tag to Merjax:
   `git tag vX.Y.Z <sha> && git push gcom vX.Y.Z`.
   The run is done when both smoke steps print `ok — npm serves …`; confirm by
   hand with `npm view @gatetest/cli version`.
   **Finishing a release that stopped part-way** (for example one that failed
   `E403` on the MCP package, or ran before `NPM_TOKEN` existed): press
   **Re-run** on that tag's run. Any re-run on a release-tag ref publishes
   what npm is missing (both publish steps are idempotent), whatever its
   `dry_run` input says: Merjax fills the dispatch input's declared default
   (`dry_run: true`) into a re-run, so a re-run of a tag push cannot be told
   from a re-run of a tag-ref dry-run dispatch. Measured 2026-11-06: before
   the fix, the re-run of the `v1.63.0` tag push (run 9ae1e470) read that
   default, ran as a dry run, and went green with nothing on npm. A re-run on
   a branch (the Run button's dry run on `main`) stays a dry run. **Caution:**
   do not press Re-run on a tag-ref dry run expecting another dry run; it
   publishes (only a real release tag whose version matches `package.json`,
   and what npm already has is skipped).
   **A real publish without pushing a tag** (rare): the Run button cannot do
   it — it has no ref and no inputs. Dispatch through the API/MCP with the
   full ref and the input, e.g. the `merjax_trigger_workflow` tool with
   `filename: "publish.yml"`, `ref: "refs/tags/vX.Y.Z"` (the full form: a bare
   `vX.Y.Z` is read as the branch `refs/heads/vX.Y.Z`) and
   `inputs: {"dry_run": false}`; the same body to
   `POST /api/v2/repos/ccantynz/gatetest/actions/workflows/publish.yml/dispatches`.
6. **Stable releases only — advance the Action tag on the GitHub mirror**
   (after the mirror has the commit):
   `git tag -f v1 vX.Y.Z && git push -f origin refs/tags/v1`.
   Never push `v1` to Merjax: the workflow's `v*` filter admits it and the
   preflight refuses it (`not a release tag`), leaving a red run.

The GitHub `publish.yml` stays until GitHub is retired. If the same tag ever
reaches both hosts with Actions alive, the second run finds the version on
npm and skips it.

## The 2026-10-11 stale-registration note, re-measured

The previous page reported two schedule registrations failing
`workflow_missing` every ~5 min (`48526966-…`, `fbe027be-…`). Merjax has
since retired schedules whose file is absent at the default branch head
(Gluecron #6236, #6246, #6454). Measured 2026-10-16: `48526966-…` is now
**Cron Ticks running on main** — the secondary driver of the tick endpoints; the
box's systemd timer is the primary — and failing for the missing `CRON_SECRET`
(run #1711), not `workflow_missing`. `fbe027be-…` was not re-measured.
(2026-10-26: the Gluecron `cron-ticks.yml` was deleted under decision D-F, so
that registration retires with it; the systemd timers are the only driver.)

## Most native schedules have never fired (measured 2026-10-31)

Measured by the Gluecron session on 2026-10-31 against every `event=schedule`
run this repo has had: only three workflow ids ever fired on a schedule —
Cron Ticks (355 runs, 2026-10-12 to 2026-10-26 19:05Z), Empire smoke (56, last
2026-10-26 12:34Z) and Readiness probe (9, 2026-10-24/25) — and all three files
are now deleted, so their silence is correct. `precision.yml`,
`mutation-nightly.yml`, `flywheel-train.yml`, `estate-probe.yml`,
`fleet-crawl.yml` and `e2e.yml` have **zero** scheduled runs ever;
`estate-probe.yml` was created 2026-10-26 16:41Z with a valid `11,41 * * * *`
and has never fired. The scheduler itself is alive (another repo's schedule
fired 03:17Z the same day). Merjax's leading hypothesis: the stored cron list
for these workflows was never populated, so the tick never selects them;
confirming needs a production read on Merjax's side. Workaround applied the
same day: one commit touching every scheduled file in `.gluecron/workflows`
(a trailing comment) to force the push sync to rewrite the stored list. Until
a scheduled run of each is read, every nightly here is NOT CHECKED unless it
was dispatched by hand (Precision #23 and the 2026-10-31 fleet-crawl and
mutation dispatches were).

## Source of truth

The 2026-10-11 page left Craig a choice: Gluecron primary, or GitHub
primary with Gluecron CI. Since 2026-10-15 sessions are told Gluecron's
`main` is the code of record ("stop focusing on GitHub"), which is option 1;
Craig confirms it on this PR. GitHub's `crclabs-hq/GateTest` stays the
distribution channel for the App, Marketplace listing, public Action and
npm provenance; its `main` is frozen at `9b42cb60` (2026-10-12) and no
longer synced. The box flip has run: production deploys from Merjax
`main`, so a merge on Gluecron reaches production within minutes (measured
2026-10-23, above). *Until the flip, this paragraph said production deployed
from GitHub `main` after a sync.*
