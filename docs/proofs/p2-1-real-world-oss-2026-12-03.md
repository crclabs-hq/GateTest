# P2.1 Real-World Rule Standing Proof (2026-12-03)

**Plan Item:** `GT-F.322` (P2.1) | **Verdict Ledger:** `reliability-corpus/verdicts/real-world-oss-2026-12-03.json` | **Full Provenance JSON:** `docs/proofs/p2-1-real-world-oss-2026-12-03.json`

Audited **1141** findings across **204** distinct public third-party repositories (strictly disjoint from the 30 unseen holdout repositories in `reliability-corpus/holdout/list.json`). Every finding was verified directly against its pinned checkout on disk with per-repository sampling capped at **5** true positives per `(rule, repo)` (ADR-034 §3) while **zero** false positives were dropped.

## Measured Per-Rule Results

| Rule | Module | Judged (n) | Real (TP) | False Positive (FP) | Point Precision | Wilson 95% LB | Distinct Repos | Earned Standing |
|---|---|---:|---:|---:|---:|---:|---:|---|
| `ci-security:tag-pin` | `ciSecurity` | 470 | 470 | 0 | 100.00% | 0.9919 | 111 | **proven** |
| `ci-security:branch-pin` | `ciSecurity` | 101 | 101 | 0 | 100.00% | 0.9634 | 58 | **proven** |
| `dockerfile:no-user` | `dockerfile` | 308 | 301 | 7 | 97.73% | 0.9538 | 108 | **proven** |
| `tls-security:py-unverified-context` | `tlsSecurity` | 33 | 33 | 0 | 100.00% | 0.8957 | 33 | warning |
| `python:pickle-load` | `python` | 106 | 101 | 5 | 95.28% | 0.8943 | 52 | warning |
| `dockerfile:root-user` | `dockerfile` | 16 | 16 | 0 | 100.00% | 0.8064 | 8 | warning |
| `dockerfile:apt-split` | `dockerfile` | 107 | 94 | 13 | 87.85% | 0.8032 | 35 | warning |

## Negative Control on 20 Unseen Holdout Repositories (`reliability-corpus/holdout/list.json`)

- `ci-security:branch-pin`: 3 hits, **0 false positives** (all 3 confirmed real merge blockers by both independent judges in PR #10909).
- `ci-security:tag-pin`: 96 hits (`info`), **0 false positives** (all genuine mutable `@vX` tag pins).
- `dockerfile:no-user`: 8 hits (`warning`), **0 false positives** (genuine root-user example Dockerfiles).
- `tls-security:py-unverified-context`: **0 hits, 0 false positives**.
- `python:pickle-load`: **0 non-test hits, 0 blocking false positives**.
- `dockerfile:apt-split`: **0 hits** on holdout, **13 multi-stage FPs** caught on OSS corpus -> intentionally kept at `warning`, NOT promoted.

## Rules Intentionally NOT Promoted (Honest Defects Found During Audit)

- `dockerfile:apt-split`: 13 multi-stage Dockerfiles ran `apt-get update` once per stage and were falsely flagged (`94/107`, Wilson LB `0.8037 < 0.95`) -> kept at `warning`.
- `python:pickle-load`: 5 `pickle.loads(pickle.dumps(...))` self-roundtrip calls were flagged (`101/106`, Wilson LB `0.8943 < 0.95`) -> kept at `warning`.
- `tls-security:py-unverified-context`: `33/33` (`0` FP, Wilson LB `0.8957 < 0.95`) -> high precision, kept at `warning` until `n >= 73` across `>= 15` distinct real OSS repositories.
- `ci-security:no-permissions`, `python:sql-concat`, `python:eval`, `dockerfile:latest-tag`, `dockerfile:pip-cache`, `dockerfile:npm-dev-in-image`, `wp-php:xss-echo`, `wp-php:unauth-state-mutation`: real false-positive classes observed on third-party code -> NOT promoted.

