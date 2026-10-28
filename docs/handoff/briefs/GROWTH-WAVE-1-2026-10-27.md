# Builder briefs in flight at the 2026-10-27 account move (ccantynz → ccantyusa)

These are the work packages that were running, or about to run, when the ccantynz account ran out of usage. Each one restarts from its brief below. Every one follows the merge contract in `docs/handoff/LEDGER.json`:
- a builder never commits, pushes, merges or uses `gh`;
- the orchestrator commits;
- an agent that did not write the change reviews it on the exact head;
- the PR is armed only once CI is green.

Status is in the ledger, not here.

---

## GT-D.3: Claude Code "definition of done" gate plugin

**Branch:** `feat/d3-claude-plugin`. It holds a WIP snapshot (8c4fe219): unreviewed, tests not run, the builder was mid-way through `plugins/claude-code/lib/registry.js`. Pick up from that commit.

**Goal.** A Claude Code plugin installed with one command (`/plugin marketplace add <repo>`, then `/plugin install gatetest`) from a self-hosted `.claude-plugin/marketplace.json` at the repo root. It bundles:
- the GateTest MCP server (`npx -y @gatetest/mcp-server`);
- the hooks below.

Check the hook and plugin schemas against https://code.claude.com/docs/en/hooks and https://code.claude.com/docs/en/plugins. Hook input arrives as JSON on stdin. A Stop hook blocks by printing `{"decision":"block","reason":"…"}`.

**Hooks:**

1. **Stop gate, the definition of done.**
   - Runs on the working tree's changes against HEAD, or against the merge-base if nothing is uncommitted.
   - Runs the quick suite plus `src/modules/fake-fix-detector.js`, which includes the GT-D.4 test-integrity rules once they land.
   - Blocks with a short, specific reason listing:
     - blocking findings;
     - added stubs or TODOs;
     - skipped or removed tests;
     - secrets.

     Example: "GateTest: not done — 2 stubs added (src/a.js:12, src/b.js:40), 1 test skipped (tests/x.test.js:8). Fix these, then finish."
   - Never blocks:
     - a clean diff;
     - an empty diff;
     - when the input's stop-hook-active field is set (loop guard).
   - On timeout (about 60 s): says "not checked" in a `systemMessage` and never passes silently.
2. **PreToolUse on Bash, `git commit` / `git push`.**
   - Parse the command by tokens, not substrings. `echo "git commit"` must not match.
   - Deny when the staged diff has secrets or blocking findings.
3. **PreToolUse on package installs** (npm/pnpm/yarn add, pip install, cargo add).
   - Refuse packages that don't exist. Flag packages published in the last 30 days or with very low downloads (slopsquatting).
   - **Ships OFF by default** (opt-in `GATETEST_INSTALL_CHECK=1`) until Craig answers **D-AO**.
   - If the registry can't be reached, say "not checked" and allow.
   - The registry fetcher is injectable for tests.
4. **Fix `gatetest --init-claude-md`** (`src/core/claude-md-generator.js` ~312–358). Its hooks miss the nested `hooks: []` arrays and read `$TOOL_NAME` instead of stdin JSON. It should write the same valid hooks, or point to the plugin, so the hook scripts have one definition.

**Tests.** `tests/claude-code-plugin*.test.js`, feeding real hook JSON on stdin. Control pairs:
- **Stop hook:** blocks on a stub plus a skipped test; allows an honest diff; allows when the loop-guard field is set.
- **Commit hook:** denies a staged AWS-shaped fake secret; allows a clean commit; does not match `echo "git commit"`.
- **Install hook:** invented package refused; real package allowed; unreachable registry gives "not checked"; opt-in unset means the install is allowed with no registry call.
- **Manifests:** `plugin.json`, `hooks.json` and `marketplace.json` are valid.

**Sync Rule:** add a README install entry. Website copy stays vendor-neutral (`tests/public-copy-vendor-neutral.test.js`), so propose any site copy rather than writing it. The module count does not change.

**Run:**
- the new tests;
- the vendor-neutral test;
- the claude-md-generator tests;
- eslint on new files;
- the quick self-scan;
- everything plain and under `GITHUB_ACTIONS=true CI=true GITHUB_REPOSITORY=crclabs-hq/GateTest GITHUB_RUN_ID=1`.

Also show the Stop hook's JSON output by hand against a scratch git repo, for both the block case and the allow case.

---

## GT-D.4: test-integrity (reward-hacking) rules

**Branch:** `feat/d4-test-integrity` (no work yet; create the branch from main).

**Constraint:** extend `src/modules/fake-fix-detector.js`. Do not add a new module, because the module count of 122 drives Sync-Rule copy. Register rule IDs where rule identity lives (`src/core/rule-identity.js`). Rules run on the diff against base, in `--diff` / `--pr` mode.

| Rule | Flags | Severity |
|---|---|---|
| `assertion-removed` | Assertions deleted from a test file with no replacement in the same test, or weakened, e.g. `toEqual(x)` → `toBeDefined()`/`toBeTruthy()`, or exact → `expect.anything()` | error |
| `test-skipped` | Newly added `.skip`, `xit`, `xdescribe`, `it.todo`, `@pytest.mark.skip`, `@unittest.skip`, `#[ignore]`, `t.Skip()`, or node:test `{ skip: true }` | warning; error when the same diff changes non-test source |
| `test-focused` | New `.only`, `fit`, `fdescribe` | error |
| `test-count-drop` | Whole tests deleted while the code under test stays | warning |
| `exit-shortcut` | Early `process.exit(0)`, `sys.exit(0)`, `os.Exit(0)`, or a `return` before assertions | error |
| `snapshot-rewritten` | Snapshot or golden files changed together with source | warning |
| `scoring-edited` | Coverage thresholds lowered, `--passWithNoTests` added, bail/retries raised, test globs narrowed | warning |

**Requirements:**
- Use the repo's one canonical test-path helper. `tests/test-path-canonical.test.js` forbids substring checks.
- Control pairs for every rule, in `tests/fake-fix-test-integrity.test.js`. Fixtures cover JS/TS (jest, vitest, node:test), Python, Go and Rust.
- Precision corpus: `node scripts/real-world-precision.js`, every repo at or under its ceiling, with numbers before and after. These are diff rules, so state how a full scan behaves.
- Run `node scripts/determinism-check.js`.
- Each finding carries a short, actionable message. The D.3 Stop gate shows it verbatim.

---

## GT-3.12 part 1: scan budget on paid scans and the v1 API, with an honest "partial"

**Branch:** `fix/gt-3.12-budget-paid-and-v1` (no work yet; create the branch from main).

**Background.** `runFullEngine` passes `budgetMs` to the engine only when `enforceBudget === true`. Today only the queue worker's repo-host job sets it. Surfaces that render a cut-short run honestly:
- `website/app/lib/gate-verdict.js` (`partialSentence`, `budgetCutOf`; the sentence comes from `src/core/gate-status.js` `budgetVerdictSentence`);
- `github-callback.js`;
- `gluecron-callback.js`.

Reuse that one sentence.

**Task:**
1. **`/api/scan/run` (paid).**
   - Carry `engineMeta.gateStatus`, `deferred` and `budget` into the response, the stored result, and every consumer. That includes the scan page: a cut-short run must never show "all passed" or a grade.
   - Fix the telemetry line that records `PASSED` / `BLOCKED` from the issue count.
   - Then set `enforceBudget: true`.
2. **`GET /api/v1/scans/:id`.**
   - Add the cut state in a backwards-compatible way, e.g. `partial: {status, ran, intended, deferred, seconds, sentence} | null` and `checked: 'full' | 'partial' | 'not_checked'`.
   - Then set `enforceBudget: true` in `runApiHostJob`.
   - Update the comments that say the api-host job is not time-boxed.
   - Document the field wherever v1 is documented (Sync Rule).
3. **Leave alone** `/api/scan/preview`, the playground and `/api/v1/scan` (part 2).
4. **Tests:** a control pair per surface. Update `tests/scan-engine-dispatch.test.js` and `tests/scan-worker-tick.test.js`, which pin which callers set the flag.

---

## GT-P.4a: CLAUDE.md as a short current-truth rulebook

**Branch:** `docs/gt-p4a-rulebook` (no work yet; create the branch from main).

**Goal:** CLAUDE.md under about 450 lines, down from 914, never at the cost of a rule.

**Must keep, with meaning intact:**
- PROTECTED PLATFORMS and the integrations/ rules (Forbidden #21–23);
- the Forbidden List;
- the Boss Rule (all 9 items);
- the Sync Rule;
- the gate rules;
- the deployment doctrine facts;
- pricing, including D-AL's free-for-public-repos line once GT-D.7 lands;
- the domain rule;
- the usage doctrine;
- the session protocol;
- Craig's quoted words.

**Move, never delete.** Per-version changelog prose and dated narrative go to `docs/HISTORY.md` under a dated "moved from CLAUDE.md on <date>" heading.

**Tests:** about 26 tests read CLAUDE.md. Find them with `grep -l "CLAUDE.md" tests/*.test.js tests/heavy/*.test.js scripts/ops/*.js`. List what each one pins before editing, and never weaken a test.

**Retired names:**
- Fix the KNOWN_RETIRED hits in CLAUDE.md: "Crontech", "Crontech.ai", and the retired Vapron repository URL.
- Extend `tests/retired-names.test.js` coverage to `docs/DOCTRINE.md`, `docs/ENGINEERING_STANDARD.md` and `.claude/agents/*.md`.

**Agents:** `.claude/agents/*.md` stop saying `gh` and match the merge contract. Do not change their `model:` values; flag the "name current models" question to Craig instead.

**Run:** docs-audit, doc-impact and session-end-docs.
