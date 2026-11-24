# ADR-020: Diff-scoped hosted scans for free pull-request rows

**Status:** PROPOSED and BUILT behind a default-ON switch, 2026-11-18. Design and build ship in one branch (`feat/hosted-diff-scoped-scans`), as two commits. Two product questions are Craig's and are NOT built (section 8).
**Relates to:** ADR-001 (stateless control plane, one scan lane), ADR-010 (engine on a worker thread), Doctrine 1, 6, 14, `docs/DOCTRINE.md` §4 (one definition), the Merjax hook contract (section 6).

## Decision

For a queue row that is a **free pull-request row, or a free row for a non-default branch head** (the Merjax merge gate's shape), with a valid base commit, the hosted scan runs the engine in the **same diff mode the CLI uses** (`options.diffOnly` + `options.changedFiles`, `src/core/runner.js`) over the changed files plus their **direct importers and importees (one hop)**. Repo-wide modules still run over the whole tree and are held to the change. Every other row stays a full scan. The report says what was and was not checked, in its own field, never as a failed read.

## 1. What is true today (measured 2026-11-17 and 2026-11-18)

| Fact | Evidence |
|---|---|
| One scan lane on a 2 vCPU / 4 GB box. About 40 distinct heads arrive per hour, about 10 clear. Queue over 6 h: 7 to 69 queued, oldest up to 234 min. | Production queue history, 2026-11-17 (coordinator's measurement; not re-measured here) |
| A webhook row runs tier `deterministic`: the `full` suite minus the AI modules, 82 modules, over every file up to 4000. | `scan-worker.js` tier default; `scan-engine-dispatch.ts` `engineSuiteForTier`, `skipModulesForTier`; `scan-executor.ts` `ENGINE_MAX_FILES` |
| The row's base sha was used only to mark findings `inDiff` (`scan-executor.ts`, `changedLines`). It never narrowed the scan. `runFullEngine` took no diff option. | code read this session |
| The engine already has a diff mode: `_collectFiles` narrows every module that walks through it (`base-module.js`), `_scopeResultToChangedFiles` holds the rest to the changed set afterwards (`runner.js`, written after PR 422 reported 945 findings in untouched files). It was CLI-only. | `bin/gatetest.js --diff`, `src/core/runner.js` |

Measured with the scratch harness (hosted path: `runFullEngine`, suite `full`, AI modules skipped, 240 s budget), 18-core Mac, `/usr/bin/time -l`, 2026-11-18. "Diff" is the NEW hosted path: 5 changed source files plus their one-hop neighbours.

| Repo (files read) | Full: wall / RSS / modules that ran | Diff, one hop: wall / RSS / modules | Scan set |
|---|---|---|---|
| small (50) | 2.1 s / 148 MB / 82 | 1.2 s / 144 MB / 82 | 5 + 1 |
| gatetest (4000 of 6532) | 61.3 s / 515 MB / 82 | 24.1 s / 418 MB / 82 | 5 + 23 |
| davenroe (1673 of 1676) | **248 s / 1.71 GB / 73 of 82 (time-cut, BLOCKED)** | **58 s / 1.07 GB / 82** | 5 + 2 |

The davenroe full scan hits the hosted budget and defers nine modules ("partial, not a pass"); the diff scan completes all 82. The box is slower than this Mac; the ratios, not the seconds, are the claim. Repeat runs vary by about 15 % (davenroe diff: 58 s and 69 s).

Where the diff time goes (davenroe / gatetest, module time in seconds): the nine repo-wide modules below cost 30.9 of 59.1 (52 %) and 8.2 of 16.4 (50 %). `undefinedRef` (15.3 s / 2.2 s) and `secrets` (8.6 s / 1.3 s) walk the whole tree themselves and are narrowed only at the report.

## 2. Which modules are file-local and which are repo-wide

The one definition (Doctrine 4) is the engine's own: a module that sets `_respectsIncremental = false`, plus `incremental.skipList` in `src/core/config.js`. `repoWideModules` (`src/core/diff-scope.js`) derives the list from those at run time; nothing is hand-typed. On the measured runs it names nine that ran:

| Module | Scope in a diff scan | What it loses (honest, per check) |
|---|---|---|
| crossFileTaint | whole tree, report only findings anchored in the scan set or citing a changed file (runner rule) | Taint from a changed source to a sink in an unchanged file that is not a neighbour and whose message does not name the changed path. Sink in a changed file: fires (tested). Sink in an importee/importer of a changed file: in the scan set. |
| deadCode | whole tree, held to the change (tested both ways) | An export in an unchanged, non-neighbour file that becomes dead because of a two-hop change. The direct case (changed file stops importing X) anchors in X, a neighbour: kept. |
| importCycle | whole tree, **reports all findings** | It cannot attribute a cycle to a file (`file: null`), so the runner's file rule keeps every cycle: a cycle that does not touch the change is reported too (tested, `tests/diff-scoped-hosted-scans.test.js`). Not enforced against the change (no file, so not `inDiff`), but listed. A recorded limit, not a loss. |
| spineHealth | whole tree | Structural, repo-level findings carry no file and are kept. Not tested here. |
| duplicateCode | whole tree | The twin is cited in the finding: kept. A duplicate pair neither of which is changed: hidden (pre-existing). |
| envVars, openapiDrift | whole tree, held to the change | Tested both ways: a finding anchored on a changed file is kept, one anchored on an unchanged file is dropped. Loses: a changed route removed from code leaves the spec's "ghost route" finding on the unchanged spec, which is dropped (tested: the spec-side finding is absent). A full scan (every default-branch push, section 5) still finds it. |
| deployContract, cacheHeaders | whole tree | Config-anchored; not tested here. |
| undefinedRef | own whole-tree walk, report held to the scan set | A removed export's callers are direct importers, so in the scan set: kept. Undefined references in files two hops away: hidden. |
| Everything else (82 minus the above): secrets, security, syntax, codeQuality, ... | the scan set only (`_collectFiles`), or whole walk narrowed at the report | Issues in files outside the scan set, which a change reaches only by two hops or by coupling that is not an import (config, dynamic require, shared environment). |
| mutation, aiReview, agentic | not run (hosted-unsafe or AI, as on every hosted scan) | Unchanged by this ADR; reported as not run in the same sentence. |

**Decision per repo-wide module: run it over the whole tree and report only diff-related findings; do not skip it.** Reasons, with the numbers above: these are exactly the checks a file-local scan cannot do, they cost about half of the diff scan (about 30 s on davenroe), and skipping them would turn "checked the change" into "checked each changed file in isolation". Skipping them is the next lever if the box still queues (section 9). Repo-level findings with no file (README, license, lockfile) are kept, as in every diff run today; they are not diff findings but they are not new noise either.

**Dependency and config coupling.** A change to `package.json`, a lockfile or a config file reaches every file through no import edge. The dependency-aware checks (`dependencies`, `sbom`, `supplyChain`-class findings on files that did not change) are file-local or file-less: findings anchored on an unchanged file are dropped, and a `package.json` finding is reported only when `package.json` is itself in the change. So a PR that bumps a dependency is checked for the manifest's own findings, **not** for vulnerable call sites in unchanged source. That coupling is lost in a diff scan and found by the next full scan; a change that touches a manifest could be forced to full later (listed in section 9).

One hop was chosen over zero hops because a change can break code it did not touch: a changed export whose callers are not in the diff, an unchanged source reaching a changed sink. Both neighbours are one import edge away on the one import graph (`src/core/import-graph.js`, every edge kind). Two hops would grow the set fast (gatetest: 5 changed, 23 neighbours at one hop) for diminishing return; the loss is named above.

## 3. The coverage line and the callbacks

`engineMeta.diffScope = { scope: 'diff', base, filesChecked, changedFiles, neighbourFiles, filesNotChecked, repoWideChecks: { ranWholeTree, notRun }, sentence }`, built in `cli-engine-runner.js`. The sentence has one home, `diffScopeSentence` in `src/core/diff-scope.js`:

> diff-scoped: 5 changed files and 2 importing or imported files checked; 9 repo-wide checks ran on the whole tree and 3 were not run; the other 1666 files were outside this scan

Consumers, all through `gate-verdict.js` `diffScopeOf`:

- **Merjax callback** (`gluecron-callback.js`): a top-level `coverage: { scope: 'diff', base, filesChecked, filesNotChecked, repoWideChecks }`, and the sentence appended to `summary`. **Never `readPartial`**, whether top-level or in `details`; the wording never contains "be read from the git host". Merjax turns any `readPartial` into a could-not-judge non-verdict that blocks the merge (`hooks.ts`, `gate-check-display.ts`, read by the Merjax lead). A diff scope is a scope, not a failed read. `tests/diff-scoped-hosted-scans.test.js` pins the shape.
- **GitHub PR comment** (`github-callback.js` `notCheckedLines`): a `Scope:` line, on the full comment and on the public comment whenever it posts.
- **Commit status description:** the verdict reason carries the sentence (truncated by the 140-character limit; the comment is the full place).
- **Commit status description** (`github-callback.js` `buildDescription`, 140 characters): `Diff-scoped: 12 changed files clean · 9 repo-wide checks ran`; findings read `Diff-scoped: 12 changed files 3 issues`; a red check ends `· diff-scoped`. It never says "All N modules passed" for a diff-scoped result (tested). The Merjax commit status (`worker/tick/route.ts`) leads with `Diff-scoped: N changed files ·`.
- **Stored result and scan JSON:** `engineMeta.diffScope` rides in the stored `engineMeta` (free-form in `scan-result-schema.js`), and `budgetMetaOf` carries it into every response that returns the budget slice.
- **Consumers that print no scan wording** (checked 2026-11-18): `usage-ledger.js` reads the verdict for blocking counts only. No e-mail or digest renders a scan summary from this path.
- `tree-coverage.js` is untouched: it describes a capped READ (`coverageTruncated`). A capped read is never diff-scoped (section 4), so the two never overlap.

## 4. Fallbacks to a full scan (each named in `engineMeta.diffScopeFallback`)

`planDiffScope` (`src/core/diff-scope.js`, the one decision) returns `full` with a reason when: the switch is off; the row is not eligible; there is no base commit (initial push, unreadable base); the base tree could not be compared; the head read was capped or partial; no changed file was found; the change is over 150 files or 25 % of the repository **and the repository is small enough to scan whole** (fewer than `FULL_SCAN_MAX_FILES` = 1800 files, measured 2026-11-24: merjax.com at ~3600 files finished a whole-tree scan in 196-221 s of a ~230 s budget, and at ~3846 files 74 whole-tree fallbacks in 3 days averaged 244 s and ran out of budget, against 113 s for diff scopes); the change deletes or renames a file the import graph cannot follow (not `.js .jsx .mjs .cjs .ts .tsx .mts .cts`: a `.py`, `.go`, JSON, asset or config file has importers the graph cannot see) and the repository is under the same `FULL_SCAN_MAX_FILES`; or the subscription lookup threw (the tier is unknown, so the row is never narrowed).

**What no longer falls back (2026-11-24).** An **oversized change** (over 150 files or 25 %) in a repository of 1800 files or more stays diff-scoped: `planDiffScope` returns `{ scope: 'diff', oversized: true }`, every changed file is scanned, and one-hop neighbours are added only while they fit the same limit (`expandOneHop` `limit`). The report says so (`engineMeta.diffScope.oversized`, `limit`, and the sentence "N changed files is over the diff-scope limit of L, so every changed file was scanned and neighbours were limited to M"). A change that **deletes or renames JS/TS files** stays diff-scoped too: `planDiffScope` carries `deleted`, and `expandOneHop` adds every head file that imports a deleted or renamed path to the scan set (the deleted paths join the one import graph's file set, so the one resolver finds the importers; they are reported as `deletedImporters`). **A deleted or renamed non-JS path in a repository of 1800 files or more stays diff-scoped but is NOT looked for**: its importers are unknown, and every surface says so (`engineMeta.diffScope.deletedNotLookedFor`, and the sentence "importers of N deleted non-JS file(s) were not looked for: <paths>", which the gate verdict reason carries). Below the threshold it is a full scan, as before. A one-hop set over the limit is still bounded, never abandoned. Reason: merjax.com PRs 9905 (162 files), 10178 and 10210 (deletions) fell back to whole-tree scans that no longer fit the hosted budget, so every retry returned could-not-judge.

## 5. Who is diff-scoped, and who is not

`isDiffScopeRow` (`src/core/diff-scope.js`) is the one eligibility rule; the worker calls it. Measured 2026-11-18 from `events-push.js` and the merge-gate body pinned in `tests/events-push.test.js`: a Merjax merge-gate request is `{ eventId, repository, ref: "refs/heads/<branch>", sha, baseSha, source, mode: "blocking" }` with **no PR number** (`pullRequestNumber` normalises to null) and `baseSha` = the merge-base with the default branch. The first version of this ADR keyed on the PR number, so **every Merjax gate row was ineligible and the change would have done almost nothing for the backlog.** The rule is now:

| Row | Scan | Why |
|---|---|---|
| Free row with a PR number (GitHub webhook) | **diff-scoped** | the target |
| Free row for `refs/heads/<name>` where `<name>` is not default-looking (the Merjax merge gate, GitHub branch pushes) | **diff-scoped** | `baseSha` is the merge-base (gate) or the push's old sha (GitHub); the head is not the default branch |
| Push to the repository's stated default branch (any name: `canary`, `next`, `v2`, `gh-pages`); tags; any ref that is not `refs/heads/...` | full | **The real default decides whenever the event states it**: GitHub's `repository.default_branch` (read in `github-events.js` for push and PR events) and Merjax's `defaultBranch` (read in `events-push.js` from every request body, shipping on their side) are stored in the queue row's existing `metadata` JSON (no migration) and compared by `diffScopeRowDecision`. |
| Push to `main`, `master`, `trunk`, `develop`, `development`, `dev`, `production`, `prod`, `stable`, `release` **when no default is stated** | full | the name list stands in only when the event is silent. It errs toward full. Which rule decided is recorded in `engineMeta.diffScopeDecidedBy` (`pull-request`, `default-branch` or `name-list`). |
| Continuous ($49/mo) row | full | `CLAUDE.md` PRICING: "Scan every push", a paid tier. Narrowing it is Craig's decision (section 8), not built. |
| Full ($99), Scan+Fix ($199), Forensic ($399) | full | these tiers run through the paid job, not the worker's repo-host path; `scan-executor.ts` additionally refuses diff scope for any tier other than `deterministic` (tested for `full`, `scan_fix`, `nuclear`). |
| `api` host rows, module-scoped scans (`modules`) | full | different code path. |

What share of Merjax gate rows this makes eligible: by shape, **every gate row for a non-default branch that carries a `baseSha`**, which is every PR head (the host sends the merge-base on new branches too, Merjax PR 8700); a gate row without a `baseSha` falls back to full with "no base commit". The live share is **not measured**: the queue is not readable from here. Read `engineMeta.diffScope` against `diffScopeFallback` on stored results to get it.

A GitHub branch push (no PR number) is diffed against the push's old sha, so it checks only that push's changes; earlier pushes to the same branch were scanned when they arrived.

So **no paid tier delivers less than the pricing table says.** The free public-repo comment (D-AL, "only new findings in the diff") is unchanged in what it lists: those findings are line-attributed against the base as before. It gains one `Scope:` line when it posts; a clean scan stays silent, as D-AL decided (silence means no finding in the change, not a claim about the rest).

## 6. Rollout

`GATETEST_HOSTED_DIFF_SCOPE`: **default ON** (built means on); `0`, `off` or `false` restores full scans at once, with no deploy of code, and the result says "switched off" in `diffScopeFallback`. Stage 1 (this branch): ADR, engine plumbing, tests. Stage 2: merge under the merge contract; production pull-deploys. Stage 3: watch queue depth and oldest-queued age for 24 h; the switch is the rollback. Each stage is its own PR if the orchestrator splits it; nothing here touches Stripe, DNS or pricing.

## 7. Testing

`tests/diff-scoped-hosted-scans.test.js` runs the real executor and engine over an in-memory repository (base and head trees): finding in the diff reported / outside not reported; one-hop neighbour scanned / two-hop not; taint with the sink in a changed file fires / the same pair untouched is silent; a full scan of the same repository reports all of it (the positive control for every silence); paid tiers, no base, a deletion and the off switch are full; the worker marks only free PR rows eligible; the callback shape. Also run: the fast suite plain and under `GITHUB_ACTIONS=true`, determinism check, precision corpus, quick self-scan (results in the commit message).

## 8. Craig's decisions (recorded in `docs/ops/blocking-on-craig.json`, NOT built)

1. **Continuous PR rows.** Diff-scoping them would roughly halve the load of paying customers' scans, but it changes what the $49/mo tier delivers ("scan every push"). Today they stay full. Say "diff-scope Continuous PR rows" or "keep full".
2. (Not Craig's but needs the host) default-branch detection for non-default-branch pushes; see section 9.

## 9. Not built, and why

- **A recorded default branch.** The eligibility rule uses a name list because no event carries the default branch (section 5). Carrying it on the event (Merjax gate body, GitHub `repository.default_branch`) would replace the list.
- **Skipping repo-wide modules on very large diffs, or making `undefinedRef`, `secrets` and `duplicateCode` walk only the scan set.** About half of the remaining time. Needs the corpus to prove no loss.
- **Two-hop neighbours, and importers of deleted non-JS files in a large repository.** Importers of deleted JS/TS files are now scanned (section 4); two hops are still not followed, and the importers of a deleted `.py`, `.go`, JSON or asset file are named as not looked for (a language-aware import graph would close it).
- **Forcing full on a manifest change** (`package.json`, lockfiles, workspace config), see the coupling note in section 2.

## 10. Cost, risks, alternatives rejected

- **Cost:** one new engine file (about 110 lines), plumbing in five website files, one test file. The import graph is built once per diff scan: 1 to 3 s included in the numbers above. No new dependency, no new store.
- **Risk:** a defect two hops from a change is not reported on that PR; the next full scan (every default-branch push) finds it. The sentence on every surface says the other files were outside the scan, so the tick is never for the whole repository.
- **Rejected: a bigger box.** It is Craig's money (Boss Rule 5/9) and treats the symptom: the work per row is the problem, and a diff scan is 2.5 to 4 times cheaper in wall time.
- **Rejected: scan concurrency 2.** A davenroe full scan peaks at 1.71 GB (measured); two in 4 GB, beside Postgres and the web process, do not fit. A diff scan peaks at about 1.07 GB on the same repository, so concurrency 2 becomes thinkable only after this lands; it is a separate decision.
- **Rejected: skip the repo-wide modules in diff scans.** Fastest, but it removes the only checks that see across files (section 2).
- **Rejected: fork the diff logic for the hosted path.** The engine's diff mode already exists and has its own tests; the hosted path passes it the same two options.
- **Rejected: report diff scope as `readPartial`.** It makes the host refuse to judge and blocks merges (section 3).
