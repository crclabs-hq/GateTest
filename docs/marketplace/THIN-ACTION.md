# The published Action — a thin public repository

> **Not live yet (measured 2026-10-20).** `https://gluecron.com/crclabs-hq/GateTest`
> returns HTTP 404. The thin repository was built and tagged (`v1.0.0`, `v1`) in a
> local clone and has never been pushed: no remote, no Gluecron CI run, no GitHub
> mirror, no Marketplace listing. It waits on Gluecron creating the `crclabs-hq`
> owner / repository. Until then `uses: crclabs-hq/GateTest@v1` is still served by
> the GitHub repository of that name, not by anything described below. This page
> says what the repository **will be**; the status switch is
> `vendor/thin-action/SOURCE.json` `status`, and `tests/thin-action-sync.test.js`
> fails if a document claims otherwise.

**Decided 2026-10-16 (Craig):** "a public crclabs-hq/GateTest repo on Gluecron
holding only the thin action (action.yml plus a small wrapper that runs the
published CLI), tagged v1. The engine stays private … the same thin repo can
also mirror to GitHub for the Marketplace listing."

## Where it will live

The one place this repository names the Action's planned home is
[`vendor/thin-action/SOURCE.json`](../../vendor/thin-action/SOURCE.json):
the Gluecron repository, the `uses:` line, the tag and commit the vendored copy
was taken from (in the local clone, not on a remote), the `@gatetest/cli`
version that tag pins, and the `status` switch.
[`vendor/thin-action/action.yml`](../../vendor/thin-action/action.yml) is that
tag's `action.yml`, byte for byte.

| | |
|---|---|
| Repository | `https://gluecron.com/crclabs-hq/GateTest` — **planned, public once created; HTTP 404 today** |
| Contents | `action.yml`, `scripts/run.sh` (+ two small node helpers), `cli-version.txt`, README, MIT LICENSE, CI, two fixtures. No engine code: its lint fails on any unexpected source file. |
| What it runs | `npx --yes -p @gatetest/cli@<cli-version.txt> gatetest <flags mapped from inputs>` |
| Tags | `v1.0.0` (annotated) and the moving `v1`, both on commit `1d86ff3a` in the local clone only; not pushed |
| CI | `.gluecron/workflows/ci.yml` (written, never run on Gluecron): manifest lint, then the action on a clean fixture (exit 0), a broken one (exit 1), a first-run baseline (exit 0) and `block: false` (exit 0) |

The repository root `action.yml` here stays as the full-source action (it runs
the engine from a checkout and is what this repository's own dogfood uses).
`tests/thin-action-sync.test.js` fails when the two drift: every input and
output here must exist in the thin action with the same default, and the thin
action may add only the inputs listed in `SOURCE.json` `addedInputs`
(today: `cli-version`).

## Changing an input or output (once step (0) below is done)

1. Change the thin repository first (Gluecron PR there: `action.yml`, wire it
   in `scripts/run.sh`, `node scripts/gen-readme.js`, CI green), tag
   `v1.x.y`, move `v1`.
2. Here: copy its `action.yml` over `vendor/thin-action/action.yml`, update
   `SOURCE.json` `ref` / `commit` / `cliVersion`, change the root
   `action.yml`, run `node --test tests/thin-action-sync.test.js`.

## Releasing a new CLI version to Action users (once step (0) below is done)

Bump `cli-version.txt` in the thin repository, let its CI run the fixtures on
the new version, tag `v1.x.y`, move `v1`. Then update `SOURCE.json`
`cliVersion` here. `publish.yml`'s "Advance the moving major tag" step still
moves `v1` on **this** repository; once the GitHub mirror below is done that
step should instead open the `cli-version.txt` bump on the thin repository
(follow-up, not in this change).

## Not available in the thin action (gaps in `@gatetest/cli` 1.62.0)

The full-source action ran four helper scripts from `scripts/`, which the npm
package does not ship (`files` is `bin/`, `src/`, `lib/`). The thin action
accepts their inputs and prints `… not available in this version` instead of
skipping silently; none of them can turn a blocked gate into a pass.

| Script here | Feature / inputs | Thin action today |
|---|---|---|
| `scripts/post-scan-summary-comment.js` (`computeGrade`, comment poster) | `grade` / `score` outputs, `threshold`, `summary-comment` | Outputs empty; `threshold` warns that the grade gate did not run; verdict and counts go to the log and the job summary |
| `scripts/ai-ci-fixer.js` | `auto-fix`, `share-learnings`, `recipe-store-url` | Warns when the gate blocks; nothing fixed or sent. (`lib/ai-ci-fixer-*.js` is in the package, but not the entry script, and `--auto-pr` needs the `gh` CLI, so it is not host-neutral.) |
| `scripts/post-suggestions-from-snapshot.js` | inline suggestions (part of `auto-fix`) | As above |
| `scripts/track-non-fixable.js` | `track-non-fixable` | Warns; no issues opened |

Also different by design: `node-version` no longer installs Node (no nested
`uses:`, so the action resolves on any host); it uses the runner's Node 20+ and
prints a notice when the versions differ. `github-token` is accepted and never
passed to the CLI.

To close the gaps, ship the four scripts (or a `gatetest ci-comment` /
`gatetest grade` subcommand) in `@gatetest/cli`, then wire them in the thin
repository's `scripts/run.sh`.

## Copy differences from the full-source action.yml

The thin action's `description` and input descriptions carry no module counts
and no AI vendor names (the full-source file still has both). Name and branding
are identical, which the sync test pins.

## Creating the repository, then the GitHub mirror and Marketplace — Craig's sequence

**(0) Create `crclabs-hq/GateTest` on Gluecron and push the local clone** with
tags `v1.0.0` and `v1`. Proof: `curl -s -o /dev/null -w '%{http_code}'
https://gluecron.com/crclabs-hq/GateTest` prints 200 and its `ci.yml` run is
green. Only then set `vendor/thin-action/SOURCE.json` `status` to `"published"`
(with a new `statusMeasured` line) and remove the "Not live yet" banners from the
four documents `tests/thin-action-sync.test.js` lists.

Today `github.com/crclabs-hq/GateTest` is the **private full-source mirror**
the production box still pulls, so the thin repository cannot take that name
until nothing depends on it. GitHub redirects a renamed repository's old URLs
only until a new repository is created at the old name; from that moment the
old URL resolves to the thin repository. So the order matters:

**(a) Flip the box origin to Gluecron.** `docs/deploy/PULL-DEPLOY.md`,
"The box-side switch", steps 0–4. Proof: `pull-deploy-status.json` reports
`up-to-date` or `deployed` from the Gluecron origin.

**(b) Rename the private GitHub repository** (e.g. `crclabs-hq/gatetest-core`).
Before creating anything at the old name, move every consumer that names it:

- the box: `git -C /opt/gatetest remote get-url origin` must already be Gluecron
  (step a); `scripts/deploy/pull-deploy.sh` `DEFAULT_EXPECTED_ORIGINS` lists
  the GitHub name and needs the new name (or the GitHub entry dropped);
- the GitHub App's webhook / homepage / setup URLs and the Marketplace App
  listing, if they point at the repository URL;
- npm Trusted Publisher for `@gatetest/cli` and `@gatetest/mcp-server`
  (repository + `publish.yml`) — it is bound to `crclabs-hq/GateTest` and must
  be re-pointed at the renamed repository, or publishing breaks;
- `package.json` `repository`/`bugs`, `vscode-extension/package.json`,
  `server.json`, `packages/mcp-server/server.stdio.json` (icon is a
  raw.githubusercontent URL), `docker-publish.yml` OCI labels,
  `website/app/components/Footer.tsx` source links,
  `website/app/lib/distribution.ts` `SOURCE_REPO_URL` and `INSTALL_SCRIPT_CMD`
  (raw.githubusercontent of `integrations/scripts/install.sh` — will 404 on
  the thin repository), `website/app/api/scan/ci-fix/route.ts` `GATETEST_REPO`,
  `src/api/admin-overview.js`, `bin/gatetest-report-fp.js` (issues URL);
- protected integrations: `integrations/github-actions/*.yml` `git clone`
  `crclabs-hq/gatetest` and run `bin/gatetest.js` — on the thin repository
  that clone has no engine. See "Protected files" below.

**(c) Create public `github.com/crclabs-hq/GateTest`** as a push mirror of the
Gluecron thin repository (Gluecron repo settings → mirror, or a scheduled
`git push --mirror`), including tags `v1` and `v1.0.0`. Proof: `uses:
crclabs-hq/GateTest@v1` resolves in a scratch GitHub workflow.

**(d) Marketplace listing.** On the GitHub repository: Releases → draft
`v1.0.0` → "Publish this Action to the GitHub Marketplace" → accept the
agreement → categories. Then flip `distribution.actionPublic` (see below).

## Why `distribution.actionPublic` stays false in this change

`website/app/lib/distribution.ts` has one boolean that, when true, prints the
GitHub Marketplace link, `SOURCE_REPO_URL` (github.com) and the
raw.githubusercontent installer. Its semantics are "the GitHub repository and
its Marketplace listing are public"; nothing in it points at Gluecron. Flipping
it now would publish three GitHub links that 404. It flips at step (d).

## Protected files — changes Craig must authorise

`integrations/**` and `tests/integrations.test.js` are protected (Bible
Forbidden #21/#22), so this change does not touch them. Needed before step (c):

- `integrations/github-actions/gatetest-gate.yml`, `gatetest-deploy-gate.yml`,
  `ai-ci-fixer.yml`: replace the `git clone … crclabs-hq/gatetest` + `npm ci` +
  `node bin/gatetest.js` install with `npx --yes -p @gatetest/cli@<version>
  gatetest` (or `uses: crclabs-hq/GateTest@v1`), keeping the SHA pins and
  every blocking flag. The helper scripts those templates call
  (`ai-ci-fixer.js` etc.) have the same npm gap as above.
- `tests/integrations.test.js` lines asserting `/git clone[^\n]*crclabs-hq\/gatetest/`
  (two places) and `/crclabs-hq\/gatetest/` must change in the same commit.
- `integrations/scripts/install.sh` is fetched from raw.githubusercontent of
  this repository's name; after step (c) that URL serves the thin repository,
  which has no `integrations/`. Either vendor `install.sh` into the thin
  repository or point `INSTALL_SCRIPT_CMD` at gatetest.io.
