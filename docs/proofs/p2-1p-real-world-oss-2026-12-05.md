# P2.1p Wave 16 Web Session Cookie Weak-Secret Standing Proof (2026-12-05)

**Plan Item:** `GT-F.322` (P2.1p Wave 16) | **Verdict Ledger:** `reliability-corpus/verdicts/real-world-oss-2026-12-05-wave16.json` | **Full Provenance JSON:** `docs/proofs/p2-1p-real-world-oss-2026-12-05.json`

Audited **89** findings across **86** distinct public third-party Node.js/Express repositories (strictly excluding scanner/benchmark repos and test paths; disjoint from `reliability-corpus/holdout/list.json`, `reliability-corpus/real-world.json`, and Waves 1-15).

## Measured Per-Rule Results (Promoted in Wave 16: +1 Web Session Security Error Blocker)

| Rule | Module | Judged (n) | Real (TP) | False Positive (FP) | Point Precision | Wilson 95% LB | Distinct Repos | Min Repos | Earned Standing |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| `cookie-sec:js-weak-secret` | `cookieSecurity` | 89 | 89 | 0 | 100.00% | 0.9586 | 86 | 18 | **proven** |

## Honestly Not Promoted

- `cookie-sec:js-httponly-false`: hostile audit found intentional client-readable CSRF/companion cookies (`csrf.middleware.js`, `setReadable`) — held at `warning`.
- `cookie-sec:py-cookie-httponly-false`: 68 hits (`< 73` threshold) — held at `warning`.
- `error-swallow:catch-noop` & `error-swallow:empty-catch`: non-actionable / FP verdicts in `estate-a-2026-11-21.json` — held unproven.
