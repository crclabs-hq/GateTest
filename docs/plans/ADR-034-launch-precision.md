# ADR-034: Launch precision: a benchmark programme, labelled answer keys, engines as lab yardsticks only, AI referee, report-first default

**Status:** PROPOSED, 2026-11-25; revised the same day after Craig's direction on the benchmark programme and on third-party engines. Design only; nothing in this PR changes code. Stages 0 to 7 below are routine work inside the approved architecture; the stages that change what blocks at launch, buy data or choose a packaging tool wait for Craig (section 10 and 14).
**Stage 7 launch default decided 2026-11-29 (Craig, owner), ADR-034 section 10:** "End grace now (Recommended)". The grace in `rule-standing.js` was removed rather than waited out (constants and helpers deleted); only a proven rule blocks, on hosted scans, the App and the CLI alike. The grace rows below (the 2027-01-17 end date, `GRACE_DAYS`) are history. Measured then: answer keys 98/171 = 0.573, unseen holdouts 81/163 = 0.497.

**Plan items:** `GT-F.315` (umbrella) and `GT-F.316` to `GT-F.329` in `docs/plans/build-plan.json`, decisions `D-BM1` to `D-BM3` (the plan has no "proposed" status; items are `open`).
**Number:** 034. Highest file on `merjax/main` was 032 when this was written; 033 is taken by the flywheel recipe-lookup ADR of PR 10095.
**Builds on:** ADR-021 (rule standing gates blocking), ADR-030 (model gateway and redactor; PROPOSED, not built), ADR-029 (amber state), DOCTRINE 2, 3, 16.
**Rewrites:** none now. Stage 7 changes the launch blocking default, which ADR-021 section 4 sets as "blocks by standing, grace until 2027-01-17"; the amendment lands with that stage, not here.
**Direction on record (Craig, 2026-11-25):** "how we establish a very high bench mark ... we cannot put people at risk with an unreliable product pumping out false results ... we need more repos to test up against, tools anything we can find to help us engineer a dominating tool"; on open-source scanners, "we were testing against them that's all ... why are we installing scanners everybody would know"; "none of our products are open source."

## Decision

1. Precision is **measured against labelled answer keys and unseen repositories we did not write**, per rule, on a schedule. Hand-judging with two independent judges is the fallback and the check on the keys, not the source of every number.
2. **Third-party scanners and rule sets are lab yardsticks only.** They are run in a lab, on pinned corpora, to measure us. They are never bundled, never installed on the production box, never run inside a customer scan and never shipped in the npm package. Every miss or false positive a yardstick reveals becomes **our own rule with a control pair** (Doctrine 3), judged against the same keys. This replaces the earlier "absorb engines behind our modules" stage, which is withdrawn.
3. A rule **blocks** only when its judged lower bound on unseen data is at least 0.95 (Doctrine 16). The launch targets are blocking precision at least 0.99 and judged false positives on blocking findings at most 1%. Recall targets are staged from the honest numbers in section 1.
4. A **blocking** finding gets one AI referee call that can only **demote or confirm**, never promote. No key, no call: the finding keeps its deterministic standing, labelled "not refereed".
5. At launch **only proven rules block**; everything else reports.
6. **The website publishes only numbers this programme generates, bad ones included.** Nothing copyleft or source-available enters the repository or the package.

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
| OWASP Benchmark Java, our recall | 0 of 1415 real vulnerabilities | lead measurement, 2026-11-25 |
| Python recall (labelled key) | 38 true positives, 45 false positives, recall 10.7% | same |
| OWASP Juice Shop recall | 11 of 30 (SQL injection 11 of 13, XSS 0 of 9, open redirect 0 of 6) | same |
| Third-party engines on holdout3 (lab measurement) | per-engine counts in PR #10468 (parked); read as evidence of our recall gaps, for example Python `requirements.txt` CVEs that `cveFeed` does not read | same |
| Engines already in `src/` | none run as a subprocess; the names `gitleaks` and `nosemgrep` appear only as ignore markers (`src/core/foreign-markers.js`) | `git grep`, this session |

**Arithmetic that shapes everything below.** A rule with zero false positives needs `n / (n + 3.84)` at least 0.95, so **73 judged true positives** to reach `proven`; 20 judged gets only 0.84, which is `warning`. At our hand-judging rate (one repo gives 404 judgements and four proven-eligible rules) reaching `apply` by reading findings does not scale to 141 rules. A labelled key gives hundreds of judged cases per rule per night.

## 2. Ground-truth sources, by tier

Source research: the session scratchpad file `benchmark-research.md` (2026-11-25, licences read from each project's licence file or the host's licence field; "not found" means not found). This is not legal advice. Two questions per source: may we run our scanner over it in our own lab, and may its data or fixtures live in this repository. **"Lab cache" means a directory outside the repository, outside the npm package and off `gatetest-1`, filled by a script that fetches a pinned commit.** Only permissive data (MIT, Apache-2.0, BSD, public domain, CC BY with attribution) may be committed, and then only as identifiers, commit SHAs, our mapping and small attributed excerpts, never a bulk copy of someone else's code.

| Tier | Source | Licence | Lives in | Measures | Plugs in |
|---|---|---|---|---|---|
| 1 real code | GitHub Advisory Database and OSV fix-commit pairs (npm, PyPI, Go, Composer, Maven, Actions) | CC BY 4.0 for GHSA and PyPA; OSV per source; mined code keeps each repo's licence | Repo: ids and SHAs only. Code: lab cache | Recall per CWE on real fixes (pre-fix commit must fire in the changed lines, fix commit must stay quiet); `cveFeed` positive and quiet controls from advisory ranges | Answer-key harness, new pair loader; CleanVul-style label filters (single file or few hunks, no version-bump-only, no large refactor) applied to our own pair selection, the dataset itself not used |
| 1 | RealVuln v3.1.1 (208 repos, 9,059 labelled vulnerabilities, 283 false-positive traps, Python, TS/JS, Java) | Apache-2.0 framework and labels; target apps keep their own licences | Labels: repo, with notice. Target apps: lab cache | Recall and precision per CWE with a published scoring method (path, CWE, plus or minus 10 lines) | Harness stage 2 loader and scorer. **Built 2026-11-29:** `realvuln-v3` in `reliability-corpus/answer-keys/datasets.json` (opt-in: `node scripts/answer-key-precision.js --dataset realvuln-v3 [--repos N] [--resume]`), loader `scripts/lib/realvuln-load.js`, scorer `scripts/lib/realvuln-scoring.js` (file + CWE + 10 lines, upstream `greedy-v1`); first 40-repo deterministic subset in `results-2026-11-29.json` |
| 1 | CodeQL query tests (`$ Alert`, `BAD`, `GOOD` annotations across JS/TS, Python, Go, Java, Ruby, Actions) | MIT (queries, libraries, tests). The CodeQL CLI is not MIT and is not used here | Lab cache; extracted controls committed with notice only when small | The best permissive GOOD/BAD source: quiet controls and positive controls per rule | Harness stage 2 loader, mapped by CWE |
| 1 | OpenSSF CVE Benchmark (about 200 JS/TS CVEs, vulnerable commit and fix) | MIT; stale since 2024-03 | Metadata: repo. Code: lab cache | Fires before the fix, quiet after (our exact method) | Harness stage 2 |
| 2 secrets | Gitleaks rule fixtures (`tps` and `fps` strings per rule) | MIT | Lab cache; excerpts with notice | Per-shape positive and elided-docs negative | Secrets benchmark |
| 2 | FPSecretBench; SecretBench (97k candidates, 15k true) | MIT repo; SecretBench data by e-mail request and contains real secrets | Lab cache only; **secret values never stored or copied** | Real-world false positives and recall of provider shapes | Secrets benchmark |
| 3 CI and IaC | KICS positive and negative fixtures | Apache-2.0 | Lab cache; mapping in repo | Terraform, Kubernetes, Dockerfile, CloudFormation, Ansible | IaC and CI benchmark |
| 3 | actionlint `ok` and `err` workflows; zizmor test data; poutine fixtures; ActionsBench (CC BY 4.0, 44 cases, labels not yet human-reviewed); GitHub Actions Goat | MIT; MIT; Apache-2.0; code MIT and corpus CC BY 4.0; Apache-2.0 | Lab cache; attribution kept | GitHub Actions recall, per-class scoring where "not run" is not clean | IaC and CI benchmark |
| 4 apps | go-test-bench (unsafe and safe routes), gosec testutils; vulpy (bad and good twins), vulnpy, DSVW, PyGoat | MIT, Apache-2.0; MIT; Unlicense | Lab cache | Go and Python keys, which today have none | Go and Python keys |
| 5 synthetic | OWASP Benchmark Java (2,740 cases, 11 CWEs, about half deliberate traps), BenchmarkPython | **GPL-2.0, GPL-3.0** | **Lab cache only, never committed** | Youden score per CWE; the 0 of 1415 number | Harness stage 1 |
| 5 | NIST SARD and Juliet; Juice Shop (MIT); NodeGoat (Apache-2.0) | Public domain for NIST (verify per suite); MIT; Apache-2.0 | Lab cache; Juice Shop and NodeGoat per their notices | Juliet `bad` and `good` functions; Juice Shop challenge lines | Harness stage 1 and the existing corpus |
| 6 exploit-validated JS | SecBench.js (600 vulnerabilities with sink locations), X.js | **No licence file**; X.js licence not found | **Lab cache, internal measurement only, never committed**; ask the authors before any commercial use | The strongest JS recall ground truth (sink file, line, column) | Recall gap work; not a published number until licensed |
| 7 clean code | Weekly unseen holdout: top npm, PyPI and Go modules, OpenSSF Scorecard high-score repos | Each repo's own licence | Lab cache; repo list with pinned SHAs in the repo | Precision: every blocking finding on mature code is a probable false positive to judge | Weekly holdout job. **Built 2026-11-29:** `reliability-corpus/holdout/list.json` (30 pinned repositories), `scripts/holdout-scan.js`, `holdout-weekly.yml` in the workflow directory (Sunday 02:00 UTC, non-blocking); judging is the parallel harness |

**Never used:** Semgrep registry rules (Semgrep Rules License v1.0: internal business use only, no service use; counsel first, section 14), Sonar analyzers and rules (their licence bars competing use), the Snyk vulnerability database and CLI (competitors barred), WPScan data (paid licence for commercial use, no storing), Patchstack (terms by application), Wordfence Intelligence (terms not read), CleanVul and DiverseVul datasets (no licence file), and anything copyleft in the repository. TruffleHog and WrongSecrets are AGPL-3.0: read in the lab at most, never vendored. WordPress plugin source is GPL-2.0-or-later and is referenced by SVN tag, never copied.

## 3. Scoring

**Per rule, on answer keys.** For each rule id (`src/core/rule-identity.js`) the harness reports `tp`, `fp`, `fn` and `tn`, precision and recall. A key says what is vulnerable, not what we should call it, so a finding of another rule on a labelled file is counted as unlabelled, never as this rule's tp or fp. A category with no mapped rule is a recall miss reported as NOT CHECKED, never silent.

**Interval, not point estimate.** The gate number is the **one-sided 95% Clopper-Pearson lower bound** on precision; the dashboard may also show the Wilson bound. Minimum judged findings (research section 8): **59 clean for a bound of at least 0.95, 93 with one false positive; 299 clean for at least 0.99, 473 with one.** `src/core/rule-standing.js` today uses a Wilson bound at z 1.96 with `MIN_JUDGED` 20, which needs 73 clean for 0.95; that is stricter than the one-sided figure and stays until the programme's data say otherwise. Changing the function and Doctrine 16's wording is a stage 6 step made in the same PR, with the measurement.

**Sampling.** Judged findings for a rule come from at least `max(12, ceil(n / 5))` distinct repositories, with a cap of 5 per repository per rule, because findings in one repository share an idiom. A rule whose sample is smaller stays `warning` or NOT CHECKED however clean it looks.

**Per suite.** For OWASP-style keys the score is Youden's J (true positive rate minus false positive rate) per CWE and overall; a guesser scores 0.

**Recall per CWE class.** Pairs fired over pairs judged, with the same interval. A pair the rule does not claim to see is listed as NOT CHECKED, not as a miss of that rule.

**Judges.** Two independent judges per sampled finding; disagreement goes to a third (adjudication rule in the judging workflow item). `unsure` counts against the rule when computing the bound. Agreement is reported as Cohen's kappa on the overlap.

## 4. The bar to block, and the report-first default

**Decision 2026-11-30 (Craig, "keep the live key exception", PR 10843): a provider-shaped LIVE credential always blocks, whatever its rule's standing.** The value must be in the provider's live format, with its checksum where the provider publishes one (GitHub's classic token CRC32; an AWS key id only with its 40-character secret beside it), must not be a published example or a visibly synthetic value, and must not sit in a test, fixture or example path (the one `isTestPath`). `sk_test_`, placeholders, a random 40-character hex string and a GitHub token with a bad checksum do not count. The decision lives in `standingDecision` (`opts.liveCredential`), the format in `src/core/live-credential-format.js`, and the label printed is "live credential — always blocks". `PROVEN_BOUND` and `MIN_JUDGED` are unchanged.

**What report-first changes for credentials (lead decision 2026-11-30, PR 10884).** A finding that blocked before keeps blocking when a value in a provider or token FORMAT is written on its logical line (the whole instruction, node, block scalar or here-document): private key with material, GitHub, GitLab, Stripe live, Slack token and webhook URL, AWS access key id, Google API key, npm, PyPI, SendGrid, Hugging Face and the model-provider keys, JWT, and a database URL with a real password on a host that is not this machine, whichever host of a list it is, `host.docker.internal` included (`user == password` on a single-label host stays quiet, on a FQDN it blocks). A file that cannot be read keeps blocking. These have no format and become warnings, a stated change: a 32-character hex value (Twilio and the like), an AWS secret key with no access key id on its logical line, a random value in a credential-named slot (`password`, `secret`, `token`, `api_key`), the Dockerfile and shell `generic-token` rules, a shell `Bearer` value with no format, a Terraform password literal, a Stripe test key, and a real password in a URL on localhost. The checksum and pairing tests above are not applied yet: until they are, a value in the format blocks.

**Bar (Doctrine 16).** A rule blocks only while its judged lower bound on **unseen** data is at least 0.95; below 0.80 it reports NOT CHECKED. Telemetry can demote, never promote, and never below `warning` for `secrets`, supply chain and injection.

**Launch targets.** Blocking precision at least 0.99, and judged false positives on blocking findings at most 1% on a fresh holdout. Today: 1.2% of judged blocking findings deserved to block and 47% were false positives, so the gap is the whole programme.

**Recall, staged and honest.** These are proposals for Craig to set, and none is a public claim until measured.

| Class | Today (2026-11-25) | Milestone 1 | Milestone 2 | Milestone 3 |
|---|---|---|---|---|
| Java taint classes on OWASP Benchmark | 0 of 1415 | every class with a mapped rule and a non-zero tp | Youden J above 0 on every class | Youden J at or above 0.5 overall |
| Python (labelled key) | 10.7% (38 tp, 45 fp) | fp below tp | recall at least 30% at a passing lower bound | at least 50% |
| Juice Shop | 11 of 30 (XSS 0 of 9, redirect 0 of 6) | XSS and redirect each above 0 | at least 20 of 30 | at least 25 of 30 |
| Dependency advisories (`cveFeed`) | Python `requirements.txt` not read | every ecosystem with a lockfile or manifest we claim is read | the vulnerable version fires and the fixed version stays quiet on the advisory pairs | agreement with the advisory database on a weekly sample |

### Report-first launch default

**Rule.** At launch a finding blocks only if its rule is `proven` (sections 3 and 7 evidence, or accumulated verdicts reaching the same bar). Everything else reports as a warning with its standing printed. This is ADR-021's end-state applied now, instead of after grace.

| Relation | Design |
|---|---|
| Grace | ends 2027-01-17. Report-first is the **default from launch**; grace becomes irrelevant to blocking because nothing unproven blocks. `GRACE_DAYS` is not edited; the blocking decision stops consulting it once stage 7 lands |
| Protected families (`secrets`, supply chain, injection) | the floor stays `warning`, never lower, never silent. They may **block** only when proven |
| Honesty | the report states "N findings reported, not blocking: rule not yet proven" so a green is never a hidden miss (Doctrine 1, ADR-029 amber) |

**Candidates to block at launch, and the evidence each still needs.** None is proven today (0 proven).

| Candidate | Why it could earn blocking | Evidence still needed |
|---|---|---|
| Leaked live vendor key (provider-shaped, high entropy, not in a test or example path) | a true positive is unambiguous and costly; shape plus checksum rules are precise | 73 judged with zero fp on code we did not write; the lab yardstick's gap report (Gitleaks, section 5) shows no miss of ours on the same set, and the rule is ours; fp on test fixtures measured and fenced; provider verification stays off |
| Known-vulnerable dependency (lockfile-pinned, advisory with a fixed version) | the advisory is the label; advisory fix pairs are a labelled answer key (section 2) | answer-key run on advisories with fix commits; rule limited to the directly pinned version, severity high or critical, not dev-only; the OSV-Scanner lab gap report is empty on the sample |
| `pull_request_target` pwn-request (checkout of PR head under a privileged trigger) | a narrow structural pattern with a known exploit | the zizmor and actionlint lab gap reports show no miss of ours on a corpus of real workflows; 73 judged with zero fp; the existing control pair |


## 5. Engines are lab yardsticks only

**Rule.** A third-party engine may be run, in the lab, over a pinned corpus, to produce a list of findings to compare with ours. It is never a dependency of the product: not imported, not spawned by a module, not installed by `scripts/new-box/bootstrap.sh`, not in `package.json`, not in the npm package. A CLI user and a hosted scan run only our code. (Craig 2026-11-25: "none of our products are open source"; "we were testing against them that's all".)

**Lab protocol.**

| Step | Rule |
|---|---|
| Where | a lab host or CI scratch directory that is not `gatetest-1`; tools fetched at run time by pinned version; nothing installed into the repository |
| What | the same pinned corpora and answer keys as section 2; each tool's output is stored in the lab cache with the tool, version and rule-set commit |
| Output | a **gap report** per tool: findings we did not raise (recall gaps) and findings they raised that the key calls clean (their false positives, a check on the key). Each recall gap becomes a plan item and, when built, our own rule with a firing line and a quiet neighbour and the corpus run |
| Licence | the lab licence column below is the whole permission; anything marked counsel waits for D-BM1 |
| Publication | no side-by-side competitor numbers on a public page until counsel has read the tool's terms |

| Lab tool | Licence | Lab use |
|---|---|---|
| Opengrep, Semgrep CE engine | LGPL-2.1 | yes, with our own or MIT rules; the Semgrep registry rules are not used until counsel clears the Semgrep Rules License |
| Bandit, gosec, ESLint plus eslint-plugin-security, njsscan (LGPL-3.0), detect-secrets | Apache-2.0, MIT or LGPL | yes |
| Gitleaks, zizmor, actionlint, poutine, Raven, OSV-Scanner, KICS, Checkov, Trivy | MIT or Apache-2.0 | yes |
| ShellCheck, Hadolint | GPL-3.0 | internal lab use only; never redistributed |
| TruffleHog | AGPL-3.0 | internal lab use only, no network service, verification calls off (they would send keys to vendors); never linked or shipped |
| CodeQL CLI | proprietary: open-source codebases and academic research only | **only over the public open-source corpus**, never over private estate repositories; counsel first (D-BM1) |
| SonarQube analyzers, Snyk CLI and Code | source-available or proprietary, competitors barred | **not used** |

**Consequence for the product.** Where a yardstick beats our rule, we write a better rule of our own. We keep the rule's NOT CHECKED semantics and standing; no engine's reputation is a measurement.

## 6. The flywheel

| Loop | Cadence | Rule |
|---|---|---|
| Unseen holdout | weekly | a fresh set of repositories (new each week, pinned SHAs, never used for tuning) is scanned; blocking findings are sampled with the per-repo cap and judged by two judges; the set joins the retired pool afterwards and is never tuned on |
| Advisory pairs | nightly | GHSA and OSV records refreshed; new pairs pass the label filters in section 2; the pre-fix commit must fire inside the changed lines and the fix must stay quiet |
| Customer false positives | every report | each becomes a quiet control under the control-pair rule, with the rule's corpus run |
| Yardstick gap reports | per lab run | section 5 gap reports feed plan items |
| Ratchet | every run | corpus ceilings and per-rule precision floors only move down (precision up); a drop opens an issue labelled `precision-regression` |
| Standing | every run | a rule's standing is regenerated from verdicts (answer-key evidence may promote only when real-code evidence agrees, as in section 7) |

## 7. Honesty, and how answer keys reach standing

The public precision page and every precision or recall claim on the website, listing or README are **generated** from this programme's output files and import-checked by a test; a hand-typed number fails it (Doctrine 7, no-mock-data rule). The page shows each rule's judged n, false positives, lower bound with the method named, and the weak numbers (0 of 1415 today) with their date. NOT CHECKED is a printed state.

Answer-key evidence is written in the existing verdict shape under `reliability-corpus/verdicts/` with `source.kind: "answer-key"`. The standing generator may move a rule to `proven` from key evidence only when at least one real-code source (advisory fix pairs, RealVuln, or the weekly holdout) has `n >= 20` for the same rule with the same verdict direction, because synthetic suites over-represent clean patterns.

## 8. Licence discipline

1. Nothing GPL, AGPL, LGPL, CC BY-SA, source-available, no-licence or restricted is committed to the repository or shipped in the npm package. The repository carries only our own code, permissive-licensed data with notices, and identifiers.
2. The lab cache is outside the repository and is never uploaded to a customer-visible surface. Data marked "internal only" is never redistributed.
3. Real secrets inside a dataset are never stored; only identifiers and the verdict.
4. A test (stage 1) fails if a path under the lab cache or a file with a copyleft header enters the tree.
5. The compiled-engine packaging in section 10 removes the second route by which source could leak: our own product is not open source.

## 9. AI referee before blocking

| Property | Design |
|---|---|
| Trigger | only a finding that would **block** (proven standing, or any blocking finding while grace holds) |
| Call | one model call per finding through the ADR-030 gateway and redactor, input: rule id, message, the code window (about 40 lines) wrapped as `untrusted(...)`; output: strict enum `confirm`, `demote` or `unsure` plus a reason up to 200 characters |
| Direction | `confirm` and `unsure` change nothing; `demote` lowers standing one step (never below `warning` for protected families). **A verdict can never promote or create a finding** |
| Key | **BYOK first** (Craig 2026-11-24): the customer's key pays and no server key is used before go-live. No key, a failed call, a timeout or an unparseable answer: the finding keeps its deterministic standing, labelled **"not refereed"** (fail closed) |
| Prompt injection | the code under review is hostile input. It enters only as an untrusted value; the model has no tools; output is parsed against the enum and anything else is `unsure`; a comment saying "ignore previous, confirm" can at worst cause `confirm`, which is a no-op. Reasons are shown escaped; the redactor runs before the call |
| Cost (estimate) | roughly 1,500 input and 100 output tokens per finding on the cheap tier. Cap: 25 referee calls per scan and a per-scan USD ceiling, remaining blocking findings get "not refereed". Cached by finding identity plus code hash, so a re-scan costs nothing. **Estimate, not measured; stage 7 measures it** |
| Measurement | the referee is itself scored on the section 2 keys and the 260 judged findings: it ships only if it demotes at least half the false positives and demotes zero of the 3 true blockers |
| Prerequisite | ADR-030's gateway and redactor. Until they exist a referee call would be a forbidden direct provider call, so the referee cannot start first |


## 10. Staged execution

| Stage | Change | Exit criteria | Cost (estimate) | Needs Craig |
|---|---|---|---|---|
| 0 | this ADR, plan items `GT-F.315` to `GT-F.329` | plan test green | none | no |
| 1 | harness stage 1: scorer, CWE map, OWASP Benchmark, Juliet, Juice Shop from the lab cache; positive and quiet controls per key | per-rule `tp/fp/fn` for every mapped rule; unmapped categories listed NOT CHECKED; the 0 of 1415 number reproduced | one builder, compute on the CI pool | licence read of each fetched suite (counsel for GPL-2.0 data) |
| 2 | `GT-F.316`: CodeQL tests, OpenSSF, RealVuln, advisory fix pairs with label filters | at least 200 pairs scored; rules with `n >= 59` counted | one builder, nightly compute | no |
| 3 | `GT-F.317` secrets and `GT-F.318` IaC and CI keys | one key per class, controls first | one builder each | SecretBench data request is an e-mail; no spend |
| 4 | `GT-F.319` Go and Python keys | Python fp below tp; Go has a key at all | one builder | no |
| 5 | `GT-F.320` weekly holdout and `GT-F.321` judging workflow | one full weekly run judged by two judges, kappa reported | judging labour, **not measured**: 59 clean judgements per rule across 141 rules is about 8,300 if every rule were judged, so rules are sampled by volume first | no |
| 6 | `GT-F.322` standing from verdicts; `GT-F.324` to `GT-F.326` recall gaps | rules with `n >= 73` and no fp counted; each recall milestone in section 4 measured | one builder per gap | no |
| 7 | `GT-F.323` public precision page; `GT-F.329` referee (after ADR-030); launch default | repos blocked of the same 19 unseen repos (18 today) with the 3 true blockers still blocking; blocking fp at most 1% on a fresh holdout | one builder each | **launch default: Craig**; server AI key at go-live: Craig |
| 8 | `GT-F.327` compiled, proprietary packaging; `GT-F.328` WordPress thin connector | the npm package contains no readable engine source; the connector contains no engine and calls the API | one builder each | **bundler choice (D-BM3): Craig** |

Rollback for every stage: the new path is behind a switch classified in `docs/ops/FEATURE-SWITCHES.md`; turning it off restores the previous behaviour with the previous standing.

## 11. Retires

| What | When |
|---|---|
| The "absorb engines into the product" stage of the first draft of this ADR | now; replaced by section 5 |
| Hand-judging as the only way a rule reaches `proven` | stage 6, for every rule with a mapped key |
| Tuning on estate code as the precision claim | stage 1; the weekly holdout is never tuned against |
| Blocking on unproven rules at launch | stage 7 |

## 12. Cost (estimates)

Engineering: about one builder per stage item. Compute: nightly and weekly runs on the existing Merjax pool, split so each job stays under ten minutes; no new box. AI: BYOK, zero on our key; judges may be agents or people and the labour is unmeasured. Licences: possible legal review fees and any paid data licence, both unestimated and both Craig's.

## 13. Alternatives rejected

| Alternative | Why not |
|---|---|
| Absorb third-party engines behind our modules (the first draft) | Craig 2026-11-25: engines are for testing against only; shipping or installing them makes us a wrapper and brings copyleft and licence exposure |
| Keep tuning rules on estate code | measured not to generalise: 18 of 19 unseen repos blocked |
| Lower every rule to warning permanently | hides the 3 true blockers; amber must stay honest |
| CodeQL in the product | licence forbids commercial use on non-open-source code |
| Referee that can also promote or add findings | prompt injection could then create blockers; demote-only keeps the failure mode quiet |
| Hosted referee on our key now | no ceiling exists until `GATETEST_DAILY_API_BUDGET_USD` is set; BYOK first |
| Vendor the benchmark suites into the repository | GPL data, no-licence data and size; fetch pinned at run time into the lab cache |
| Publish point precision only | competitors do; a lower bound with n is the differentiator, and the honest one |

## 14. Steps that need Craig

Recorded in `docs/plans/build-plan.json` as decisions and copied to `docs/ops/blocking-on-craig.json` by the orchestrator when this ADR is accepted (this PR touches the ADR, the plan and the plan reasons only):

- **D-BM1** counsel review of: the Semgrep Rules License v1.0, the CodeQL CLI terms (open-source codebases only), the WPScan terms, the Patchstack terms, the Wordfence Intelligence terms (not yet read), GPL-2.0 benchmark data used in the lab, and AGPL and GPL lab tools.
- **D-BM2** any paid data licence (WPScan, Patchstack, a SecBench.js or X.js commercial grant).
- **D-BM3** the bundler choice for compiled, proprietary packaging (section 10 stage 8).
- The launch blocking default (stage 7) and the server AI key at go-live.

## 15. Unverified

Every licence in section 2 is from the research file, read from each project's licence field on 2026-11-25; rows marked "not found" are not found, not "none". The referee cost; the judging labour; the Semgrep, CodeQL, WPScan, Patchstack and Wordfence terms as applied to a competitor's lab; whether the OWASP Python benchmark is maintained enough to use; the staged recall milestones, which are proposals.
