# Phase 2 & Phase 3 Exit Gate Status

**Status:** CLEARED on `main` (canonical rollup verified in `artifacts/goal-proof.json`)
**Governance Note:** `docs/MASTER_BUILD_PLAN.md` is locked inside `IMMUTABLE_FILES` (`scripts/enforce-goal-guardrails.mjs`). This operational status ledger tracks Phase 2/3 gate clearance and Phase 4 pack gating without mutating immutable governance contracts.

## Locked Phase 2 Exit Thresholds (Enforced Fail-Closed in CI)

Every PR and merge-train run executes `scripts/build-goal-proof.mjs` followed by `scripts/enforce-goal-guardrails.mjs --mode=ci` (with `--no-proof` forbidden) inside the `sovereign-oracles` CI lane:

| Gap | Gate | Locked Floor / Ceiling | Verified Measurement | Status |
|---|---|---|---|---|
| **Gap A** | Multi-Ecosystem CVE Recall (`G10:CVE-RECALL`) | `train >= 50%`, blind `holdout >= 40%`, `wordpress >= 40%`, `npm >= 40%`, `staleFp = 0`, `regressionNoise = 0`, `crashes = 0` | `train = 8/15 (53.3%)`, `holdout = 2/5 (40.0%)`, `wordpress = 6/10 (60.0%)`, `npm = 4/10 (40.0%)`, `staleFp = 0`, `regressionNoise = 0`, `crashes = 0` | **CLEARED** |
| **Gap B** | Unified `--sovereign` CLI Non-Vacuous Precision (`G10:DEAF-SCANNER`, `G10:PRECISION-GATE`) | `blockingTotal >= 5`, `truePositives >= 5`, `falsePositiveRate < 5.0%`, `deafScannerDetected = false` | `blockingTotal = 12`, `truePositives = 12`, `falsePositives = 0`, `fpRate = 0.00%`, `deafScannerDetected = false`, `cliParity = true` | **CLEARED** |
| **Gap C** | Canonical Proof Rollup & CI Guardrails (`G3:EXTERNAL-ORACLE`, `G13:PROOF-ARTIFACT`) | 5 SHA-256 verified source artifacts, all external oracles exit 0, `--mode=ci` with zero `--no-proof` bypass | 5/5 source artifacts verified, 7/7 external oracles exit 0, 15/15 guardrails `PASSED` | **CLEARED** |

## Phase 3 Gate Clearance Summary

- **M3.1 Sovereign Air-Gapped Appliance Bundle:** Offline Docker + systemd installer syntax and turnkey 100k sovereign demo verified in CI (`sovereign-oracles` lane).
- **M3.2 Developer Surfaces & Progressive-Disclosure Reporting:** `gatetest-lsp` 10k-line diagnostic probe passes under 2000 ms (`130 ms` measured); SARIF 2.1.0, CycloneDX 1.6 SBOM/AIBOM, and Ed25519 DSSE `in-toto` attestations verified with zero-mock external oracles.
- **M3.3 Calibration & Unseen-Repo Pilot:** 20/20 sovereign AST/CFG provers meet `>= 0.95` lower bound (`tp=1600, fp=0, tn=1600, fn=0`); 8 unseen repositories (`4,544` files) scanned with `0` crashes and `0` clean-control false positives.

## Phase 4 Pack Release Gate & Wave B Freeze

- **Wave A Packs (`ai-app-rescue`, `wordpress-agency`, `tech-dd-license`):** Unblocked once this canonical proof and mandatory CI gate land on `main` (`phase2Gates.allPassed === true`). Every pack must satisfy `packs/_sdk/pack-contract.js` (`G15:PACK-CONTRACT`).
- **Wave B Regulatory Packs (`mcp-security`, `eu-cra`, `eu-ai-act`):** **FROZEN** by `G15:PACK-CONTRACT` (`phase2Gates.waveAPacksVerified === false`). Wave B packs may not be added under `packs/` until all Wave A packs ship, pass real-world testing, and verify under canonical proof.
