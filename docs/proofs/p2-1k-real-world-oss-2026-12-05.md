# P2.1k Real-World OSS Precision Audit — Wave 11 (Python TLS Security, 2026-12-05)

Independent real-world OSS audit under ADR-034 §3 covering **137 distinct fresh public Python GitHub repositories** (zero overlap with `holdout/list.json`, `real-world.json`, or `P2.1`–`P2.1j`).

## Root-Cause FP Fixes Shipped Before Promotion

1. **Shared Python lexer masking (`src/modules/tls-security.js`)**: Replaced the ad-hoc docstring tracker in `_scanPy` with `stripPythonStringsAndComments` (shrinking legacy `tls-security.js` from 591 to 582 lines).
2. **HTTP/TLS call scoping for `tls-security:py-verify-false` (`src/modules/tls-security.js`)**: Excluded `def`/`async def` parameter signatures, `.assert_called` mock assertions, and non-HTTP `verify=False` kwargs while keeping 100% recall on `requests`, `httpx`, `aiohttp`, `urllib3`, and `verify_ssl=False`/`ssl=False`.

## Audited Rules

| Rule | Severity | Wave 11 TP | FP | Distinct Repos (Wave 11) | Ledger Standing |
| :--- | :--- | ---: | ---: | ---: | :--- |
| `tls-security:py-verify-false` | **error (CWE-295)** | 233 | 0 | 79 | **PROVEN** (Wilson LB >= 0.95) |
| `tls-security:py-unverified-context` | **error (CWE-295)** | 128 | 0 | 60 | **PROVEN** (cumulative 161/161 across 93 repos, Wilson LB >= 0.97) |

Full pinned repository list and SHA evidence: `docs/proofs/p2-1k-real-world-oss-2026-12-05.json`.
