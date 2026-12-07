# P2.1g Real-World OSS Precision Audit — Wave 7 (Kubernetes Security, 2026-12-05)

Independent real-world OSS audit under ADR-034 §3 covering **74 distinct fresh public Kubernetes GitOps/manifest GitHub repositories** (zero overlap with `holdout/list.json`, `real-world.json`, or `P2.1`–`P2.1f`).

## Root-Cause FP Fixes Shipped Before Promotion

1. **YAML block-scalar exclusion (`src/modules/kubernetes.js`)**: Wired the existing `blockScalarBodies(lines)` helper into `_scanFile` so embedded ConfigMap scripts and doc examples do not fire workload rules.
2. **Helm/Kustomize/anchor/URL exclusion in `k8s:image-tag` (`src/modules/kubernetes.js`)**: Skipped template expressions (`{{`, `$`, `<%`, `%%`), YAML anchors/aliases (`&image`, `*image`), empty/null tokens, and HTTP(S) UI logo URLs (eliminating 220+ real-world false positives discovered across Helm charts and FluxCD GitOps repos).

## Audited Rules

| Rule | Severity | TP | FP | Distinct Repos | Ledger Standing |
| :--- | :--- | ---: | ---: | ---: | :--- |
| `k8s:image-tag` | **error** | 190 | 0 | 62 | **PROVEN** (Wilson LB >= 0.95) |
| `k8s:privileged` | **error** | 73 | 0 | 30 | **PROVEN** (Wilson LB >= 0.95) |

Full pinned repository list and SHA evidence: `docs/proofs/p2-1g-real-world-oss-2026-12-05.json`.
