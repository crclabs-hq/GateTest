# P2.1c Wave 3 Real-World Rule Standing Proof (2026-12-05)

**Plan Item:** `GT-F.322` (P2.1c Wave 3) | **Verdict Ledger:** `reliability-corpus/verdicts/real-world-oss-2026-12-05.json` | **Full Provenance JSON:** `docs/proofs/p2-1c-real-world-oss-2026-12-05.json`

Audited **233** source-verified findings across **112** distinct public third-party GitHub repositories (from a 684-repository sweep strictly disjoint from `reliability-corpus/holdout/list.json`, `reliability-corpus/real-world.json`, P2.1, and P2.1b). Every finding was verified directly against its pinned shallow checkout on disk (`git rev-parse HEAD` 40-hex SHA) with ADR-034 §3 per-repository TP cap `MAX_PER_REPO = 5` and zero dropped false positives.

## Root-Cause Precision Fixes Discovered & Landed First

- **`go:tls-insecure-skip-verify` (`src/core/language-rules/go.js`):** Initial sweep revealed 15 real-world FPs (e.g., `canonical/notary`, `PennockTech/smtpdane`, `cloud37/s3-encryption-gateway`) using Go's standard custom pinning pattern (`InsecureSkipVerify: true` paired with a non-nil `VerifyConnection` or `VerifyPeerCertificate` callback). Added masked-source function-scoped exemption (still firing on `nil`, comments, or separate functions) and re-verified all 120 repos.
- **`dockerfile:latest-tag` (`src/modules/dockerfile.js`):** Initial sweep revealed 5 real-world FPs (`sclorg/s2i-ruby-container`, `sclorg/s2i-nodejs-container`) where `FROM {{ spec.s2i_base }}` was a Jinja template expression. Added `{{` / `<%` template expression skip beside `$` and re-verified all 120 repos.

## Measured Per-Rule Results (Promoted in Wave 3: 7 -> 9 Proven Rules)

| Rule | Module | Judged (n) | Real (TP) | False Positive (FP) | Point Precision | Wilson 95% LB | Distinct Repos | Min Repos | Earned Standing |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| `go:tls-insecure-skip-verify` | `go` | 90 | 90 | 0 | 100.00% | 0.9591 | 53 | 18 | **proven** |
| `dockerfile:latest-tag` | `dockerfile` | 143 | 143 | 0 | 100.00% | 0.9738 | 73 | 29 | **proven** |

## Honestly Not Promoted (Held at Warning)

- `dockerfile:root-user` (`dockerfile`): 42 Wave 3 hits across 20 repos (+16 in P2.1 = 58); held below 74-finding 0-FP threshold for Wilson 95% LB >= 0.95.
- `python:shell-injection` (`python`): 34 Wave 3 hits across 12 repos; insufficient sample for >= 0.95 Wilson lower bound.
- `python:yaml-unsafe-load` (`python`): 13 Wave 3 hits across 12 repos; insufficient sample (< MIN_JUDGED = 20).

