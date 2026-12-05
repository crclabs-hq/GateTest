# P2.1m Wave 13 Kubernetes Container Escape & Node TLS Env-Bypass Standing Proof (2026-12-05)

**Plan Item:** `GT-F.322` (P2.1m Wave 13) | **Verdict Ledger:** `reliability-corpus/verdicts/real-world-oss-2026-12-05-wave13.json` | **Full Provenance JSON:** `docs/proofs/p2-1m-real-world-oss-2026-12-05.json`

Audited **450** findings across **252** distinct public third-party Kubernetes & Node.js repositories (all scanner/benchmark/vulnerable-fixture repositories strictly excluded; strictly disjoint from `reliability-corpus/holdout/list.json`, `reliability-corpus/real-world.json`, and Waves 1-12).

## Measured Per-Rule Results (Promoted in Wave 13: +4 K8s Container-Escape & Node TLS Error Blockers)

| Rule | Module | Judged (n) | Real (TP) | False Positive (FP) | Point Precision | Wilson 95% LB | Distinct Repos | Min Repos | Earned Standing |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| `k8s:privilege-escalation` | `kubernetes` | 110 | 110 | 0 | 100.00% | 0.9663 | 70 | 22 | **proven** |
| `k8s:hostpid` | `kubernetes` | 110 | 110 | 0 | 100.00% | 0.9663 | 77 | 22 | **proven** |
| `k8s:dangerous-host-mount` | `kubernetes` | 110 | 110 | 0 | 100.00% | 0.9663 | 74 | 22 | **proven** |
| `tls-security:js-env-bypass` | `tlsSecurity` | 120 | 120 | 0 | 100.00% | 0.9690 | 96 | 24 | **proven** |

## Honestly Not Promoted

- `tls-security:config-bypass` (`tlsSecurity`): 236 of 1,315 real-world hits were loopback healthcheck probes (`curl -k https://localhost:...` / `127.0.0.1`) — held at `warning` pending loopback-probe FP refinement.

