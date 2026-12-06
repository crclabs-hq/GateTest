# P2.1d Wave 4 Multi-Cloud Terraform Rule Standing Proof (2026-12-05)

**Plan Item:** `GT-F.322` (P2.1d Wave 4) | **Verdict Ledger:** `reliability-corpus/verdicts/real-world-oss-2026-12-05-wave4.json` | **Full Provenance JSON:** `docs/proofs/p2-1d-real-world-oss-2026-12-05.json`

Audited **635** HCL AST findings across **155** distinct public third-party Azure & GCP Terraform GitHub repositories (from an 867-repository sweep strictly disjoint from `reliability-corpus/holdout/list.json`, `reliability-corpus/real-world.json`, P2.1, P2.1b, and P2.1c). Every finding was verified directly against its pinned checkout on disk (`git rev-parse HEAD` 40-hex SHA) with ADR-034 §3 per-repository cap `MAX_PER_REPO = 5`.

## Measured Per-Rule Results (Promoted in Wave 4: +5 Multi-Cloud Azure & GCP Rules)

| Rule | Module | Judged (n) | Real (TP) | False Positive (FP) | Point Precision | Wilson 95% LB | Distinct Repos | Min Repos | Earned Standing |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| `terraform:azure-storage-public-network` | `terraform` | 177 | 177 | 0 | 100.00% | 0.9788 | 89 | 36 | **proven** |
| `terraform:azure-storage-public-blob` | `terraform` | 158 | 158 | 0 | 100.00% | 0.9763 | 74 | 32 | **proven** |
| `terraform:azure-storage-weak-tls` | `terraform` | 145 | 145 | 0 | 100.00% | 0.9742 | 72 | 29 | **proven** |
| `terraform:azure-nsg-open-admin` | `terraform` | 82 | 82 | 0 | 100.00% | 0.9552 | 40 | 17 | **proven** |
| `terraform:gcp-firewall-open-admin` | `terraform` | 73 | 73 | 0 | 100.00% | 0.9500 | 44 | 15 | **proven** |

## Honestly Not Promoted

- `dockerfile:apt-no-cleanup` (`dockerfile`): 41 of 256 Wave 4 hits used `apt-get clean` or BuildKit cache mounts — held at `warning` rather than promoted.

