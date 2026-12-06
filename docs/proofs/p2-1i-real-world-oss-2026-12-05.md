# P2.1i Real-World OSS Precision Audit — Wave 9 (GCP GKE, Azure KeyVault & Kubernetes, 2026-12-05)

Independent real-world OSS audit under ADR-034 §3 covering **213 distinct fresh public GitHub repositories** (zero overlap with `holdout/list.json`, `real-world.json`, or `P2.1`–`P2.1h`).

## Audited Rules

| Rule | Severity | TP | FP | Distinct Repos | Ledger Standing |
| :--- | :--- | ---: | ---: | ---: | :--- |
| `terraform:gcp-gke-public-nodes` | **error (CWE-284)** | 84 | 0 | 73 | **PROVEN** (Wilson LB >= 0.95) |
| `terraform:azure-keyvault-no-purge-protection` | **error (CWE-693)** | 79 | 0 | 69 | **PROVEN** (Wilson LB >= 0.95) |
| `k8s:hostnetwork` | **error** | 108 | 0 | 53 | **PROVEN** (Wilson LB >= 0.95) |
| `k8s:run-as-root` | **error** | 96 | 0 | 37 | **PROVEN** (Wilson LB >= 0.95) |

Full pinned repository list and SHA evidence: `docs/proofs/p2-1i-real-world-oss-2026-12-05.json`.
