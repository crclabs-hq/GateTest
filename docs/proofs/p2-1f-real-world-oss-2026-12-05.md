# P2.1f Real-World OSS Precision Audit — Wave 6 (Python & TLS Security, 2026-12-05)

Independent real-world OSS audit under ADR-034 §3 covering **161 distinct fresh public Python GitHub repositories** (zero overlap with `holdout/list.json`, `real-world.json`, `P2.1`, `P2.1b`, `P2.1c`, `P2.1d`, or `P2.1e`).

## Root-Cause FP Fixes Shipped Before Promotion

1. **`tls-security` Python lexer masking (`src/modules/tls-security.js`)**: Replaced the hand-rolled leading-triple-quote tracker in `_scanPy` with the shared `stripPythonStringsAndComments` lexer so assigned docstrings and string literals mentioning `ssl._create_unverified_context()` never fire.
2. **`python:mutable-default` depth-0 parameter guard (`src/core/language-rules/python.js`)**: Restricted matching to depth-0 `def` parameter defaults so framework call markers such as FastAPI `Body(default={})` and Pydantic `Field(default=[])` stay quiet.
3. **`python:shell-injection` mock & `shlex.quote` precision (`src/core/language-rules/python.js`)**: Required `from subprocess import` for unqualified `call(...)`/`run(...)` so `unittest.mock.call(...)` stays quiet, and exempted commands whose only dynamic concatenation operands are wrapped in `shlex.quote(...)`/`pipes.quote(...)`.

## Audited Rules

| Rule | Severity | Wave 6 TP | FP | Distinct Repos (Wave 6) | Ledger Standing |
| :--- | :--- | ---: | ---: | ---: | :--- |
| `python:shell-injection` | **error (CWE-78)** | 90 | 0 | 34 | **PROVEN** (Wilson LB >= 0.95) |
| `python:bare-except` | warning | 305 | 0 | 94 | **PROVEN** (Wilson LB >= 0.95) |
| `python:mutable-default` | warning | 97 | 0 | 47 | **PROVEN** (Wilson LB >= 0.95) |
| `tls-security:py-unverified-context` | **error (CWE-295)** | 32 | 0 | 16 | **warning** (cumulative 65/65 across 49 repos, LB 0.9442) |

Full pinned repository list and SHA evidence: `docs/proofs/p2-1f-real-world-oss-2026-12-05.json`.
