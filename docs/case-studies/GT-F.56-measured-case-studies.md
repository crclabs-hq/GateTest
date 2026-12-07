# GT-F.56 — Three Engineering Case Studies With Measured Numbers

**Snapshot date:** `2026-12-07` | **Status:** Draft for Owner review (`D-O`)
**Scope:** Public, vendor-neutral dated measurement snapshot for `GT-F.56`. Every numeric claim below is extracted programmatically from committed JSON artifacts: a `2026-12-07` snapshot of `website/app/data/rule-standing.json` and immutable pinned `docs/proofs/*.json` bundles. Zero figures are estimated or extrapolated.

## Measurement Contract (`website/app/data/rule-standing.json` Snapshot, `2026-12-07`)

- **Engine version:** `1.62.0`
- **Rule inventory (2026-12-07 snapshot):** `239` total rules — `102` `proven` (blocking-eligible), `43` `warning` (report-only), `94` `unproven` (report-only). Live standing advances monotonically across subsequent waves.
- **Standing threshold:** `min(wilson-95,clopper-pearson-95-one-sided)` lower bound `>= 0.95` across `>= 20` judged third-party findings (`warningBound = 0.80`).
- **Three-state honesty & Anti-Deaf-Scanner disclosure:** Any file that fails to parse or lacks a parser records `NOT CHECKED` and never emits `PASSED`. Non-proven rules (`137` of `239` in this snapshot) never emit `BLOCKED`. Every zero-false-block / zero-false-positive claim below is paired with its judged true-positive / blocking counts and explicitly discloses `unparsedFiles: not recorded in these proof bundles` (the 2026-11-30–2026-12-05 proof JSON schemas do not record an `unparsedFiles` field).

---

## Case Study 1: Infrastructure-as-Code & Container Orchestration Precision

**Families:** `terraform`, `k8s`, `dockerfile`, `systemd`
**Standing rollup (`website/app/data/rule-standing.json`, 2026-12-07 snapshot):** `45` total rules (`38` proven, `7` warning, `0` unproven). Proven cohort totals `n = 4244`, `tp = 4236`, `fp = 8` (lower bounds `0.9500`–`0.9859`).

**Pinned third-party proof bundles:**
- `docs/proofs/p2-1d-real-world-oss-2026-12-05.json`: `155` distinct repositories, `635` judged findings, `5` promoted cloud IaC rules, `1` honestly held (`dockerfile:apt-no-cleanup`, later refined and promoted in Wave 30 (P2.1ad) `docs/proofs/p2-1ad-real-world-oss-2026-12-05.json`).
- `docs/proofs/p2-1ap-real-world-oss-2026-12-05.json`: `127` distinct repositories, `5` promoted rules (`k8s` and `systemd`), `2` rules honestly held (`k8s:inline-secret`, `systemd:unsafe-exec-start-command`), negative controls: `10` clean repos (`5` k8s, `5` systemd), `0` false blocks (`unparsedFiles: not recorded in these proof bundles`).
- `docs/proofs/p2-1b-real-world-oss-2026-12-04.json`: `310` distinct repositories, `417` judged findings, `4` promoted rules (`terraform`, `dockerfile`, `ci-security`), `5` honestly held.

| Rule ID | Standing | Judged (`n`) | True Positives (`tp`) | False Positives (`fp`) | 95% Lower Bound |
|---|---|---:|---:|---:|---:|
| `terraform:azure-storage-public-network` | `proven` | 177 | 177 | 0 | 0.9788 |
| `terraform:public-bucket` | `proven` | 105 | 105 | 0 | 0.9647 |
| `terraform:open-port:ssh` | `proven` | 81 | 81 | 0 | 0.9547 |
| `k8s:no-limits` | `proven` | 108 | 108 | 0 | 0.9657 |
| `k8s:dangerous-cap` | `proven` | 75 | 75 | 0 | 0.9513 |
| `k8s:lb-open-world` | `proven` | 75 | 75 | 0 | 0.9513 |
| `dockerfile:no-user` | `proven` | 308 | 301 | 7 | 0.9538 |
| `dockerfile:curl-pipe-sh` | `proven` | 134 | 133 | 1 | 0.9589 |
| `systemd:runs-as-root` | `proven` | 75 | 75 | 0 | 0.9513 |

**Engineering takeaway:** Declarative IaC and orchestration manifests yield high-precision deterministic checks once multi-stage build patterns are modeled accurately. The `7` remaining rules in this cohort stay `warning` (including `dockerfile:apt-split`, held after `13` multi-stage false positives in `docs/proofs/p2-1-real-world-oss-2026-12-03.json`) so teams get blocking merges only on rules backed by third-party evidence.

---

## Case Study 2: Supply-Chain, CI/CD Workflow, & Transport Security Precision

**Families:** `ci-security`, `dependencies`, `transitive-strong-copyleft`, `tls-security`
**Standing rollup (`website/app/data/rule-standing.json`, 2026-12-07 snapshot):** `19` total rules (`17` proven, `1` warning, `1` unproven). Proven cohort totals `n = 2284`, `tp = 2280`, `fp = 4` (lower bounds `0.9506`–`0.9919`).

**Pinned third-party proof bundles:**
- `docs/proofs/p2-1-real-world-oss-2026-12-03.json`: `204` distinct repositories, `1141` judged findings, `3` promoted rules, `4` honestly held; negative-control holdout scanned `20` repos with `0` false positives across promoted rules (`unparsedFiles: not recorded in these proof bundles`).
- `docs/proofs/p2-1al-real-world-oss-2026-12-05.json`: `127` distinct repositories, `3` dependency rules promoted, `1` honestly held (`dependencies:missing-lockfile-integrity`), negative controls: `10` clean repos, `0` false blocks (`unparsedFiles: not recorded in these proof bundles`).
- `docs/proofs/p2-1af-real-world-oss-2026-12-05.json`: `87` distinct repositories, `1` copyleft license rule promoted (`transitive-strong-copyleft`), `2` honestly held, negative controls: `16` clean repos, `0` false blocks (`unparsedFiles: not recorded in these proof bundles`).
- `docs/proofs/p2-1aq-real-world-oss-2026-12-05.json`: `107` distinct repositories, `2` CI workflow rules promoted, `5` honestly held, negative controls: `12` clean repos, `0` false blocks (`unparsedFiles: not recorded in these proof bundles`).
- `docs/proofs/p2-1ar-real-world-oss-2026-12-05.json`: `151` distinct repositories, `3` TLS/SSH rules promoted, `4` honestly held, negative controls: `12` clean repos, `0` false blocks (`unparsedFiles: not recorded in these proof bundles`).

| Rule ID | Standing | Judged (`n`) | True Positives (`tp`) | False Positives (`fp`) | 95% Lower Bound |
|---|---|---:|---:|---:|---:|
| `ci-security:tag-pin` | `proven` | 470 | 470 | 0 | 0.9919 |
| `ci-security:branch-pin` | `proven` | 105 | 105 | 0 | 0.9647 |
| `ci-security:no-permissions` | `proven` | 111 | 111 | 0 | 0.9665 |
| `ci-security:pwn-request` | `proven` | 115 | 114 | 1 | 0.9524 |
| `dependencies:wildcard-dependency` | `proven` | 77 | 77 | 0 | 0.9525 |
| `dependencies:cleartext-registry-url` | `proven` | 76 | 76 | 0 | 0.9519 |
| `dependencies:unpinned-vcs-dep` | `proven` | 74 | 74 | 0 | 0.9506 |
| `transitive-strong-copyleft` | `proven` | 103 | 103 | 0 | 0.9640 |
| `tls-security:py-verify-false` | `proven` | 233 | 233 | 0 | 0.9838 |
| `tls-security:deprecated-tls-protocol` | `proven` | 76 | 76 | 0 | 0.9519 |
| `tls-security:ssh-weak-crypto` | `proven` | 76 | 76 | 0 | 0.9519 |

**Engineering takeaway:** Supply-chain and TLS regressions are where noisy scanners routinely stall delivery. Holding ambiguous heuristics out of blocking status (`12` held rules across `p2-1al`, `p2-1af`, `p2-1aq`, and `p2-1ar` alone) while promoting AST/manifest-verified checks (`2280` true positives across `2284` judged findings) produced `0` false blocks across `50` clean negative-control repositories in those four waves (`unparsedFiles: not recorded in these proof bundles`).

---

## Case Study 3: Multi-Language AST/Injection Precision & Blind-Holdout Honesty

**Families:** `python`, `java`, `go`, `rust`, `sql` (plus blind holdout baseline)
**Standing rollup (`website/app/data/rule-standing.json`, 2026-12-07 snapshot):** `32` total rules (`22` proven, `8` warning, `2` unproven). Proven cohort totals `n = 2832`, `tp = 2821`, `fp = 11` (lower bounds `0.9506`–`0.9876`).

**Blind holdout baseline (`docs/proofs/holdout-precision-2026-11-30.json`):**
Before standing gates were enforced, a blind audit of `20` third-party repositories recorded `949` judged blocking findings across `48` rules: only `6` true positives, `120` debatable findings, and `823` false positives (`blockingPrecision = 0.0063`; `46` of `48` rules fell below `0.95`; `unparsedFiles: not recorded in these proof bundles`). Rather than tuning on synthetic fixtures or hiding the failure, GateTest locked blocking standing behind `website/app/data/rule-standing.json` and rebuilt detectors as language-specific AST/migration provers verified on unseen repositories.

**Pinned third-party proof bundles:**
- `docs/proofs/p2-1aa-real-world-oss-2026-12-05.json`: `110` distinct repositories, `2` Python rules promoted (`python:pickle-load`, `python:eval`), `1` honestly held, negative controls: `15` clean repos, `0` false blocks (`unparsedFiles: not recorded in these proof bundles`).
- `docs/proofs/p2-1ab-real-world-oss-2026-12-05.json`: `87` distinct repositories, `2` SQL-injection rules promoted (`go:sql-sprintf`, `rust:sql-format`), `4` honestly held, negative controls: `12` clean repos, `0` false blocks (`unparsedFiles: not recorded in these proof bundles`).
- `docs/proofs/p2-1ah-real-world-oss-2026-12-05.json`: `110` distinct repositories, `3` SQL migration rules promoted (`sql:add-notnull-no-default`, `sql:drop-column`, `sql:drop-table`), `3` honestly held, negative controls: `12` clean repos, `0` false blocks (`unparsedFiles: not recorded in these proof bundles`).

| Rule ID | Standing | Judged (`n`) | True Positives (`tp`) | False Positives (`fp`) | 95% Lower Bound |
|---|---|---:|---:|---:|---:|
| `python:bare-except` | `proven` | 305 | 305 | 0 | 0.9876 |
| `python:pickle-load` | `proven` | 241 | 236 | 5 | 0.9524 |
| `python:eval` | `proven` | 120 | 119 | 1 | 0.9543 |
| `java:sql-concat` | `proven` | 120 | 120 | 0 | 0.9690 |
| `java:java-xxe-unsafe-parser` | `proven` | 111 | 110 | 1 | 0.9507 |
| `go:sql-sprintf` | `proven` | 80 | 80 | 0 | 0.9542 |
| `rust:sql-format` | `proven` | 80 | 80 | 0 | 0.9542 |
| `rust:unsafe-block` | `proven` | 276 | 274 | 2 | 0.9740 |
| `sql:drop-column` | `proven` | 162 | 162 | 0 | 0.9768 |
| `sql:drop-table` | `proven` | 150 | 148 | 2 | 0.9527 |

**Engineering takeaway:** Measuring on blind third-party code exposed a `0.63%` legacy blocking precision rate; enforcing `rule-standing.json` turned that into `22` proven multi-language AST/SQL rules (`2821` true positives vs `11` false positives) with `0` false blocks across `39` clean negative-control repositories in `p2-1aa`, `p2-1ab`, and `p2-1ah` (`unparsedFiles: not recorded in these proof bundles`), while keeping `10` uncalibrated rules in this cohort strictly report-only.

## Reproducibility

Verify every table cell, rollup, and proof filename against the repository tree:

```bash
node scripts/run-tests.js tests/gt-f56-f137-deliverables.test.js
```
