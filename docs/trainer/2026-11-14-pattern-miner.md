# Flywheel Pattern Miner — Nightly Report

_Generated 2026-11-14T03:53:57.964Z_

Inputs: 76 session-fix(es), 1 fix-attempt(s), 3 MCP event(s).

## Recommendations

- **investigate-module** — `auth-bypass`: 11 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `precision`: 7 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `test-integrity`: 6 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **mcp-never-called**: Free MCP tools never invoked: scan_url, list_modules, get_badge — improve discoverability (prompts endpoint, description, /mcp page)

## Top modules by fix-count

| Module | Fixes |
| --- | --- |
| `auth-bypass` | 11 |
| `precision` | 7 |
| `test-integrity` | 6 |
| `pentest-gate` | 5 |
| `report` | 4 |
| `flaky-tests` | 2 |
| `stream-decode-stall` | 2 |
| `cveFeed` | 2 |
| `lint` | 2 |
| `n-plus-one` | 2 |

## Top rule keys by attempt count

| Rule key | Attempts |
| --- | --- |
| `secrets:aws-key — hard-coded credential` | 1 |

## Recurring subjects (recipe candidates)

_No recurring patterns yet._

## Under-tested modules (regression-test gaps)

_All modules are at ≥1 test added per fix on average._

## Flywheel maturity (Claude vs deterministic share)

- Total attempts: **1**
- Claude share: **100.0%**
- Deterministic share (ast + rule + recipe): **0.0%**

| Layer | Attempts | Successes |
| --- | --- | --- |
| ast | 0 | 0 |
| rule | 0 | 0 |
| recipe | 0 | 0 |
| claude | 1 | 1 |
| null | 0 | 0 |

## MCP tool usage (discoverability signal)

Total calls: **3**

| Tool | Calls | Success rate | Avg latency | Gate denials |
| --- | --- | --- | --- | --- |
| `check_health` | 2 | 100% | 1ms | 0 |
| `scan_local` | 1 | 100% | 595ms | 0 |

**Never called (free tools):** `scan_url`, `list_modules`, `get_badge`

