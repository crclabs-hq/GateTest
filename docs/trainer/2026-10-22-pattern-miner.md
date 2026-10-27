# Flywheel Pattern Miner — Nightly Report

_Generated 2026-10-22T03:12:18.032Z_

Inputs: 203 session-fix(es), 648 fix-attempt(s), 0 MCP event(s).

## Recommendations

- **investigate-module** — `website`: 11 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `deploy`: 7 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `admin`: 6 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **candidate-recipe**: 4 commits with this signature — convert to deterministic recipe
- **candidate-recipe**: 3 commits with this signature — convert to deterministic recipe
- **candidate-recipe**: 3 commits with this signature — convert to deterministic recipe

## Top modules by fix-count

| Module | Fixes |
| --- | --- |
| `website` | 11 |
| `deploy` | 7 |
| `admin` | 6 |
| `(unattributed)` | 6 |
| `security` | 6 |
| `accessibility` | 6 |
| `cli` | 6 |
| `admin-security` | 5 |
| `bashSafety` | 4 |
| `engine` | 4 |

## Top rule keys by attempt count

| Rule key | Attempts |
| --- | --- |
| `totally-novel-rule` | 224 |
| `js-reject-unauthorized` | 40 |
| `missing-header` | 40 |
| `rule-A` | 40 |
| `novel-rule-x` | 40 |
| `no-such-rule` | 40 |
| `test-rule-key` | 40 |
| `(unspecified)` | 32 |
| `py-float-cast` | 32 |
| `add() returns the wrong value` | 16 |

## Recurring subjects (recipe candidates)

| Pattern (head) | Hits |
| --- | --- |
| `fix(website): changelog page casts the gener` | 4 |
| `fix(cli): one pre-scan line honours both` | 3 |
| `fix(gitignore): env contract files stay in sco` | 3 |

## Under-tested modules (regression-test gaps)

_All modules are at ≥1 test added per fix on average._

## Flywheel maturity (Claude vs deterministic share)

- Total attempts: **648**
- Claude share: **55.6%**
- Deterministic share (ast + rule + recipe): **33.3%**

| Layer | Attempts | Successes |
| --- | --- | --- |
| ast | 72 | 0 |
| rule | 72 | 0 |
| recipe | 72 | 0 |
| claude | 360 | 264 |
| null | 72 | 0 |

## MCP tool usage (discoverability signal)

_No MCP tool calls recorded yet._

