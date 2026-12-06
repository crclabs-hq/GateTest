# Website E2E — Nightly (`.gluecron/workflows/e2e.yml`)

Last updated: 2026-12-07

The website's Playwright matrix (`website/e2e/*.spec.ts`), run on Merjax (formerly Gluecron)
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
the 30-minute step timeout (exit 124/137) · no `results.json` was written ·
**the runner has no colour emoji font** (`fonts:`, below).

### The runner-font state (`fonts:`)

Nightly run 2 (id `52e7fc3e`, `subset=system`, 2026-10-24) was 150 pass /
9 fail; one failure was `admin-tokens.spec.ts:341` GLYPH CONTROL PAIR on
all three `pixels warm` assertions, a test that passes 14/14 on two
developer boxes. The runner image has no colour emoji font: ❌ 🧠 ⚠️ paint
as monochrome fallback and the walk's pixel check sees no colour. The
consequence is Doctrine #1's shape — on that host the six route walks were
green over a glyph check that could not have seen a real colour-emoji
breach either — so the spec now measures the host before it trusts its
pixels:

- `colourEmojiAvailable(page)` (admin-tokens.spec.ts) plants ❌ offscreen,
  draws it with the walk's own glyph painter, and answers true only when a
  solid pixel is warm by the walk's own hue law (a monochrome fallback
  paints in the ink, which never is); `measure()` records a false answer in
  `unreadable`. Every glyph-dependent test (the six walks, the glyph pair,
  the probe's own control) then fails with ONE first line — the message in
  `scripts/ops/e2e-not-checked.js` (`COLOUR_EMOJI_NOT_CHECKED`): *no colour
  emoji font on this host: glyph pixel checks cannot see colour — cannot tell
  is not a pass* — instead of a `toMatch` mismatch that reads as the code's.
  Its control pair launches a second Chromium under a fontconfig that
  rejects every emoji face (measured: ❌ paints 571 solid pixels, none
  warm; with Noto Color Emoji, 1334 of 1334 warm) and proves the false side
  for real; the true side is the worker's own browser.
- `scripts/ops/e2e-summary.js` reads the first line of every failure's error
  from `results.json`, lists a match under `NOT CHECKED (n)` in
  `summary.txt`, and — called with `--not-checked-file not-checked.txt` by
  the Summarise step — appends `fonts: <message> (n test(s) in
  admin-tokens.spec.ts …; install a colour emoji font on the runner image
  (fonts-noto-color-emoji) and re-run)`, so the verdict's red names the
  runner gap, not a regression.
- Runner facts prints the emoji fonts in three states: `emoji font: <family>`
  per family from `fc-list : family | grep -i emoji`, `emoji font: NONE on
  this runner …`, or `fc-list: not installed`. Never `|| true` (bashSafety
  pipe-true).

**Expected counts.** Full matrix 512 tests (measured with `--list` on
2026-10-24: 515 − 8 quickstart views + 4 ungated quickstart checks + 1 probe
control; `system` is 156). On a runner WITH a colour emoji font: 0 failed /
4 skipped (onboarding-private-links-hidden:163, `/connect` not built). On
the runner as it is tonight: 3 failed / 5 skipped more, all
`admin-tokens.spec.ts` — the first route walk, the glyph pair and the
probe control fail with the `fonts:` line, and the serial walk group skips
its other five walks after the first fails (measured 2026-10-24 under the
no-emoji fontconfig: 7 passed / 3 failed / 5 skipped in 31 s, summariser
`NOT CHECKED (1) … 3 test(s) in admin-tokens.spec.ts`). Printed as NOT
CHECKED: the glyph checks are not checked there until the image gains a
colour emoji font; nothing else is expected to fail. The 8 quickstart failures of runs 1–2 (`onboarding-sales-pause-
single-gate.spec.ts:324`, "Config & suppression" not attached) were the
spec's: onboarding PR 8 (`985c69a4`, PR #997, 2026-10-08) rewrote
`/quickstart` and removed its SalesGate and "See pricing →" prompt along
with the link's wording, so the page has no paid prompt to gate; the view
is now an ungated check (sells nothing, no gate region) — 0 failed / 76
passed under `--project system` after, 8 failed / 72 before.

## What the first dispatch proves (the runner probe)

Nothing in this repo has ever installed a browser on a Merjax runner.
`docs/RUNNER.md` (Merjax) says `npx playwright install chromium` works
without root and headless Chromium launches; `--with-deps` fails (apt as
root). The first dispatch, with **`probe_only=true`**, is that measurement:
steps 1–6 run (facts, install, cache key, cache, `playwright install
chromium`, a headless launch printing the Chromium version) and the job
stops green. The log carries the download wall time and `du -sh` of
`website/.pw`, which answers the egress question and seeds the browser
cache — Merjax saves `actions/cache` paths **only after a fully green
job**, so a red-by-design matrix run never saves it; the probe does.

Then dispatch with `subset=system` (156 tests, no themed projects, ~3 min of
test time) before the first `full`.

## Inputs (`workflow_dispatch`)

| Input | Values | Default | Effect |
|---|---|---|---|
| `subset` | `full` · `matrix` · `system` | `full` | `full`: every project (512 tests). `matrix`: the `MATRIX_SPECS` files in the four themed projects (356 tests, 14 files) — the list is read from `website/playwright.config.ts` at run time, the workflow holds no copy. `system`: `--project system` (156 tests, 7 files: `admin-*`, `onboarding-landing-scan-box`, `onboarding-sales-pause-single-gate`). |
| `workers` | a number | `2` | `E2E_WORKERS`. The config's CI default is 1, at which the full matrix is ~25 min; 2 is ~13 min on a 4-vCPU box. |
| `probe_only` | boolean | `false` | Steps 1–6 only (the runner probe above); the build and the tests do not run and the verdict says so. |

A scheduled run has no inputs: every step defaults them in bash
(`INPUT_<NAME>`, the way Merjax hands dispatch inputs to a step).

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

`actions/upload-artifact` (Merjax built-in) uploads `website-e2e`:
`results.json` (the JSON report **without** `config.webServer.env` — the
reporter serialises the whole config, and until `fix/e2e-ci-ready` keeps it
out that block holds the throwaway admin password), `summary.txt` (from
`scripts/ops/e2e-summary.js`: counts, failing files, and the `NOT CHECKED`
host gaps it read from the failures' first lines), `playwright.log`, `not-checked.txt` and
`test-results/` with screenshots and error context — **never `trace.zip`**.
A trace records request bodies, and a retried admin sign-in carries the
admin password in the `/api/admin/auth` POST (measured in PR 6969's review);
the Summarise step deletes every `trace.zip` from the artifact copy and
prints how many it left out. Traces stay on the runner; the summary names
the failing files, lines and assertions, which is what a red run needs.
The artifact is trimmed towards 80 MB (`scripts/ops/e2e-artifact-bound.js`: the
largest `test-results/` files are left out first and counted in the log). The
error contexts, results, summary and Playwright log are never trimmed, so when
they alone are larger the step says so and the upload may be refused. The bound
is there because run 39's 332 MB was refused with HTTP 413 while the step, being
`continue-on-error`, read `success` with exit code 1. The verdict
prints the summary again: the counts, every failing file, then up to 40 tests
and 40 assertions. On a very red night those push the file list above the
tail of the log. The verdict does not read the upload: a green night whose
upload was refused stays green, and only the Upload evidence log says the
evidence was not stored.

## Runner notes

- **The build rewrites tracked files.** `npm run build` (its `prebuild`)
  rewrites `website/app/data/build-info.json` and `changelog.json`, and
  Next 16.3.1's `next build`/`next start` rewrite `website/AGENTS.md`
  (`generate-agent-files`; measured in PR 6969's review, N4). On a shared
  checkout that would leave the tree dirty for the next job, so the
  workflow's last step before the verdict, "Restore files the build rewrote
  (shared checkout)", runs `git checkout --` on those three paths with
  `if: always()` and prints `git status --short` for them.
- **Own-checkout runners.** Merjax `docs/RUNNER.md` says the
  workspace-bound built-ins (`actions/cache`, the artifact actions) are
  skipped with a note on a runner that fetched its own checkout; two of the
  three shared executors are that kind. The verdict is unaffected (the
  summary is printed in the log); the browser is then downloaded each night
  and no artifact is kept. Which runner a night lands on: not checked until
  the first run.

## Not checked when this page was written

The workflow has never run: the box this was built on cannot reach a
Merjax runner. Open until the first dispatch: egress to
`cdn.playwright.dev`; whether `${{ env.PW_CACHE_KEY }}` expands in a
built-in's `with:` (if not, the key is a constant and the cache is
unversioned — `playwright install` still verifies the revision, so only
hygiene is lost); `actions/cache` restore of a workspace path on the
sidecar; `next start` memory under the e2e env; the runner's wall time for
the full matrix at 2 workers.

## PR-subset gating decision (GT-F.21)

**Decision (2026-12-07): Keep Website E2E nightly-only (`keep-nightly-only`); do not gate PR merges on a Playwright subset yet.**

Measured inputs audited via `scripts/ops/e2e-nightly-report.js` (read-only consumer of `src/core/e2e-matrix-honesty-gate.js`):

| Input | Measured value | Source |
|---|---|---|
| Spec inventory | 26 spec files in `website/e2e/` (14 matrix specs, 12 system/other) | `website/playwright.config.ts`, `auditRepoE2eMatrix` |
| Full matrix runtime baseline | 766 s (~12.8 min) at 2 workers on 4 vCPU (~25 min at 1 worker) | Measured 2026-10-24 (above) |
| `system` subset runtime baseline | ~3 min test time before Next.js production build + Chromium start | Measured 2026-10-24 (above) |
| GT-1.3 merge-gate wall-clock budget | 6 minutes (360 s) total across all merge-gate checks | `docs/plans/build-plan.json` (`GT-1.3`) |
| GT-0.2 per-file E2E durations | `NOT CHECKED` (`--timings` not yet persisted from CI runs) | `docs/ops/CI-NUMBERS.md` |
| Runner colour-emoji font gap | Open on runner image (`fonts-noto-color-emoji`, Merjax issue 15718) | `scripts/ops/e2e-not-checked.js` |

**Why `keep-nightly-only` holds today:**

1. **Missing GT-0.2 per-file E2E timings fail closed:** Without per-file duration measurements, `evaluatePrSubsetGateDecision` returns `keep-nightly-only` (`prGateEnabled: false`, `prCoverageStatus: NOT CHECKED`) rather than guessing a subset budget.
2. **GT-1.3 budget headroom:** Even the `system` subset (~3 min plus production build and browser launch) would push the merge gate past the 6-minute GT-1.3 target.
3. **Honest red runner gap:** Until the runner image installs `fonts-noto-color-emoji` (Merjax issue 15718), `admin-tokens.spec.ts` stays honestly `NOT CHECKED` on the runner.

**Re-evaluation path:** Once GT-0.2 per-file E2E timings are recorded in JSON and the runner carries a colour emoji font, run:

```bash
node scripts/ops/e2e-nightly-report.js --timings <timings.json> --pr-budget-ms 90000 --markdown
```

If critical specs fit inside the PR slice budget, `evaluatePrSubsetGateDecision` flips to `gate-pr-subset` (partial PR coverage with nightly fallback) and explicitly marks every excluded spec file `NOT CHECKED` on PR while retaining the full nightly run.
