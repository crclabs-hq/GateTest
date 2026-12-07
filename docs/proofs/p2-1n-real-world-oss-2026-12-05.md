# P2.1n Wave 14 Java Enterprise Security Rule Standing Proof (2026-12-05)

**Plan Item:** `GT-F.322` (P2.1n Wave 14) | **Verdict Ledger:** `reliability-corpus/verdicts/real-world-oss-2026-12-05-wave14.json` | **Full Provenance JSON:** `docs/proofs/p2-1n-real-world-oss-2026-12-05.json`

Audited **439** findings across **165** distinct public third-party Java OSS repositories (all scanner/benchmark/CTF/vulnerable-fixture repositories strictly excluded; strictly disjoint from `reliability-corpus/holdout/list.json`, `reliability-corpus/real-world.json`, and Waves 1-13).

## Measured Per-Rule Results (Promoted in Wave 14: +4 Java Enterprise Security Rules)

| Rule | Module | Judged (n) | Real (TP) | False Positive (FP) | Point Precision | Wilson 95% LB | Distinct Repos | Min Repos | Earned Standing |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| `java:cipher-ecb` | `java` | 120 | 120 | 0 | 100.00% | 0.9690 | 65 | 24 | **proven** |
| `java:object-input-stream` | `java` | 120 | 120 | 0 | 100.00% | 0.9690 | 76 | 24 | **proven** |
| `java:empty-catch` | `java` | 120 | 120 | 0 | 100.00% | 0.9690 | 67 | 24 | **proven** |
| `java:string-reference-eq` | `java` | 79 | 79 | 0 | 100.00% | 0.9536 | 32 | 16 | **proven** |

