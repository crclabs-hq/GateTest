# Website E2E — Nightly (`.gluecron/workflows/e2e.yml`)

The website's Playwright matrix (`website/e2e/*.spec.ts`), run on Gluecron
every night at 04:00 UTC and on demand. **Non-blocking:** it is not the
merge gate (`ci.yml`) and no PR waits on it. Born on Gluecron 2026-10-24;
never had a GitHub file (inventory row in [off-github.md](off-github.md)).
Shape pinned by `tests/e2e-nightly-workflow.test.js`.

**Why it exists.** Until this file, no CI anywhere ran `playwright test`
(ledger `watch-e2e-not-gated`): a merge GREEN on the gate carried e2e pins
that could not pass on the merged tree. Measured 2026-10-24 on a 4-vCPU box:
515 tests in 21 files, 766 s at 2 workers, 398 passed / 108 failed / 9
skipped — 97 of the failures were `next dev` being OOM-killed at 12.7 GB
RSS, 10 are the known `landing.spec.ts` pins on main. So the matrix runs
here first, against a **production build** (`npm run build` then the
config's `next start`), and the day it is green for a week it can move into
the gate.

## The rule: red by design

Trainer-nightly's discipline (docs/DOCTRINE.md #6). Every step that did not
run writes a line to `.gatetest-e2e/not-checked.txt`; the last step,
"Verdict — what was NOT checked", runs after any failure, prints the counts
and the failing files, and is **red when that file is non-empty or when
Playwright exited non-zero**. Green means exactly: Chromium launched on this
runner, the production build served, every selected test passed. Nothing
is `continue-on-error` except the evidence upload, which judges nothing.

What becomes NOT CHECKED: Chromium did not install (egress to
`cdn.playwright.dev`, or the unpack) · Chromium did not launch headless ·
the Playwright config did not load or exposes no `webServer.env` · the
config's CI server command is still `next dev` (the build and the tests are
skipped: a production build cannot be proven behind a dev server — the
guard for a nightly that fires before `fix/e2e-ci-ready` merges) · the
build failed · `results.json` is not a Playwright report · `next start` never answered on the test port · the run hit
the 30-minute step timeout (exit 124/137) · no `results.json` was written.

## What the first dispatch proves (the runner probe)

Nothing in this repo has ever installed a browser on a Gluecron runner.
`docs/RUNNER.md` (Gluecron) says `npx playwright install chromium` works
without root and headless Chromium launches; `--with-deps` fails (apt as
root). The first dispatch, with **`probe_only=true`**, is that measurement:
steps 1–6 run (facts, install, cache key, cache, `playwright install
chromium`, a headless launch printing the Chromium version) and the job
stops green. The log carries the download wall time and `du -sh` of
`website/.pw`, which answers the egress question and seeds the browser
cache — Gluecron saves `actions/cache` paths **only after a fully green
job**, so a red-by-design matrix run never saves it; the probe does.

Then dispatch with `subset=system` (159 tests, no themed projects, ~3 min of
test time) before the first `full`.

## Inputs (`workflow_dispatch`)

| Input | Values | Default | Effect |
|---|---|---|---|
| `subset` | `full` · `matrix` · `system` | `full` | `full`: every project (515 tests). `matrix`: the `MATRIX_SPECS` files in the four themed projects (356 tests, 14 files) — the list is read from `website/playwright.config.ts` at run time, the workflow holds no copy. `system`: `--project system` (159 tests, 7 files: `admin-*`, `onboarding-landing-scan-box`, `onboarding-sales-pause-single-gate`). |
| `workers` | a number | `2` | `E2E_WORKERS`. The config's CI default is 1, at which the full matrix is ~25 min; 2 is ~13 min on a 4-vCPU box. |
| `probe_only` | boolean | `false` | Steps 1–6 only (the runner probe above); the build and the tests do not run and the verdict says so. |

A scheduled run has no inputs: every step defaults them in bash
(`INPUT_<NAME>`, the way Gluecron hands dispatch inputs to a step).

## Environment contract

`CI=1`, `E2E_WORKERS`, `PLAYWRIGHT_PORT` (a free port picked at build time,
so two jobs on the shared runner cannot collide), `PLAYWRIGHT_BROWSERS_PATH=
$PWD/website/.pw` (workspace-relative, gitignored, cacheable),
`PLAYWRIGHT_JSON_OUTPUT_NAME` for the JSON report. **No stored secrets:**
the fixture env (`website/e2e/fixtures/e2e-env.ts`) is fake upstreams and
fixed test values, and the admin password the `admin-*` specs need is a
throwaway the fixture generates when none is set. The build step reads the
server env (`NEXT_PUBLIC_BASE_URL`, the fixture build stamp, the fake
switches) from the config through `playwright test --list --reporter=json`,
never from a private copy (docs/DOCTRINE.md #4), because `NEXT_PUBLIC_*`
values are inlined at build time.

## Evidence

`actions/upload-artifact` (Gluecron built-in) uploads `website-e2e`:
`results.json` (the JSON report **without** `config.webServer.env` — the
reporter serialises the whole config, and until `fix/e2e-ci-ready` keeps it
out that block holds the throwaway admin password), `summary.txt` (from
`scripts/ops/e2e-summary.js`), `playwright.log`, `not-checked.txt` and
`test-results/` with screenshots and error context — **never `trace.zip`**.
A trace records request bodies, and a retried admin sign-in carries the
admin password in the `/api/admin/auth` POST (measured in PR 6969's review);
the Summarise step deletes every `trace.zip` from the artifact copy and
prints how many it left out. Traces stay on the runner; the summary names
the failing files and lines, which is what a red run needs. The verdict
prints the summary again, so the log tail names the failing files without
opening anything.

## Runner notes

- **The build rewrites tracked files.** `npm run build` (its `prebuild`)
  rewrites `website/app/data/build-info.json` and `changelog.json`, and
  Next 16.3.1's `next build`/`next start` rewrite `website/AGENTS.md`
  (`generate-agent-files`; measured in PR 6969's review, N4). On a shared
  checkout that would leave the tree dirty for the next job, so the
  workflow's last step before the verdict, "Restore files the build rewrote
  (shared checkout)", runs `git checkout --` on those three paths with
  `if: always()` and prints `git status --short` for them.
- **Own-checkout runners.** Gluecron `docs/RUNNER.md` says the
  workspace-bound built-ins (`actions/cache`, the artifact actions) are
  skipped with a note on a runner that fetched its own checkout; two of the
  three shared executors are that kind. The verdict is unaffected (the
  summary is printed in the log); the browser is then downloaded each night
  and no artifact is kept. Which runner a night lands on: not checked until
  the first run.

## Not checked when this page was written

The workflow has never run: the box this was built on cannot reach a
Gluecron runner. Open until the first dispatch: egress to
`cdn.playwright.dev`; whether `${{ env.PW_CACHE_KEY }}` expands in a
built-in's `with:` (if not, the key is a constant and the cache is
unversioned — `playwright install` still verifies the revision, so only
hygiene is lost); `actions/cache` restore of a workspace path on the
sidecar; `next start` memory under the e2e env; the runner's wall time for
the full matrix at 2 workers.
