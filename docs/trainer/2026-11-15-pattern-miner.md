# Flywheel Pattern Miner — Nightly Report

_Generated 2026-11-15T04:09:51.645Z_

Inputs: 108 session-fix(es), 2 fix-attempt(s), 12 MCP event(s).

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
| `gluecron-client` | 5 |
| `report` | 4 |
| `api` | 3 |
| `browser` | 3 |
| `events-push` | 3 |
| `flaky-tests` | 2 |

## Top rule keys by attempt count

| Rule key | Attempts |
| --- | --- |
| `secrets:aws-key — hard-coded credential` | 2 |

## Recurring subjects (recipe candidates)

_No recurring patterns yet._

## Under-tested modules (regression-test gaps)

_All modules are at ≥1 test added per fix on average._

## Flywheel maturity (Claude vs deterministic share)

- Total attempts: **2**
- Claude share: **100.0%**
- Deterministic share (ast + rule + recipe): **0.0%**

| Layer | Attempts | Successes |
| --- | --- | --- |
| ast | 0 | 0 |
| rule | 0 | 0 |
| recipe | 0 | 0 |
| claude | 2 | 2 |
| null | 0 | 0 |

## MCP tool usage (discoverability signal)

Total calls: **12**

| Tool | Calls | Success rate | Avg latency | Gate denials |
| --- | --- | --- | --- | --- |
| `check_health` | 8 | 100% | 1ms | 0 |
| `scan_local` | 4 | 100% | 742ms | 0 |

**Never called (free tools):** `scan_url`, `list_modules`, `get_badge`

