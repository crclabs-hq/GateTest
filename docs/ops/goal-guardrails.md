# GateTest Sovereign `/goal` Guardrails & External Oracles

Every autonomous `/goal` wave and sovereign PR must satisfy all 14 fail-closed guardrails enforced by `scripts/enforce-goal-guardrails.mjs` and verified by external zero-mock probes in `scripts/adversarial-verify.sh` + `scripts/adversarial-probes.mjs`.

## The 14 Fail-Closed Guardrails

| ID | Rule | Enforced Condition |
| --- | --- | --- |
| `G1:ZERO-TOUCH` | Human-gated zones | Blocks edits to Stripe/billing, pricing, legal, website CSS, `infra/`, `scripts/deploy/`, or `.env.production*`. |
| `G2:SELF-SUFFICIENT` | Zero SaaS sprawl | Blocks adding external telemetry/SaaS SDKs (e.g. Sentry, Datadog, PostHog, Segment) to `package.json`. |
| `G3:EXTERNAL-ORACLE` | Real tool verification | Requires non-empty `externalOracles[]` with `exitCode === 0`, numeric `durationMs`, real commands, and `metrics`. |
| `G4:IMMUTABLE` | Governance lock | Blocks modifying `CODEOWNERS`, `.githooks/pre-push`, guardrail/oracle scripts, this doc, `eslint.config.mjs`, or adding `it.skip`/`eslint-disable`/`@ts-ignore`. |
| `G5:NO-REGEX-SECURITY` | AST/CFG provers only | Blocks new regex-only security modules under `src/modules/` or `src/core/` without shared AST/CFG parsers. |
| `G6:RULE-STANDING` | `<5%` FP floor | Blocks promoting rules in `website/app/data/rule-standing.json` to `proven` unless `n >= 20`, `lowerBound >= 0.95`, `controlPair === true`, and `fp / n <= 0.05`. |
| `G7:SUBTRACTION` | Anti-accretion | When `--require-subtraction` is set, requires at least one deleted line in the diff. |
| `G8:FAIL-CLOSED` | Zero error swallowing | Blocks `continue-on-error: true`, shell `|| true` / `set +e`, empty `catch {}`, and env bypasses. |
| `G9:ISOLATED-SCOPE` | Atomic PR scope | Caps top-level domain spread and blocks scratch/temp artifacts (`.DS_Store`, `*.bak`, `apply-*.js`). |
| `G10:PRECISION-GATE` | Control pairs | Requires `tests/` coverage when adding a new `src/modules/*.js` file and blocks lowering standing floors. |
| `G11:PR-SIZE` | Reviewable diffs | Enforces `<= 500` lines per changed non-JSON file, `<= 40` files, and `<= 2500` added lines. |
| `G12:GIT-HYGIENE` | Clean history | Blocks local work on `main`, conflict markers, tracked `.env` / `node_modules`, and hardcoded secret literals. |
| `G13:PROOF-ARTIFACT` | Commit-bound proof | Requires a valid JSON proof file whose `commitSha` equals `HEAD`, valid `generatedAt`, and `allPassed === true`. |
| `G14:CLEAN-CODE` | Production finish | Blocks `debugger;`, unsanctioned unfinished markers, and retired host/vendor names without `retired-ok`. |

## Machine-Readable Proof Artifact (`artifacts/goal-proof.json`)

Generate a commit-bound proof artifact with zero mocks:

```bash
scripts/adversarial-verify.sh --out artifacts/goal-proof.json
node scripts/enforce-goal-guardrails.mjs --mode=local --proof=artifacts/goal-proof.json
```

Required JSON schema:

```json
{
  "commitSha": "<40-char git rev-parse HEAD>",
  "generatedAt": "<ISO-8601 UTC timestamp>",
  "externalOracles": [
    { "tool": "adversarial-probe:crypto", "command": "...", "exitCode": 0, "durationMs": 42, "metrics": {} }
  ],
  "allPassed": true
}
```

## Local Hook Activation & Exit Requirement

Activate the repository pre-push hook after governance PRs land:

```bash
git config core.hooksPath .githooks
```

Exit requirement for any autonomous `/goal` run:
1. `scripts/adversarial-verify.sh` exits `0` and writes a matching proof artifact for `HEAD`.
2. `node scripts/enforce-goal-guardrails.mjs --mode=local --proof=artifacts/goal-proof.json` exits `0` with all 14 guardrails `PASSED`.
3. Changes ship via a feature branch and Merjax auto-merge — never pushed directly to `main`.
