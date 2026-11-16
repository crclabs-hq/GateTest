# Flywheel Pattern Miner — Nightly Report

_Generated 2026-11-07T03:04:01.710Z_

Inputs: 86 session-fix(es), 2 fix-attempt(s), 0 MCP event(s).

## NOT CHECKED

This report is not a clean result. What was not checked, and why:

- **mcp-telemetry**: /home/bun/.gatetest/mcp-telemetry.jsonl does not exist, so nothing was read from it

## Recommendations

- **investigate-module** — `auth-bypass`: 11 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `precision`: 7 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `test-integrity`: 6 session-fixes recorded — high-touch module, candidate for refactor or rule split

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

_NOT CHECKED: the mcp-telemetry input is listed above._

