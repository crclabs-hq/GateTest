# Market pain points, selling points and honesty risks

> INTERNAL. A research record for Craig and for whoever writes copy. Nothing here is
> shipped copy: positioning, taglines and pricing stay Craig's (Boss Rules 3 and 8).
> Companion to `docs/marketing/CAPABILITY-REGISTER.md` (what we can sell, with proof).
> Craig 2026-10-31: "see this is what we should be keeping notes on these are great
> selling points." Every new research pass adds a dated section; old sections are
> never rewritten (they are dated evidence).

## 2026-10-31 — what people complain about in testing and security tools

Method: a web research pass on 2026-10-31 over vendor blogs, G2, community forums,
GitHub issues, press and papers, each pain point needing two dated sources; mapped
against GateTest's code. Weakness of the pass: few first-hand Reddit/HN threads
surfaced, so several complaints are reported second-hand through vendor posts.
"Compliance reporting" was dropped as a ranked pain: no sourced complaint was found.

### The top 15, ranked by frequency × severity

| # | Pain point | Sources (dated) | GateTest today |
|---|---|---|---|
| 1 | SAST false positives and alert fatigue | pixee.ai/blog/sast-false-positives-reduction (2025: 0.092% of findings critical after reachability); darkreading.com reachability-analysis-static-security-testing-overload (106M alerts cut 99.5%); g2.com/products/snyk/reviews (false-positive scores 6.4–6.7) | COVERED in mechanism: `.gatetestignore`, `gatetest --noise`, public `/noise`, control pairs, corpus ceilings in `reliability-corpus/real-world.json`. **But see "Our own weak spot" below.** |
| 2 | Dependency CVEs that are never reached | theregister.com 2026-02-24 (Dependabot a "noise machine"); endorlabs.com best-sast-tools (2026) | PARTIAL: `src/core/dependency-reachability.js` is npm-only, package-level |
| 3 | Per-seat / per-LOC pricing cliffs | community.sonarsource.com t/…/133071 (Jan 2025, 6× jump); aicodereview.cc is-snyk-worth-it (2026, Team plan capped at 10 devs); pricingsaas.com Semgrep 2025Q2 (per-contributor tiers) | COVERED: pay per scan; Continuous is org-flat |
| 4 | Tool and config sprawl | Cycode State of ASPM 2025 (88% plan to consolidate); Black Duck consolidation post (70% run >10 AST tools) | COVERED: one `.gatetest.json`, one gate |
| 5 | Supply-chain malware that is not a CVE (Shai-Hulud) | Elastic (Sep 2025); Sonar (Nov 2025); codecentric "why scanners fail" | GAP: being built 2026-10-31 (typosquats, OSV MAL-, install scripts) |
| 6 | Bot PR-comment spam | arxiv.org/abs/2604.03196 (Apr 2026: noisy bots raise PR abandonment); Sonar/Gitar 2026 | COVERED for public repos (`lib/public-pr-comment.js`: one sticky comment, new findings only, silent when clean); NOT CHECKED for private repos (`lib/pr-comment.js`) |
| 7 | AI-generated code shipping vulnerabilities | Veracode 2025-07-30 (45% of AI code flawed); Veracode 2026-07-28 (stalled) | COVERED: `aiHallucination`, `fakeFixDetector`, `aiReview` |
| 8 | Dependabot-style PR floods | gov.uk MoJ dependabot guidelines; google/gson discussion #2639 | COVERED: `dependencies` reports; it never opens a PR per package |
| 9 | Slow scans | github.com/github/codeql-action/issues/2761 (2025: 10 → 90 min); Tweag on CodeQL monorepo hours | COVERED: `src/core/cache.js`, `--diff`/`--since`, quick suite target under 15 s |
| 10 | Self-hosting pain | community.sonarsource.com t/…/152950 (Elasticsearch OOM, 2025.1.4); t/…/139069 (multi-hop upgrades) | COVERED: no daemon; README "Self-hosted and air-gapped" |
| 11 | Free tiers locked out of PRs | SonarQube Community has no PR decoration (community.sonarsource.com t/…/2696; aicodereview.cc 2026) | COVERED: public repos free on every PR (D-AL); local CLI and MCP free |
| 12 | Secrets-scanning noise and misses | GitHub docs (generic detector noisier); semgrep.dev 2025-11 prefixed-secrets post | PARTIAL: no live validity check, no history depth by default |
| 13 | CI action supply chain (unpinned tags) | theregister.com 2025-03-17 and infoq.com 2025-04 (tj-actions/changed-files) | COVERED: `ciSecurity` flags unpinned actions |
| 14 | Monorepo support | github.com/snyk/cli/pull/2341 (`--all-projects` fails silently); docs.snyk.io import failures | PARTIAL: `src/core/workspaces.js` (npm/pnpm/lerna); no per-package verdicts, no Nx/Turbo/Bazel/Gradle/Go workspaces |
| 15 | Flaky E2E tests | Gruber & Fraser, ICST 2022 (335 devs; older); currents.dev 2025 | PARTIAL: `flakyTests` is static; the flaky ledger quarantines, but no cross-run runtime detection |

Also sourced, outside the top 15:
- **Fix suggestions that break the build.** Snyk shipped "breakability" ratings on 2026-02-23 (updates.snyk.io), which is evidence of the pain. GateTest is PARTIAL here: the fix path re-scans and rolls back, but the hosted path cannot run the customer's tests.
- **Container image CVEs.** GAP: we lint the Dockerfile but do not scan the image's OS packages.

### Ten gaps, as build items (tier column is a suggestion; Craig decides)

| # | Build item | Where | Suggested placement | Size | Touches the tier plan? |
|---|---|---|---|---|---|
| 1 | Malicious-package and typosquat detection (OSV MAL-, edit distance, install-script and tarball-delta heuristics) | `dependencies` | quick suite, free (credibility) | M | no — **in build 2026-10-31** |
| 2 | Function-level reachability (call path to the vulnerable symbol) | `src/core/dependency-reachability.js` | Full and up | L | no (adds value) |
| 3 | Reachability for PyPI, Go, Maven | same + `cve-feed.js` | same tiers | M | no |
| 4 | Live secret verification (read-only provider ping: active/revoked) | `secrets` | paid | M | no; **outbound calls may be Boss Rule 7** |
| 5 | Container image scanning (OS-package SBOM + OSV) | new, Action path | paid / possible new line | L | **yes** |
| 6 | Per-package monorepo verdicts + CODEOWNERS routing; Nx, Turbo, Go workspaces | `src/core/workspaces.js`, reporters | free | M | no |
| 7 | Sticky, new-only, silent-when-clean comments on private PRs | `lib/pr-comment.js` | — | S | no |
| 8 | Runtime flaky-test detection across runs | `flakyTests` + Action | Continuous | M | **yes** |
| 9 | Server-side triage states (open / accepted risk / false positive) with audit trail and expiry | website + `.gatetestignore` sync | Continuous / Enterprise | M | **yes** |
| 10 | License policy engine across ecosystems, emitted into the CycloneDX SBOM | `sbom`, `security` | Full and up | S | no |

### Honesty risks found in our own copy (2026-10-31)

| Where | Claim | Truth today | Action |
|---|---|---|---|
| `website/app/components/HomeKills.tsx:60` (Dependabot tile) | "plus typosquats, license risks, lockfile drift" | no typosquat detection; `dependencies` only checks a *missing* lockfile | **Making it true in code** (gap 1 + lockfile drift), PR in build 2026-10-31; if it does not land, the copy must change (Craig) |
| `HomeKills.tsx:52` (Snyk tile) | "OWASP + supply chain + CVE database" | after Shai-Hulud, "supply chain" reads as malware detection | true once gap 1 lands |
| `HomeKills.tsx:53` (SonarQube tile) | "Same rules" | not literally true; unprovable | **Craig: copy decision** |
| `HomeKills.tsx:36–38` (comparison rows) | Snyk "partial" at fix PRs, "no" at proving the fix | Snyk opens fix PRs and rates breakability (2026-02-23) | **Craig: re-check before a competitor disputes it** |
| Reachability wording, wherever used | "reachability" | npm, package-level only | say "npm, package-level" until gaps 2–3 land |
| Fix-PR wording | "verified" | hosted path re-scans, does not run the customer's tests | keep "re-scanned", never "tested" |
| SOC 2 mapping | `src/core/compliance-mappings.js` carries SOC 2 TSC codes | checked 2026-10-31: the CISO report and the compliance pack skip SOC 2 on purpose (`website/app/lib/ciso-report-generator.js:22`, `src/core/compliance-evidence.js:31`); the SARIF reporter imports the mappings but was not seen to emit SOC 2 tags | no action; re-check when ADR-006 is decided |

### Our own weak spot, measured the same day

GateTest's full suite was run read-only against the owner's two sibling platforms on
2026-10-31 (the mutual-scanning directive, `docs/plans/ADR-004-estate-mutual-scanning.md`):

- Gluecron.com at 7c4a37d8: 132 blocking findings, about 95% GateTest false positives; 0 security defects.
- Tallrig at 15e8533c: 581 blocking findings (181 from Tallrig's own severity escalation), about 465 GateTest false positives, about 105 real (79 accessibility labels).

That is pain point #1 above, in our own product, on large TypeScript codebases that the
twenty-repo corpus does not represent. Rule fixes with control pairs and corpus runs were
started the same day. Until the false-positive rate on these codebases is measured low,
no copy should claim GateTest is quieter than the tools in row 1.

### Selling points the research supports (proof in the capability register)

- Pay per scan, org-flat subscription: answers row 3 directly.
- One config, one gate: row 4.
- Public repos free on every PR, one sticky comment, silent when clean: rows 6 and 11.
- No daemon, runs anywhere the CLI runs: row 10.
- AI-code checks (fake-fix detector, hallucinated imports): row 7.
- Unpinned-action detection: row 13.
- Precision measured on twenty third-party repos, published: row 1 — **only with the caveat above.**
- Pen-test edition "better than a human pen test" (Craig 2026-10-31): a design target in ADR-005, to be claimed per category only where the benchmark harness proves it.
