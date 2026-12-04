# P2.1b Wave 2 Real-World Rule Standing Proof (2026-12-04)

**Plan Item:** `GT-F.322` (P2.1b Wave 2) | **Verdict Ledger:** `reliability-corpus/verdicts/real-world-oss-2026-12-04.json` | **Full Provenance JSON:** `docs/proofs/p2-1b-real-world-oss-2026-12-04.json`

Audited **417** source-verified findings across **310** distinct public third-party GitHub repositories for Wave 2 promotion (out of 1,065 public third-party OSS repositories scanned in the full Wave 2 sweep) — strictly disjoint from the 30 unseen holdout repositories in `reliability-corpus/holdout/list.json`, the 20 benchmark repositories in `reliability-corpus/real-world.json`, and the 204 repositories in P2.1 (`docs/proofs/p2-1-real-world-oss-2026-12-03.json`). Every finding was verified directly against its pinned shallow checkout on disk (`git rev-parse HEAD` 40-hex SHA) with per-repository sampling capped at **5** true positives per `(rule, repo)` (ADR-034 §3) while **zero** false positives were dropped.

Total proven rules in `website/app/data/rule-standing.json`: **3 → 7** (+4 newly promoted rules, including 3 blocking `error` security rules: `dockerfile:curl-pipe-sh`, `terraform:public-bucket`, and `terraform:open-port:ssh`).

## Measured Per-Rule Results (Promoted in Wave 2)

| Rule | Module | Judged (n) | Real (TP) | False Positive (FP) | Point Precision | Wilson 95% LB | Distinct Repos | Earned Standing |
|---|---|---:|---:|---:|---:|---:|---:|---|
| `terraform:public-bucket` | `terraform` | 105 | 105 | 0 | 100.00% | 0.9647 | 78 | **proven** |
| `ci-security:pr-target` | `ciSecurity` | 97 | 97 | 0 | 100.00% | 0.9619 | 71 | **proven** |
| `dockerfile:curl-pipe-sh` | `dockerfile` | 134 | 133 | 1 | 99.25% | 0.9589 | 106 | **proven** |
| `terraform:open-port:ssh` | `terraform` | 81 | 81 | 0 | 100.00% | 0.9547 | 55 | **proven** |

## Holdout & Clean Third-Party Negative-Control Check

- **Holdout overlap (`reliability-corpus/holdout/list.json`):** `0` overlapping URLs and `0` overlapping SHAs across all 310 Wave 2 repositories (enforced mechanically by `tests/p2-1b-standing-wave2-proof.test.js`).
- **Clean third-party OSS negative controls** (all 4 newly promoted rules scanned with `DockerfileModule`, `CiSecurityModule`, and `TerraformModule`):
- `sindresorhus/is` (`e9c026c611c1`): **0 hits, 0 false blocks**
- `sindresorhus/escape-string-regexp` (`a7f7dabaf336`): **0 hits, 0 false blocks**
- `BurntSushi/ripgrep` (`3e85c6c148fd`): **0 hits, 0 false blocks**
- `hashicorp/hcl` (`94e232b58b12`): **0 hits, 0 false blocks**
- `psf/black` (`70fef343170b`): **0 hits, 0 false blocks**

## Rules Intentionally NOT Promoted (Honest Defects & Sample-Size Floors Found During Audit)

1. **`terraform:public-access-block-off`** (`69/69`, `0` FP, `61` distinct repos, Wilson 95% LB `0.9473 < 0.95`): 100% precision on audited Terraform repositories, honestly kept at `warning` because `n = 69 < 73`.
2. **`go:tls-insecure-skip-verify`** (`74/77`, `3` FPs, `54` distinct repos, Wilson 95% LB `0.8916 < 0.95`): 3 real third-party Go repositories (`bypass-gfw/sni-main`, `alexey71/opera-proxy`, `buffrr/letsdane`) set `InsecureSkipVerify: true` solely alongside custom `VerifyPeerCertificate` / `VerifyConnection` verifiers -> honestly kept at `warning`.
3. **`tls-security:js-reject-unauthorized`** (`167/177`, `10` FPs, `107` distinct repos, Wilson 95% LB `0.8991 < 0.95`): 6 local-device TOFU fingerprint-verification calls (`nobl/ioBroker.senec`) and 4 `loadtest/` self-signed localhost harness files (`runloopai/api-client-ts`) were flagged -> honestly kept at `warning`.
4. **`tls-security:js-env-bypass`** (`84/90`, `6` FPs, `73` distinct repos, Wilson 95% LB `0.8621 < 0.95`): 5 `loadtest/` harness files (`runloopai/api-client-ts`) and 1 root `benchmark.js` harness (`szmarczak/http2-wrapper`) were missed by `_isTestPath` -> honestly kept at `warning`.
5. **`dockerfile:apt-recommends`** (`105/118`, `13` FPs, `62` distinct repos, Wilson 95% LB `0.8206 < 0.95`): 13 Dockerfiles in `mrlvsb/kelvin` used `-o APT::Install-Recommends=false` (equivalent to `--no-install-recommends`) and were falsely flagged -> honestly kept at `warning`.
6. **`dockerfile:root-user`** (audited across 52 additional OSS repositories, 66 findings): 33 of 66 findings (50%) switched to `USER root` temporarily to install OS packages before dropping back to a non-root `USER` in the same stage -> NOT promoted, kept at `warning`.
7. **`tls-security:py-unverified-context`** (remains `33/33` `warning` from P2.1): Wave 2 scanning encountered `aws/aws-emulator-evaluation-suite`, where 563 `behavioral/` emulator evaluation scripts targeting a local self-signed endpoint were missed by `_isTestPath` -> honestly held at `warning` rather than suppressing that repository.

*(Note: `dockerfile:add-url` [128/128, 86 repos] and `dockerfile:chmod-777` [107/107, 81 repos] also cleared the 0.95 Wilson LB bar and are queued for Wave 3 after P2.1 merges to `main`, keeping this stacked PR diff safely under the 1 MiB CI guardrail buffer.)*
