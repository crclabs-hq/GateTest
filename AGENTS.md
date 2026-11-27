# AGENTS.md — GateTest $100k Sovereign Enterprise Appliance Instructions

This repository is **GateTest** (`ccantynz/gatetest`), a **$100,000 agency-grade Sovereign Enterprise Verification Appliance**. Every autonomous AI coding agent and human contributor MUST follow these rules without exception.

## Mandatory Reading Before Editing

1. [`CLAUDE.md`](./CLAUDE.md) — single source of truth for GateTest rules, Boss Rule gates, sync surfaces, and zero-trust security invariants.
2. [`docs/DOCTRINE.md`](./docs/DOCTRINE.md) — sixteen engineering principles, each backed by the defect that proved it.
3. [`docs/ENGINEERING_STANDARD.md`](./docs/ENGINEERING_STANDARD.md) — PR evidence contract, root-cause discipline, and 10-year architecture standard.
4. [`docs/NO-SLOP-RULES.md`](./docs/NO-SLOP-RULES.md) — banned unfinished-work markers, empty catches, and escape hatches enforced on every diff.
5. [`docs/handoff/LEDGER.json`](./docs/handoff/LEDGER.json) — active merge contract (`mergeContract`) and queued next actions.

## Non-Negotiable $100k Agency Invariants

### 1. Sole Advanced Gemini 4 Neon Execution & Long-Horizon Multi-Wave Goals
- **Sole execution engine:** All autonomous engineering across GateTest and the estate runs solely on the advanced Antigravity (`agy`) Gemini 4 Neon subscription setup (`gemini-4-neon-high` primary / `gemini-4-neon-medium` fast tier), with **zero static third-party cloud LLM API keys during pre-revenue build-out**.
- **Long-horizon autonomous `/goal` runs:** Plan a 4-to-8-wave dependency DAG up front ranked strictly by enterprise impact (security/isolation -> uptime/rollback/DR -> core sovereign customer wedge -> automated detectors/ratchets -> UX craft). Never run stop-start micro-turns when safe, high-impact engineering remains queued.
- **Aggressive parallelism & full ownership:** Spawn parallel zero-overlap subagents in isolated git worktrees (no fixed agent cap; Craig 2026-10-27) whenever independent slices exist, carrying every slice end to end: design -> code -> real verification -> PR -> CI green -> auto-merge -> worktree pruned.
- **Zero waiting PRs:** Never leave waiting/ready-to-merge PRs unprocessed. Merge green/clean PRs, root-cause fix blockers and arm auto-merge, or close superseded PRs with exact proof on `main`.
- **Hard Boss Rule stop gates ONLY:** Pricing/billing/Stripe, DNS/domain cutovers (`gatetest.io`), live production deploys/restarts, brand/legal copy, new recurring spend, or pushing directly to `main`.

### 2. Zero-Spend CI Hyper-Efficiency & Cohesive PR Sizing
- **Cohesive vertical-slice PRs:** Target `150–600` LOC per subsystem. Keep lockfile, schema, and shared-hub edits in dedicated PRs so affected-test selection stays `<25%`. Coalesce agent pushes to **1 verified push per slice**.
- **Merjax merge-gate hyper-efficiency:** Keep `.gluecron/workflows/ci.yml` (`CI — merge gate`) 100% pure (`reuse-results: true`), opted into `speculative: true`, free of any top-level `concurrency:` group (so Parallel Prefix Speculation and Stacked Batches stay unlocked with `merge_train_batch_max = 6–8`), backed by the workspace-local `.gatetest/npm-cache` cache, and gated by a fast-fail static lane step (`tsc`, `lint`, `modules-load`, `secrets`, `sovereign-oracles`) ahead of Chromium and heavy test/PostgreSQL lanes. <!-- retired-ok: .gluecron/workflows is the compatibility directory name -->
- **One job, one runner seat:** Keep the merge gate as a single job using `scripts/ci/run-lanes.js` so concurrent lanes maximize single-seat throughput without consuming extra runner seats.

### 3. Sovereign Zero-Egress Verification & Four-State Honesty
- **Deterministic AST/CFG over regex sprawl:** New security/core rules MUST use shared AST/CFG parsers (`src/core/parse-index.js`, `src/core/cfg-taint.js`). `LEGACY_REGEX_SECURITY_MODULES` ratchets strictly downward.
- **Strict four-state honesty & `<5%` FP ceiling:** Every verdict is strictly `PASSED`, `BLOCKED` (proven standing or runtime-confirmed only), `ADVISORY`, or `NOT CHECKED`. Never fake a green pass when a check did not run.
- **Control pairs & downward-only ratchets:** Every rule fix ships with a positive firing case and a quiet idiomatic control beside it. Never weaken a test, add `continue-on-error: true`, add `|| true` in shell/workflow gates, or add broad lint/type ignores.
- **Vendor-neutral public copy & zero-trust isolation:** Customer-visible surfaces never name AI vendors or models (`tests/public-copy-vendor-neutral.test.js`); zero secrets in logs, traces, or git; zero retired names in living docs (`tests/retired-names.test.js`).

### 4. Real-Target Proof & Required Foreground Gates
- Never claim readiness from mocks or reading code. Run real verification in the foreground with explicit timeouts and report exact pass/fail counts:
  - `GATETEST_NO_TELEMETRY=1 node bin/gatetest.js --module noSlop --since origin/main`
  - `node scripts/ops/doc-impact.js --base origin/main`
  - `node scripts/enforce-goal-guardrails.mjs --mode=local --no-proof --base=origin/main` (full proof via `scripts/build-goal-proof.mjs` + `--mode=ci` in CI)
  - `node scripts/run-tests.js --timeout 60000 <affected tests/*.test.js>` (never bare `node --test`)
  - `npm run lint` and (when touching `website/`) `cd website && npx tsc --noEmit -p . && npm run build`
  - `GATETEST_NO_TELEMETRY=1 node bin/gatetest.js --suite quick --parallel` (after final edit)
