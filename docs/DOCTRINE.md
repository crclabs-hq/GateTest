# GateTest Engineering Doctrine

> The Bible (`CLAUDE.md`) holds the rules. This file holds the *method* — how a
> professional works on this codebase so the rules are met by construction,
> not by memory. Every principle here was paid for: each one names the defect
> that proved it. Read it before touching the engine; re-read it when a fix
> feels obvious.

Doctrine is short by design. The evidence for each principle is one sentence
and a commit or PR you can open. When a principle stops being true, change it
here and say why — never leave it to drift.

---

## 1. The bug shape that matters most is "reports success while doing nothing"

A scanner that crashes is a bad day. A scanner that says *clean* over code it
never read is a bad quarter, because nobody looks again. The whole 2026-09-04
session was this shape: the customer gate ran `--report-only`, the "known-good
corpus" was two synthetic fixtures, `checkTsSyntax` returned *valid* when the
compiler was missing, the WordPress probes reported *Good* when the site was
unreachable, and `--diff` printed "diff-only (20 files)" over a report of 379.
The same shape hides in capability that is built but never switched on (Craig 2026-11-15, "built means on"): `cveFeed` was built and tested but never registered, so it ran nowhere while the docs told users to run it. Turning it on, with tests, is the fix; it stays off only on recorded evidence of harm.

**Method.** Every time you touch a code path that can return a success value,
ask: *what happens when the input is missing, the tool is absent, the network
is down, or the loop ran zero times?* If the answer is "it says clean", it is a
defect. Prefer three-state answers — checked-and-clean, checked-and-found,
**not checked** — and make the third state visible to the customer (the PR
comment's "Partial scan" / "Not checked" lines, the console's "Deferred" line).

## 2. Precision is measured on code we did not write

Every rule in this engine was tuned against this repository, so this
repository is the one codebase on which its false-positive rate *cannot* be
measured. On 2026-09-04 the self-scan was green while express, flask, fastify,
got, zod and hono were all blocked.

**Method.** `reliability-corpus/real-world.json` pins twenty third-party
repositories at exact commits, each with a blocking ceiling that only ratchets
down, plus OWASP NodeGoat held to a *floor* so precision cannot be bought with
silence. A floor may be lowered only by judged false-positive verdicts (the one
helper `tests/helpers/precision-ratchet.js`: same repo, module, rule, file and line,
a reason, a `fixRef`, dated on or after the base commit) for each lost unit; a
ceiling may only go down. `node scripts/real-world-precision.js` runs them; the Merjax (formerly Gluecron)
nightly runs it in shards (`.gluecron/workflows/precision.yml`,
`docs/ops/precision-nightly.md` — GitHub CI ran it on every push until
Actions stopped on 2026-10-08); `/precision` renders it. **Any change to a rule's recall or scope is
unvalidated until the corpus says otherwise** — a first fix for Ruby backticks
took Rails from 56 to 127 and the corpus was the only thing that noticed.

## 3. No rule ships without a control pair

A test that proves a rule *fires* is half a test. The other half proves it
*stays quiet* on the shape it resembles. Three fixes in one session had a
first cut that the negative control rejected (the label-shape rule that
skipped `secretpass1`; the strict-to-loose regex; the backtick command form).

**Method.** For every rule change: one positive control (the real line from the
repo that exposed the bug, verbatim), one negative control (the legitimate
idiom next to it). When a probe reports *silence* — "this module finds
nothing", "this test never fires" — it needs its **own** positive control
first; three "SILENT" reports in one session were the probe being broken.
Name the file the shape came from in the test's comment.

## 4. One definition, imported — never a private copy

Six modules had their own `TEST_PATH_RE`; 36 had their own directory walk;
five decided "is this a route handler" with a hand-spelled `app.post`; the
domain lived in 55 string literals. Every private copy drifts, and the drift
is always toward the author's own repo.

**Method.** The canonical definitions and where they live:

| Question | One place |
|---|---|
| Which files does a module see? | `BaseModule._collectFiles` (honours `--diff`, the exclude list, `_respectsIncremental`) |
| Which directories does a walk never enter? | `src/core/walk-excludes.js` (`WALK_EXCLUDES`, `WALK_EXCLUDE_SET`, `isExcludedDir`) — every walker imports it, and `tests/walk-excludes.test.js` fails on the *shape* of a private copy (a literal list naming `node_modules` beside `.git`) anywhere under `src/`. 2026-09-05: fifteen such copies were found, each a different subset; the import graph's also skipped every dot-directory, so `.storybook/` and `examples/.experimental/` were invisible to the graph while other modules scanned them |
| Is this a test path? | `src/core/test-paths.js` (`isTestPath`, `TEST_PATH_RE`) — modules reach it as `BaseModule._isTestPath`; core files (dependency reachability, session telemetry) import it directly. `tests/test-path-canonical.test.js` forbids any other declaration in `src/modules` and `src/core` |
| Is this an illustration / harness dir? | `src/core/scan-scope.js` |
| Is this file an HTTP handler? Is session middleware in play? | `src/core/route-grammar.js` |
| What depends on what? | `src/core/import-graph.js` |
| Which of the customer's test files does a diff touch? | `src/core/test-impact.js` — the reverse closure of the changed files over the import graph's `fullGraph`, filtered by `test-paths.js`; `unitTests` and `integrationTests` both plan their run through `planTestRun`. It never skips silently: config, deleted, non-JS or unimported changes, an unclassifiable test-directory file and a script it cannot pass files to all run the FULL set and print why; a test that reaches a computed `require` is kept and named (the graph reports those per file as `dynamic`) |
| Which packages does this file import? | `src/core/import-graph.js` `externals` — the bare specifiers left over once the graph has resolved everything internal, read from the same statements and the same masked text as the edges, each with its line, how it resolved (`unresolved` / `workspace` / `alias`) and whether every import of it is type-only (`dependencyReachability` counts production imports from it; `aiHallucination` reports the unresolved ones against the nearest manifest, over its own file set, and says which files the graph never read; Vue / Svelte script blocks keep a regex fallback because they are not JavaScript files) |
| What does this specifier resolve to — a tsconfig alias, a workspace package, a `.js` written for a `.ts`? | `src/core/module-resolution.js` (the import graph and the dead-code extractor both resolve through it) |
| Is this file run rather than imported — a package main, a hook, a route file, a tool config, a fixture, a Django `apps.py`? | `src/core/entrypoints.js` |
| What does this Python specifier resolve to — `from ..x import y`, a src-layout package, `'app.module.Class'` in a settings string? | `src/core/python-imports.js` (`deadCode` reads reachability through it; the extractor joins statement continuations with its `logicalLines`) |
| Is this import emitted, and is its binding read while the module graph is still loading — type-only (elided), load-time, or deferred to call time? | `src/core/import-elision.js` (`importCycle` reads the `loadGraph` / `runtimeGraph` views it produces) |
| Where do the strings, comments and regex literals begin and end in this source? | `src/core/source-strip.js` — `stripStringsAndComments` (JS/TS), `stripPythonStringsAndComments`, `stripShellLiterals` (bash grammar, moved out of `bash-safety`), `stripLineLiterals` (the line-level fallback for languages with no parser), and `literalKindAt` (is this column code, string, regex or comment — quote parity on the masked line, looking upward past blank masked lines). `maskSource(text, filePath)` decides which grammar a file gets — Python by extension, shell by extension or shebang, `#`-comment languages line by line, the JavaScript grammar for the C-like rest — and modules reach it as `BaseModule._maskedLines(content, rel)` / `_insideLiteral` / `_matchOnRaw`; the confidence scorer masks through the same call (until 2026-09-05 it ran the JavaScript grammar on `gradlew`, where a `/*)` case pattern opened a phantom comment and a real `eval` scored 0.2); `syntax.js`, the elision tokenizer, the import graph, `confidence.js`, `guarded-catch.js`, `inner-html-safety.js` and `homoglyph` import it directly. The pattern is: match on the masked line, read captured text from the raw line at the same offsets — a rule that must read string content (a route path, a bracket env key, `app.disable('csrf')`) runs on the raw line and requires the match START to be code. 2026-09-05: twenty-two modules and four core files each had a private quote counter (`_isInsideStringLiteral`, `_stripJsStrings`, `isInString`, `maskNonCode`, `_maskedSource`, `_stripStringsKeepTemplateInterp`, …), none of which could see a template literal or a block comment opened on an earlier line; `tests/string-guard-canonical.test.js` now fails on the *shape* of another one (a `quote = ch` walker, an `inSingle = !inSingle` toggle, the dead names) anywhere under `src/` except the home |
| Where do the top-level commas fall in this argument list / type parameter list? | `src/core/source-strip.js` `splitTopLevel(expr, sep, { angle })` — brackets and quotes judged on the masked twin (`undefined-ref`'s declaration reader and `inner-html-safety`'s argument splitter import it) |
| Which packages make up this workspace, which manifest governs a file, what does it declare? | `src/core/workspaces.js` (`listWorkspacePackages`, `nearestWorkspacePackage`, `manifestDeclares`) |
| Where do the migrations live — and is that directory a migration tree or a framework? | `src/core/migration-dirs.js` |
| Is this file a shell script? | `src/core/shell-files.js` (extension or shebang; binaries and prose out) |
| What is this finding's identity? | `src/core/report-provenance.js` `fingerprintFindings` (shared with the determinism gate) |
| What is the repo-relative form of a path — the one a finding id, its `file`, a `.gatetestignore` line and a baseline fingerprint carry? | `src/core/repo-path.js` (`repoRelative(root, abs)`, `toPosix(p)`) — always `/`-joined. `path.relative()` answers with the OS separator, and until 2026-09-13 every module embedded that raw answer, so the same finding was `a11y:html-lang:src\index.html` on a Windows checkout and `src/index.html` on the Linux CI gating the same commit (KI #109: 114 tests red on Windows only, and a `.gatetest/baseline.json` written on one OS silently not matching on the other). 150 call sites in 86 files now go through it; `finding-registry`, `ignore-file` and `baseline` delegate their private normalisers to `toPosix` |
| Which OWASP / SOC 2 / CIS control does a module speak to? | `src/core/compliance-mappings.js` (the website and the SARIF reporter import it) |
| What severity does this finding show — on the CLI, the hosted free suite, the PR comment? | `src/core/severity-map.js` (`bandOf`: blocking / held / warning / info from the engine's `severity` + `blocking`, each with its glyph and word); the website re-exports it (`website/app/lib/severity-map.js`). 2026-10-08: one console.log was an error in the CLI, a warning on `/playground` (a per-module table in `scan-grade.js`) and info on the preview; `tests/one-severity-map.test.js` runs one fixture through all four surfaces |
| Which `.gatetestignore` line silences it? | `src/core/ignore-file.js` `suggestLine` (verified against the matcher) |
| Where does a scan write — reports, history, memory, caches, the SBOM — and may it write at all? | `src/core/report-paths.js` (`resolveReportDir(config \| root)`, `writableReportDir`, `resolveMemoryRoot`, `artifactsDisabled`, `applyEmbedderArtifactPolicy`; the layout table is its header). 2026-10-15: `--report-dir` had reached only the writers that already imported it — SARIF and JUnit still wrote into the checkout, the ETA history nested a second `reports/`, and the MCP server wrote eight files into every checkout it scanned; `tests/report-dir-everywhere.test.js` now fails on a `.gatetest/{reports,memory,screenshots}` path built anywhere else under `src/` or `bin/` |
| May this scan believe what the repository commits about itself — `.gatetestignore`, an `ignore` list in `.gatetest.json`, a baseline, accepted risks, a noise-softening memory file, a flaky-test ledger? | `src/core/trust-context.js` (`resolveTrust`, `COMMITTED_SOFTENING`, `buildTrustRecord`, `disclosureSentence`). `trusted` is the default (the CLI and the owner's CI Action, unchanged); `untrusted` ignores every committed softener and the report says how many rules it did not apply (`summary.trust`). A scan is untrusted when the caller asks (`options.trust`), the CI step sets `GATETEST_TRUST=untrusted`, or a value is neither word (fail closed); `options.hosted` has no effect, because a paid hosted scan of a customer's own repository goes to the payer only. A scan that has an owner's gate (a commit status, a verdict) is run ONCE, trusted, and records what the softening hid (`summary.trust.suppressed`, built by `finding-registry` `suppressedFindings` from the marks the runner already sets, capped at 200, no evidence or suggestion); the free public PR comment (`lib/public-pr-comment.js` `publicView`, used by `planPublicPrComment` and `scripts/post-scan-summary-comment.js`) adds those back, filtered to the change like any other finding, and says "Repository-committed softening was not applied to this comment". For a public repository's hosted job the worker carries the records through the scan executor's change attribution (`runWithSuppressedCarried`, `splitCarried`) and the owner's findings and verdict are unchanged. A surface with no owner's gate (a future public grade or page) runs genuinely untrusted (`options.trust`, or `runWithTrust`). The free public PR comment pins `PUBLIC_COMMENT_TRUST`: a run that hid findings it cannot list is never read as clean there. `.gatetestignore` is honoured for the owner and ignored (path globs included) and disclosed everywhere else; the owner's false-positive control is not a claim a stranger can read as proof. `tests/untrusted-softening.test.js` runs each input trusted and untrusted |
| The public origin | `src/core/site-url.js` / `website/app/lib/site-url.js` |
| The module count, the corpus numbers, page dates | generated: `site-stats.json`, `precision.json`, `build-info.json` |

If you find yourself writing a second answer to one of these questions, stop
and import the first. If the first is wrong, fix it there — every caller gets
the fix.

## 5. Segments, not substrings; tokens, not substrings

`includes('.git')` matches `.github`. `includes('test')` matches
`src/latest/`, `contest/`, `attestation.js`, `inspect.js`. `/==[^=]/` matches
inside `=== 'x'`. `dir.includes('dist')` on an *absolute* path hides an entire
checkout under `/home/ci/build/`. Every one of these was live in this codebase
and every one was a recall hole — a file silently exempted from a check.

**Method.** Path tests anchor on segment boundaries: `/(?:^|\/)tests?(?:\/|$)/`.
Token tests anchor on token boundaries: `(?<![=!])==(?!=)`. Exclude lists
compare *segments*, never `includes`. `tests/test-path-canonical.test.js`
forbids the shape across `src/`, `bin/` and `website/app/lib`; extend its word
list when you find a new one rather than fixing the one instance.

## 6. Say what was not checked

A report that lists findings implies the rest was verified. Deferred modules,
truncated file coverage, an engine fallback, a skipped language, a suppressed
finding — each is a hole in that implication, and each must be printed where
the report is read: the console (`Deferred:`), the PR comment (`Not checked:`,
`Partial scan`), the JSON report (`provenance.modules.{skipped,deferred}`).

**Method.** Any new "skip" path adds its reason to the summary the reporters
consume. A pass that came from a fallback may not wear the green tick.

## 7. Generated over typed

A number typed by hand is a number that will be wrong later: module counts
(`120` survived in 231 places after module 121 shipped), corpus results,
"last updated" dates, permission lists. If a fact can be produced by running
the thing it describes, produce it and import it, and let a test fail when
the import and the copy disagree.

**Method.** `scripts/generate-site-stats.js`, `scripts/real-world-precision.js
--write-json`, `scripts/head-to-head.js`, `scripts/generate-build-info.js` —
extend these rather than adding a literal. `tests/module-count-sync.test.js`,
`tests/precision-page-sync.test.js`, `tests/head-to-head.test.js`,
`tests/comparison-reviewed.test.js` and `tests/site-url.test.js` are the
tripwires. A competitor's number is held to the same rule: the head-to-head
table writes "not measured" and the reason for any tool nobody ran.

## 8. Verify in the environment that decides, after the last edit

Four reporter tests were green locally and red in CI because `src/index.js`
attaches two extra reporters under `GITHUB_ACTIONS=true`. A green self-scan
predated the edit that added an undeclared env var, and CI's self-scan blocked
on it. "It passed for me" is only evidence about the environment it ran in and
the moment it ran.

**Method.** The merge gate runs the fast suite once, under the Actions
environment (`GITHUB_ACTIONS=true`, the environment that decides — since
2026-10-27, GT-1.2, after a measured run showed plain and Actions results
identical on every file; `tests/reporter-auto-attach.test.js` pins the one
env-keyed behaviour from both sides). Locally either mode is fine; run the
quick self-scan **last**, before every push. A rule
change also runs the real-world corpus: locally, or by dispatching the
Merjax "Precision corpus — Nightly" (`.gluecron/workflows/precision.yml`)
on the branch before merge and citing the run — the merge gate does not run
the corpus, so a rule change merged without one is unvalidated. A module
change also runs `scripts/determinism-check.js`. Reproduce a CI failure locally *first*, then
show the same command passing; one validated push beats three speculative
ones.

**The runner itself is a thing to verify.** For a year the suite ran as
`node --test --test-force-exit …`, adopted because one file left a handle open
and the bare runner hung for hours. Measured on 2026-09-05: that flag exits the
runner as soon as the tests it has *heard of* are done — a child still
streaming its later suites is cut off, its tests are never counted, and the
exit code is 0. The same tree reported 50, 77 and 61 tests on three runs; a
single file alone reported 63, 40, 33, 63 names. Every `# fail 0` produced
that way was evidence about whichever tests finished first (§1's bug, in the
tool that was supposed to catch §1's bug). The suite now runs through
`scripts/run-tests.js`: one plain `node --test` per file, ended only after its
final summary line is read, so a leak is killed on our terms after every
result is in, a file that ends without its summary is a failure, and a file
whose event loop never drains is reported *cancelled* rather than force-exited
in silence — which surfaced two such files on the first run. The check that a
test command counts what it claims to: run it three times on the same tree and
compare the test-name sets, not the pass line.

## 9. Our own scanner reviewing our own PR is the best bug report we get

The merge gate runs GateTest's own quick self-scan and full scan on every PR
to this repository (`.gluecron/workflows/ci.yml`; GitHub Code Scanning did
it until Actions stopped on 2026-10-08). On 2026-09-05 five of its findings on one PR were the scanner's, not the code's:
a regex that matched inside `===`, an orphan rule blind to `@/` aliases, a
catch-that-exits counted as a swallow, prose in a docs table read as fake
fixes, a line-ending rewrite read as a 510-line change. Each one was fixed the
same day with a control pair.

**Method.** Treat every bot finding on our own PRs as a bug report with two
possible defendants — the code or the rule — and close it against one of
them. Never `.gatetestignore` a finding on this repository without first
deciding which defendant it was.

## 10. Expect the worst of prior work — and prove it either way

Craig's standing instruction: the earlier sessions were weaker; assume every
claim in the code is untested until you have run it. This is not cynicism, it
is the measurement stance: the eight-language claim had been measured on one
language; the badge `?repo=` parameter was advertised for months and never
read by the handler; the "PR scan drops to 3–10s" comment described a walk
that 22 of 25 modules ignored.

**Method.** When you touch a subsystem, run it end to end once on real input
before trusting its comments. Reconstruct deleted code and diff the outputs
when replacing it (the walk unification proved 36 file sets identical by
reconstruction). Measure before and after; write the numbers in the commit.

## 11. Parallelise mechanical work; verify by reconstruction

Thirty-six file walks, fifty-five domain literals, a 121-module audit — each
was done by background agents with a precise brief, disjoint files, no
commits, and a report table. The brief carried the acceptance test; the
agents carried the diff. What made it safe was that every agent proved
equivalence (old walk vs new, file set vs file set) rather than asserting it.

**Method.** Agents get: the exact files they may touch, the tests they must
run, the control they must show, and "do not commit". The orchestrator runs
the full suite, the self-scan and the corpus once everything lands, and
commits in coherent units. Never let two agents edit the same file: each agent gets a disjoint file set.
There is no cap on how many agents run at once (Craig 2026-10-27: "we shouldnt have a two agent limit ive said many times if we need more agents then lets run them rather than starving production"); the cheapest model that passes the control pair and no polling still apply. The earlier two-agent limit is withdrawn.
A brief for a PR that may be armed also says: never push to an armed PR's head — disarm auto-merge first, push, obtain a fresh strictly read-only Hostile Audit (`VERDICT: READY`) on the new head SHA, then re-arm `merjax_set_auto_merge(enabled: true)`, because Merjax does not disarm on a push (`AGENTS.md`, `CLAUDE.md`, `docs/handoff/LEDGER.json` `mergeContract`). Dual-Lane Delivery (`AGENTS.md` §2) serializes hot-file ledgers (Lane 1) while running 3–5 parallel zero-overlap builders in isolated worktrees (Lane 2).

**Proven again 2026-10-21/22 (three lessons, each paid for):**
- *An exemption is a new way for a real bug to go quiet.* Two false-positive batches passed CI and their own tests, then an adversarial reviewer found 9 and 15 real vulnerabilities that fired on the base and went quiet on the head. The cause each time: the proof judged only the FIRST match on a line, or was not anchored to the use site. The method: every exemption judges every match on the line, is anchored at the match column, masks comments and strings via the one source-strip definition, and a proof that throws keeps the finding. The reviewer writes probes that try to sneak a real bug past the fix, run on base AND head.
- *Green CI is not a review.* PR 6803 was merged at its unreviewed head by an actor outside the driving session while its review said CHANGES NEEDED; main carried the regression until the fixes landed. Every PR commit therefore requires an independent strictly read-only Hostile Audit (`VERDICT: READY` posted on that exact head SHA) before `merjax_set_auto_merge(enabled: true)` is armed (§13).
- *Agents here act as the owner.* The network proxy injects the owner's Merjax token into every request to `*.merjax.com`, so a subagent's "probe" of a merge endpoint is a real, authenticated merge attempt. Direct `merjax_merge_pr` is strictly forbidden; only `merjax_set_auto_merge(enabled: true)` after a recorded read-only `VERDICT: READY` on the exact head SHA (no hold, draft, or §3 Boss Rule gate) is allowed (`AGENTS.md`, `CLAUDE.md`).

## 12. Edit files the way their bytes are stored

A Python text-mode read/write turned `docs/ARCHITECTURE.md` (CRLF) into LF —
a 510-line diff for a one-line change, which then lit up five fake-fix
patterns on prose. Scripted edits must preserve line endings, encoding and
BOMs (several website files carry a BOM).

**Method.** Before a scripted edit of a file you did not create, check its
line endings (`grep -c $'\r$'`) and edit in binary mode if they are CRLF.
After any scripted sweep, read `git diff --numstat` and question any file
whose change count is far larger than the edit.

## 13. Commit as coherent units; push and merge without being asked

**The merge is automatic (Craig 2026-09-05: "we need to automatically push
and merge"; modernized Craig 2026-12-06: zero parked PRs) — behind the Two-Key
contract.** On Merjax: open the PR unarmed, obtain an independent strictly
read-only Hostile Audit posting `VERDICT: READY` on the exact current head SHA,
then arm `merjax_set_auto_merge(enabled: true)` (when no Owner hold, draft flag,
or §3 Boss Rule stop-gate applies) so Merjax's merge train lands it automatically
once required CI checks pass green; see `AGENTS.md`, `CLAUDE.md`, and
`docs/handoff/LEDGER.json` `mergeContract`. Direct `merjax_merge_pr` is strictly
forbidden. Nobody waits on Craig for internal engineering work, and a red PR is
never "waiting on review" — on `NEEDS_REPAIR` or any failed gate, the read-only
auditor documents root-cause `file:line` findings for a builder to disarm (if
armed), fix cleanly, verify locally, push, re-audit on the new head SHA, and
re-arm. *Until 2026-10-25 this read: GitHub auto-merge armed at open, merging
the moment checks were green, which let PR 6803 land unreviewed (§11).*

Craig's standing instruction: *always push and merge our PRs.* A branch that
sits unmerged is work the customer cannot use and a merge conflict waiting to
happen. The unit of a commit is one cause — one bug, one move — with the
measurement in the message; the PR body is a reviewer's map, not a diary.

**Method.** Per commit: what changed, why (with the line that exposed it), how
it was measured, what was deliberately not done. Per PR: open unarmed on Merjax,
obtain a separate strictly read-only Hostile Audit (`VERDICT: READY` posted on
the exact current head SHA), and arm `merjax_set_auto_merge(enabled: true)` so
the merge train lands it once CI is green (no hold, draft, or §3 Boss Rule
gate); on `NEEDS_REPAIR` or a failed gate, disarm (if armed), fix root cause
cleanly, verify locally, push, re-audit, and re-arm (`AGENTS.md`, `CLAUDE.md`,
`docs/handoff/LEDGER.json` `mergeContract`). Every merge is a production deploy
(the box pull-deploys Merjax main). A red PR is never "waiting on review".

## 14. Speed is a precision feature

A gate that takes ten minutes is a gate teams learn to skip; one that takes
eight seconds on a PR runs on every push. The 17s → 8s diff scan came from
correctness work (the walk unification), not from tuning. The Bible's bars —
quick scan < 15s, full scan < 60s — are precision bars in disguise.

**Method.** Measure wall-clock on the standard commands before and after any
change to the runner, a walker, or a module's file set, and put the numbers
in the commit.

## 15. Security posture is measured, and patches have a clock

GateTest holds customers' code and the keys to their git hosts, and ships a CLI that runs inside their CI. Its own posture is a product feature and is measured like one. Every credential has a scope, a TTL, an owner and, where the provider supports it, an IP restriction, recorded in `docs/ops/credential-inventory.json`. Patches have a clock: critical or KEV-listed within 24 h, high within 72 h, Postgres minors within 72 h, Node security releases within 7 days, everything else within 14 days. `doctor` and `/api/platform-status` report days behind, and a stale floor reads *not checked*.

**Earned by.** The Cursor/Fireworks breach (2026-11), where one vendor key led to a poisoned extension shipped to developers, and by our own 2FA-bypass npm token publishing without provenance.

**Method.** `tests/credential-inventory.test.js` fails when a catalogue secret has no inventory entry. `docs/ops/INCIDENT-RESPONSE.md` is the first-hour runbook. Design: `docs/plans/ADR-015-security-first-gate.md`.

## 16. Every rule has a measured precision and a standing

"Zero false positives" is a target enforced by measurement, not a claim. A rule blocks only while its reconciled precision lower bound — the stricter of the two-sided 95% Wilson lower bound (`z = 1.96`, requiring 73 clean findings for 0.95) and the exact one-sided 95% Clopper-Pearson lower bound (`alpha = 0.05`, ADR-034 §3) — is at least 0.95 over at least 20 judged findings spanning `max(12, ceil(tp / 5))` distinct repositories (capped at 5 true positives per repository), with synthetic answer-key evidence never able to promote a rule without at least 20 agreeing real-code judgements (ADR-034 §7). Below 0.80 it reports *not checked*, with the reason printed. Bars only tighten. Field telemetry can demote a rule but never promote one, and it can never take `secrets`, `supply-chain` or `injection` rules below warning.

**Earned by.** `data/rule-demotions.json`, generated once (2026-09-17, zero scans) and never again.

**Method.** Per-rule precision comes from the corpus verdicts (`reliability-corpus/real-world.json`); the build-plan items GT-S.12 to GT-S.16 make the loop automatic.

---

---

## How to use this document

- **Starting a session:** read the Bible, then this file, then `docs/BUILD-PLAN.md`
  and `docs/plans/build-plan.json` for the current work queue and `docs/ROADMAP.md` Known Issues.
- **Starting a rule change:** principles 2, 3, 5, 8 — corpus, control pair,
  segments, verify in CI.
- **Starting a refactor:** principles 4, 10, 11, 12 — one definition,
  reconstruct and diff, parallelise safely, preserve bytes.
- **Finishing anything:** principles 6, 7, 13 — say what was not checked,
  generate the facts, ship it.
