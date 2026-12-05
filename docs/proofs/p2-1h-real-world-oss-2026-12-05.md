# P2.1h Real-World OSS Precision Audit — Wave 8 (Node/JS/TS TLS Security, 2026-12-05)

Independent real-world OSS audit under ADR-034 §3 covering **50 distinct fresh public JavaScript/TypeScript GitHub repositories** (zero overlap with `holdout/list.json`, `real-world.json`, or `P2.1`–`P2.1g`).

## Root-Cause FP Fix Shipped Before Promotion

1. **Node TLS server exemption (`src/core/ast-tls-bypass.js`)**: Exempted `rejectUnauthorized: false` when configuring a TLS server (`https.createServer`, `tls.createServer`, `http2.createSecureServer`, `requestCert`, or `isServer: true`), where it controls optional client mTLS authentication rather than disabling outbound server-certificate validation (eliminating 6 real-world FPs across `triggerdotdev/apihero`, `Leask/socratex`, `carboneio/rock-req`, and `ferret-project/ferret`).

## Audited Rule

| Rule | Severity | TP | FP | Total (capped 5/repo) | Distinct Repos | Ledger Standing |
| :--- | :--- | ---: | ---: | ---: | ---: | :--- |
| `tls-security:js-reject-unauthorized` | **error (CWE-295)** | 127 | 1 | 128 | 50 | **PROVEN** (Wilson LB >= 0.95) |

One certificate-inspector utility (`johncrisostomo/get-ssl-certificate` `index.js:32`) is honestly retained as a `false-positive` verdict.

Full pinned repository list and SHA evidence: `docs/proofs/p2-1h-real-world-oss-2026-12-05.json`.
