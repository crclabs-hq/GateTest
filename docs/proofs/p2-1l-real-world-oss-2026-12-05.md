# P2.1l Wave 12 Multi-Cloud Database & Storage Terraform Standing Proof (2026-12-05)

**Plan Item:** `GT-F.322` (P2.1l Wave 12) | **Verdict Ledger:** `reliability-corpus/verdicts/real-world-oss-2026-12-05-wave12.json` | **Full Provenance JSON:** `docs/proofs/p2-1l-real-world-oss-2026-12-05.json`

Audited **407** HCL AST findings across **255** distinct public third-party GCP & Azure Terraform repositories (all scanner/benchmark/vulnerable-fixture repositories strictly excluded; strictly disjoint from `reliability-corpus/holdout/list.json`, `reliability-corpus/real-world.json`, and Waves 1-11).

## Measured Per-Rule Results (Promoted in Wave 12: +4 Multi-Cloud DB & Storage Error Blockers)

| Rule | Module | Judged (n) | Real (TP) | False Positive (FP) | Point Precision | Wilson 95% LB | Distinct Repos | Min Repos | Earned Standing |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| `terraform:gcp-storage-public-iam` | `terraform` | 120 | 120 | 0 | 100.00% | 0.9690 | 84 | 24 | **proven** |
| `terraform:gcp-sql-public-ip` | `terraform` | 120 | 120 | 0 | 100.00% | 0.9690 | 97 | 24 | **proven** |
| `terraform:gcp-sql-open-network` | `terraform` | 88 | 88 | 0 | 100.00% | 0.9582 | 70 | 18 | **proven** |
| `terraform:azure-storage-http-allowed` | `terraform` | 79 | 79 | 0 | 100.00% | 0.9536 | 53 | 16 | **proven** |

## Honestly Not Promoted (Below n=73 Threshold on Non-Scanner Real-World Repos)

- `terraform:gcp-sql-no-ssl` (`terraform`): 64 real hits across 46 non-scanner repos (Wilson 95% LB `0.9434 < 0.95`) — held at `warning`.
- `terraform:azure-sql-firewall-open` (`terraform`): 52 real hits across 46 non-scanner repos (Wilson 95% LB `0.9312 < 0.95`) — held at `warning`.

