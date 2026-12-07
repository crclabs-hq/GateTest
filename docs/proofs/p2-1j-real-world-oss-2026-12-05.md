# P2.1j Real-World OSS Precision Audit — Wave 10 (Dockerfile APT Hygiene, 2026-12-05)

Independent real-world OSS audit under ADR-034 §3 covering **108 distinct fresh public Docker GitHub repositories** (zero overlap with `holdout/list.json`, `real-world.json`, or `P2.1`–`P2.1i`).

## Root-Cause FP Fix Shipped Before Promotion

- **`src/modules/dockerfile.js` (`dockerfile:apt-recommends`)**: Recognized stage-scoped `APT::Install-Recommends "false"`/`"0"` settings configured via `COPY <<EOF /etc/apt/apt.conf*`, earlier `RUN` writes, or inline `-o APT::Install-Recommends=false` (eliminating the false positive discovered on `lbausch/laravel-ci`).
- Honestly held `bash-safety:pipe-true` and `bash-safety:devnull-swallow` at `warning` after hostile audit found frequent idiomatic optional-cache pulls and read-only diagnostics.

## Audited Rule

| Rule | TP | FP | Distinct Repos | Ledger Standing |
| :--- | ---: | ---: | ---: | :--- |
| `dockerfile:apt-recommends` | 269 | 0 | 108 | **PROVEN** (Wilson LB >= 0.95) |

Full pinned repository list and SHA evidence: `docs/proofs/p2-1j-real-world-oss-2026-12-05.json`.
