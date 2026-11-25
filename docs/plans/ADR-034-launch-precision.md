# ADR-034: Launch precision: labelled answer keys, absorbed open-source engines, AI referee, report-first default

**Status:** PROPOSED, 2026-11-25. Design only; nothing in this PR changes code. Stage 0 to 2 below are routine work inside the approved architecture; every stage that adds a dependency, runs a third-party binary on the box or changes what blocks at launch waits for Craig (section 6).
**Plan item:** `GT-F.315` in `docs/plans/build-plan.json` (open; the plan has no "proposed" status).
**Number:** 034. Highest file on `merjax/main` at `a0bf03155` is 032; 033 is taken by the flywheel recipe-lookup ADR of PR 10095 (cited by `GT-F.300`, file not yet on main), and no remote ref carries 034 or above (`git ls-remote merjax`, 2026-11-25).
**Builds on:** ADR-021 (rule standing gates blocking), ADR-030 (model gateway and redactor; PROPOSED, not built), ADR-029 (amber state), DOCTRINE 2, 3, 16.
**Rewrites:** none now. Stage 5 changes the launch blocking default, which ADR-021 section 4 sets as "blocks by standing, grace until 2027-01-17"; the amendment lands with that stage, not here.

## Decision

1. Precision is **measured against labelled answer keys we did not write**, nightly, per rule. Hand-judging becomes the fallback, not the source.
2. For the classes where a mature open-source engine already beats our rule, we **absorb the engine behind our module** through a subprocess adapter instead of tuning our own regex further. Missing binary means NOT CHECKED, never a pass.
3. A **blocking** finding gets one AI referee call that can only **demote or confirm**, never promote. No key, no call: the finding keeps its deterministic standing, labelled "not refereed".
4. At launch **only proven rules block**; everything else reports. Candidate list in section 4.

## 1. What is true today (measured 2026-11-25)

| Fact | Value | Source |
|---|---|---|
| Unseen open-source repos scanned | 19 | lead measurement, 2026-11-25 |
| Repos on which `main` blocked | 18 of 19 | same |
| Blocking code findings hand-judged | 260 (sample B 167, sample A 93, the top 8 rules) | `verdicts-A.jsonl`, `verdicts-B.jsonl` in the session scratchpad (not in the repo), PR #10459 |
| Deserved to block | 3 (1.2%; all from B) | same |
| Real but warning-grade | 106 (13 from A, 93 from B; 40.8%) | same |
| False positives | 123 (70 from A, 53 from B; 47.3%) | same |
| Unsure (U) | 28 (10 from A, 18 from B; 10.8%) | same; counts read from the two files 2026-11-25 |
| Rule standing | 0 proven, 55 warning, 86 unproven | lead measurement; `src/core/rule-standing.js` is the function |
| Grace | `GRACE_START` 2026-11-18 plus `GRACE_DAYS` 60 ends 2027-01-17 | `src/core/rule-standing.js` lines 43 to 44 |
| Proof bar | Wilson lower bound (z 1.96) at least 0.95 with at least `MIN_JUDGED` 20 judged; warning at 0.80 | same, lines 35 to 38 |
| Verdict store | one file today, `reliability-corpus/verdicts/estate-a-2026-11-21.json`, whose `apply` list names the only rules the evidence may move (4 rules) | read this session |
| Tuning set | Merjax, Tallrig and GateTest code | lead; it did not generalise |
| Engines already in `src/` | none run as a subprocess; the names `gitleaks` and `nosemgrep` appear only as ignore markers (`src/core/foreign-markers.js`) | `git grep`, this session |

**Arithmetic that shapes everything below.** A rule with zero false positives needs `n / (n + 3.84)` at least 0.95, so **73 judged true positives** to reach `proven`; 20 judged gets only 0.84, which is `warning`. At our hand-judging rate (one repo gives 404 judgements and four proven-eligible rules) reaching `apply` by reading findings does not scale to 141 rules. A labelled key gives hundreds of judged cases per rule per night.

## 2. Labelled benchmarks as the precision oracle

Licences are from memory of each project's published terms; every row says **verify** until a lawyer or a read of the licence file in the fetched tree confirms it (section 6). None is vendored into this repository: the nightly job fetches a pinned commit into a scratch directory and discards it.

| Key | Licence (verify) | Languages | Modules it can score | Label shape |
|---|---|---|---|---|
| OWASP Benchmark | GPL-2.0 (project); treat as data fetched at run time, never bundled | Java (the maintained suite); Python and JS variants exist, state unverified | `security` (sqli, xss, path traversal, command injection, weak crypto, weak hash, insecure cookie), `cookie-security`, `crossFileTaint` | `expectedresults-*.csv`: test name, category, real vulnerability true/false |
| NIST SARD / Juliet | NIST-published, US government work, believed public domain; verify per test-suite page | C, C++, Java, C# (Juliet); some PHP and Python suites in SARD | `csharp`, `java`, `security`, `resourceLeak`, `raceCondition`, `redos` where a CWE maps | CWE directory names, `_bad` and `_good` functions are the label |
| CVEfixes | dataset CC BY 4.0, collector MIT, underlying code carries each repo's own licence; verify | many (around 27 per its paper; verify) | any module with a CWE mapping: the pre-fix file is a positive, the post-fix file the negative | CVE, CWE, fix commit, changed methods |
| GitHub Security Advisories and OSV with fix commits | advisory database CC BY 4.0; OSV per-source, mostly CC BY 4.0; verify; code per repo | npm, PyPI, Go, Maven, RubyGems, crates | `cveFeed`, `dependencies`, `sbom`; with fix commits also `security` | advisory id, affected range, fixed version, `fixed` commit |

**Scoring.** One nightly job, `scripts/answer-key-precision.js`, runs the same engine the customer runs over a key's `_bad` and `_good` sets and emits, per rule id (`src/core/rule-identity.js`), `tp, fp, fn, tn`, precision, recall and the Wilson bound.

| Property | Design |
|---|---|
| Mapping | one table, `reliability-corpus/answer-keys/map.json`: key category (CWE) to GateTest `module:rule`. A category with no mapped rule is a **recall miss**, reported as `not checked`, never silent |
| Honesty | a key says what is vulnerable, not what GateTest should call it. Any finding on a `_bad` file in the right CWE counts as tp for the mapped rule; a finding of another rule there is neither tp nor fp (unlabelled), counted separately so no rule is flattered |
| Bias guard | synthetic suites over-represent clean patterns. Rule standing from a key uses the key's `n` but is capped at `warning` unless real-world verdicts (section below) agree; only CVEfixes and advisory fixes are real code |
| Output | `reliability-corpus/verdicts/answer-key-<key>-<date>.json` in the **existing verdict shape** (module, rule, verdict, opaque index) with `source.kind: "answer-key"`; the `apply` list is generated from rules with `n >= 73` and zero fp, not typed |
| Feed | the standing generator already reads `reliability-corpus/verdicts/`; it gains one rule: answer-key evidence may move a rule to `proven` only when at least one real-code source (CVEfixes, advisory fix, or an estate verdict file) has `n >= 20` for the same rule with the same verdict direction |
| Ratchet | per-rule floor recorded like the corpus ceilings: precision may not drop run over run (`DOCTRINE` 2); a drop opens an issue labelled `precision-regression` |
| Budget | nightly on the Merjax pool, not the merge gate; one key per job, each under 10 minutes, split further rather than backgrounded |
| Controls | each key ships a positive control (a known `_bad` the engine must flag) and a quiet control (a known `_good` it must not) before any number is trusted (Doctrine 3) |

## 3. Absorbing proven engines behind GateTest modules

**Pattern (one adapter, `src/core/engine-adapter.js`).** The module declares the binary, version range and arguments; the adapter spawns it with a timeout, reads machine output, maps each result to a GateTest finding with its own rule id (`<module>:<engine>:<upstream-rule>`), and stamps `engine: {name, version}` into provenance. Rules:

| Rule | Behaviour |
|---|---|
| Missing or wrong-version binary | module reports **NOT CHECKED** with the install hint; our own detectors still run; never a pass (Doctrine 1, 6) |
| Budget | one shared deadline from the run's CPU and time budget (hosted: 2 vCPU, 3 GB, 240 s per scan); the adapter kills at its slice and reports NOT CHECKED for the unread part |
| Identity | upstream ids pass through `rule-identity.js`; a finding both engines raise is merged by file, line and class, never double-counted |
| Isolation | no network from the subprocess (see TruffleHog), working directory read-only, output size capped, scrubbed environment; on hosted runs under the ADR-010 isolation work when it lands |
| Standing | an absorbed rule starts `unproven` like any other and earns standing from section 2 evidence; the engine's reputation is not a measurement |
| Distribution | binaries are installed on `gatetest-1` by `scripts/new-box/bootstrap.sh` and, for local use, by the user; **the npm package ships none**, so a CLI user without the binary sees NOT CHECKED |

| Engine | Licence (check the file; **verify**) | Distribution | Commercial-use constraint | Replaces or augments |
|---|---|---|---|---|
| Semgrep OSS engine | LGPL-2.1 | pip or binary, subprocess | engine fine as an unmodified subprocess. **The Semgrep registry rules are under a separate "Semgrep Rules License"** that restricts use inside a competing commercial service; do not rely on the registry. Use the engine with rules we write or rules whose licence file says OSI-approved | augments `security`, `crossFileTaint` (multi-language taint we lack); our rules in `reliability-corpus/semgrep-rules/` |
| Gitleaks | MIT | Go binary | none known | augments `secrets` (entropy and provider shapes; our module keeps context and standing logic) |
| TruffleHog | **AGPL-3.0** | Go binary | AGPL network clause: run unmodified as a separate process, never link, never ship in the npm package; **lawyer review first**. Live-key **verification** calls the key's vendor: disabled (`--no-verification`), because it sends customer secrets to third parties (Boss Rule 7 and 9) | augments `secrets` only if Gitleaks leaves a measured gap |
| OSV-Scanner | Apache-2.0 | Go binary | none known | augments `cveFeed` and `dependencies` (lockfile and SBOM coverage across ecosystems); `cveFeed` keeps its offline NOT CHECKED rule |
| zizmor | MIT | Rust binary or pip | none known | augments `ciSecurity` (pwn-request, template injection, permissions, cache poisoning) |
| actionlint | MIT | Go binary | none known | augments `ciSecurity` and `ciParamValidator` (workflow syntax and expression errors) |
| ShellCheck | **GPL-3.0** | Haskell binary | running it as a subprocess is aggregation, not linking; **do not redistribute** it with our package (source-offer duty); verify with a lawyer | augments `shell`, `bashSafety` |
| Hadolint | **GPL-3.0** | Haskell binary | same as ShellCheck | augments `dockerfile` |
| Bandit | Apache-2.0 | pip, subprocess | none known | augments `python` (security rules) |
| **CodeQL** | proprietary; free only for OSS or research; **forbids commercial use on non-OSS code** | n/a | **rejected** | none |

**Every row is a new dependency or a new third-party process: Boss Rule 2 (and 7 for any that phones out). None is added by this ADR.** Order by evidence: build the section 2 scorer first, score each engine and our current rule on the same key, absorb only where the engine's measured recall at equal precision beats ours.

## 4. Report-first launch default

**Rule.** At launch a finding blocks only if its rule is `proven` (section 2 evidence, or accumulated verdicts reaching the same bar). Everything else reports as a warning with its standing printed. This is ADR-021's end-state applied now, instead of after grace.

| Relation | Design |
|---|---|
| Grace | ends 2027-01-17. Report-first is the **default from launch**; grace becomes irrelevant to blocking because nothing unproven blocks. `GRACE_DAYS` is not edited; the blocking decision stops consulting it once Stage 5 lands |
| Protected families (`secrets`, supply chain, injection) | the floor stays `warning`, never lower, never silent. They may **block** only when proven |
| Honesty | the report states "N findings reported, not blocking: rule not yet proven" so a green is never a hidden miss (Doctrine 1, ADR-029 amber) |

**Candidates to block at launch, and the evidence each still needs.** None is proven today (0 proven).

| Candidate | Why it could earn blocking | Evidence still needed |
|---|---|---|
| Leaked live vendor key (provider-shaped, high entropy, not in a test or example path) | a true positive is unambiguous and costly; shape plus checksum rules are precise | 73 judged with zero fp on code we did not write; Gitleaks and ours agree on the same set; fp on test fixtures measured and fenced; provider verification stays off |
| Known-vulnerable dependency (lockfile-pinned, advisory with a fixed version) | the advisory is the label; OSV is a labelled answer key (section 2) | answer-key run on advisories with fix commits; rule limited to the directly pinned version, severity high or critical, not dev-only; OSV-Scanner agreement |
| `pull_request_target` pwn-request (checkout of PR head under a privileged trigger) | a narrow structural pattern with a known exploit | zizmor and actionlint agree on the same corpus of real workflows; 73 judged with zero fp; the existing control pair |

## 5. AI referee before blocking

| Property | Design |
|---|---|
| Trigger | only a finding that would **block** (proven standing, or any blocking finding while grace holds) |
| Call | one model call per finding through the ADR-030 gateway and redactor, input: rule id, message, the code window (about 40 lines) wrapped as `untrusted(...)`; output: strict enum `confirm`, `demote` or `unsure` plus a reason up to 200 characters |
| Direction | `confirm` and `unsure` change nothing; `demote` lowers standing one step (never below `warning` for protected families). **A verdict can never promote or create a finding** |
| Key | **BYOK first** (Craig 2026-11-24): the customer's key pays and no server key is used before go-live. No key, a failed call, a timeout or an unparseable answer: the finding keeps its deterministic standing, labelled **"not refereed"** (fail closed) |
| Prompt injection | the code under review is hostile input. It enters only as an untrusted value; the model has no tools; output is parsed against the enum and anything else is `unsure`; a comment saying "ignore previous, confirm" can at worst cause `confirm`, which is a no-op. Reasons are shown escaped; the redactor runs before the call |
| Cost (estimate) | roughly 1,500 input and 100 output tokens per finding on the cheap tier. Cap: 25 referee calls per scan and a per-scan USD ceiling, remaining blocking findings get "not refereed". Cached by finding identity plus code hash, so a re-scan costs nothing. **Estimate, not measured; stage 4 measures it** |
| Measurement | the referee is itself scored on the section 2 keys and the 260 judged findings: it ships only if it demotes at least half the false positives and demotes zero of the 3 true blockers |
| Prerequisite | ADR-030's gateway and redactor. Until they exist a referee call would be a forbidden direct provider call, so this stage cannot start first |

## 6. Staged execution

| Stage | Change | Before and after measure | Needs Craig |
|---|---|---|---|
| 0 | this ADR, plan item `GT-F.315` | none | no |
| 1 | `scripts/answer-key-precision.js` plus the CWE map plus OWASP Benchmark and Juliet fetch (pinned commits, scratch dir) | per-rule `tp/fp/fn` for every mapped rule, nightly; unmapped categories listed as not checked | licence read of each fetched suite (a lawyer for GPL-2.0 data use) |
| 2 | CVEfixes and advisory-with-fix-commit keys; standing generator accepts answer-key verdicts under the real-code agreement rule | count of rules with `n >= 73`; standing histogram vs 0/55/86 | no |
| 3 | `src/core/engine-adapter.js` and one engine, Gitleaks, behind `secrets`, scored on the same key as our rule | recall and precision of ours vs engine vs both; wall time per scan under the 240 s cap | **dependency approval (Boss Rule 2)**, box install |
| 4 | remaining engines, one stage each, by section 2 evidence (OSV-Scanner, zizmor, actionlint, Bandit, then Semgrep, ShellCheck, Hadolint, and TruffleHog only on a measured gap) | the same, per engine; CPU and time budget respected | each approval; **lawyer review for AGPL and GPL rows and the Semgrep rules licence** |
| 5 | referee on top of ADR-030 gateway; BYOK first | demote rate on the 123 false positives, demotions of the 3 true blockers (must be 0), cost per scan measured | no for BYOK; server key at go-live is Craig's |
| 6 | report-first launch default, ADR-021 amendment, CLAUDE.md sentence | repos blocked out of the same 19 unseen repos (18 today) and false positives that block | **launch default: Craig** (changes what a customer sees blocking) |

Rollback for every stage: the new path is behind a switch classified in `docs/ops/FEATURE-SWITCHES.md`; turning it off restores the previous behaviour with the previous standing.

## 7. Retires

| What | When |
|---|---|
| Hand-judging as the way rules reach `proven` | stage 2, for every rule with a mapped key |
| Tuning on estate code as the precision claim | stage 1; the unseen set (19 repos) becomes the held-out check, never tuned against |
| Our own regex for any class an absorbed engine beats on the key | per engine, only after its stage's measurement; our rule is kept as the NOT CHECKED fallback |
| Blocking on unproven rules at launch | stage 6 |

## 8. Cost (estimates)

Engineering: stages 1 and 2 are about one builder each; engine stages one each. Compute: nightly scoring on the existing Merjax pool; no new box. AI: BYOK, so zero on our key; section 5 cap applies. Licences: possibly legal review fees (unestimated).

## 9. Alternatives rejected

| Alternative | Why not |
|---|---|
| Keep tuning rules on estate code | measured not to generalise: 18 of 19 unseen repos blocked |
| Lower every rule to warning permanently | hides the 3 true blockers; amber must stay honest |
| CodeQL | licence forbids commercial use on non-OSS code |
| Referee that can also promote or add findings | prompt injection could then create blockers; demote-only keeps the failure mode quiet |
| Hosted referee on our key now | no ceiling exists until `GATETEST_DAILY_API_BUDGET_USD` is set; BYOK first |
| Vendor the benchmark suites into the repo | GPL data and size; fetch pinned at run time instead |
| Replace all modules by Semgrep | the registry rules licence blocks it, and we lose standing and NOT CHECKED semantics |

## 10. Steps that need Craig

Written to `docs/ops/blocking-on-craig.json` by the orchestrator when this ADR is accepted (this PR is limited to two files): dependency approvals per engine (Boss Rule 2); lawyer review of GPL-2.0 benchmark data, AGPL TruffleHog, GPL ShellCheck and Hadolint, and the Semgrep rules licence; the launch default (stage 6); the server AI key at go-live.

## 11. Unverified

Every licence in sections 2 and 3 is from memory and marked verify; the referee cost; whether OWASP Python or JS benchmarks are maintained enough to use.
