# Flywheel Pattern Miner — Nightly Report

_Generated 2026-10-24T04:27:12.455Z_

Inputs: 288 session-fix(es), 7368 fix-attempt(s), 105 MCP event(s).

## Recommendations

- **investigate-module** — `admin`: 13 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `security`: 13 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `website`: 11 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **candidate-recipe**: 4 commits with this signature — convert to deterministic recipe
- **candidate-recipe**: 3 commits with this signature — convert to deterministic recipe
- **candidate-recipe**: 3 commits with this signature — convert to deterministic recipe
- **mcp-never-called**: Free MCP tools never invoked: scan_url, check_health, list_modules, get_badge — improve discoverability (prompts endpoint, description, /mcp page)

## Top modules by fix-count

| Module | Fixes |
| --- | --- |
| `admin` | 13 |
| `security` | 13 |
| `website` | 11 |
| `engine` | 7 |
| `(unattributed)` | 7 |
| `deploy` | 7 |
| `secrets` | 7 |
| `onboarding` | 6 |
| `accessibility` | 6 |
| `cli` | 6 |

## Top rule keys by attempt count

| Rule key | Attempts |
| --- | --- |
| `totally-novel-rule` | 2492 |
| `js-reject-unauthorized` | 445 |
| `missing-header` | 445 |
| `rule-A` | 445 |
| `novel-rule-x` | 445 |
| `no-such-rule` | 445 |
| `test-rule-key` | 445 |
| `(unspecified)` | 356 |
| `py-float-cast` | 356 |
| `add() returns the wrong value` | 178 |

## Recurring subjects (recipe candidates)

| Pattern (head) | Hits |
| --- | --- |
| `fix(website): changelog page casts the gener` | 4 |
| `fix(cli): one pre-scan line honours both` | 3 |
| `fix(gitignore): env contract files stay in sco` | 3 |

## Under-tested modules (regression-test gaps)

_All modules are at ≥1 test added per fix on average._

## Flywheel maturity (Claude vs deterministic share)

- Total attempts: **7368**
- Claude share: **56.5%**
- Deterministic share (ast + rule + recipe): **32.6%**

| Layer | Attempts | Successes |
| --- | --- | --- |
| ast | 801 | 0 |
| rule | 801 | 0 |
| recipe | 801 | 0 |
| claude | 4164 | 3096 |
| null | 801 | 0 |

## MCP tool usage (discoverability signal)

Total calls: **105**

| Tool | Calls | Success rate | Avg latency | Gate denials |
| --- | --- | --- | --- | --- |
| `scan_local` | 70 | 100% | 105ms | 0 |
| `run_module` | 35 | 100% | 2ms | 0 |

**Never called (free tools):** `scan_url`, `check_health`, `list_modules`, `get_badge`

