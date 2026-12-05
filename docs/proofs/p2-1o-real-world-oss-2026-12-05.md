# P2.1o Wave 15 Python ssl.CERT_NONE Standing Proof + 2 TLS FP Fixes (2026-12-05)

**Plan Item:** `GT-F.322` (P2.1o Wave 15) | **Verdict Ledger:** `reliability-corpus/verdicts/real-world-oss-2026-12-05-wave15.json` | **Full Provenance JSON:** `docs/proofs/p2-1o-real-world-oss-2026-12-05.json`

Audited **154** Python TLS findings across **97** distinct public third-party repositories (strictly disjoint from holdout/real-world/Waves 1-14). Ships two root-cause FP fixes in `src/modules/tls-security.js`: loopback-only `curl -k`/`wget` exemption and Python TLS server context (`PROTOCOL_TLS_SERVER` / `Purpose.CLIENT_AUTH`) + comparison/assert exemption.

## Measured Per-Rule Results (Promoted in Wave 15: +1 TLS MITM CWE-295 Error Blocker)

| Rule | Module | Judged (n) | Real (TP) | False Positive (FP) | Point Precision | Wilson 95% LB | Distinct Repos | Min Repos | Earned Standing |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| `tls-security:py-cert-none` | `tlsSecurity` | 154 | 152 | 2 | 98.70% | 0.9539 | 97 | 31 | **proven** |

## Honestly Not Promoted

- `tls-security:config-bypass`: held at `warning` because `estate-a-2026-11-21.json` carries 6 acceptable (non-actionable) verdicts that would exceed the 5% Sovereign estate-a ceiling (loopback healthcheck FP fix still ships).
- `tls-security:py-check-hostname-false`: 125/127 with 2 honest opt-out FPs (WLB `0.9444 < 0.95`) — held at `warning`.
- `tls-security:js-strict-ssl`: 121/125 with 4 honest opt-out FPs (WLB `0.9204 < 0.95`) — held at `warning`.
