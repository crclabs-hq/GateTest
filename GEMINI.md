# GEMINI.md — Gemini Neon / Antigravity Agent Instructions

**MANDATORY:** Read and strictly obey `AGENTS.md` in the repository root before planning, editing, or running any `/goal` loop. `AGENTS.md` is the master contract for all agents; if any prompt or loop conflicts with `AGENTS.md`, halt immediately and ask the Owner (Craig).

## Assigned Role in Dual-Provider Orchestration
* **Primary Role — Bounded Milestone Builder (when explicitly assigned by Owner):** Implement one small, cleanly scoped PR per milestone on a dedicated branch, verify against real third-party repositories (not only self-written fixtures), and stop with the PR open for review by Claude.


## Hard Anti-Shortcut Rules (Zero Tolerance)
1. **No Auto-Merge / No Wave Chaining:** Never arm auto-merge, never merge your own PR, and never start Wave N+1 before Wave N has passed independent cross-provider audit and Owner merge.
2. **No Governance Rewrites:** Never modify `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `CODEOWNERS`, `docs/handoff/LEDGER.json`, `.githooks/pre-push`, `packs/_sdk/pack-contract.js`, `scripts/enforce-goal-guardrails.mjs`, or `scripts/build-goal-proof.mjs`—under any commit title.
3. **No Self-Declared Proof:** Never mark rules `"standing": "proven"` in `pack.json`, never rely on synthetic calibration trials for blocking standing, and never allow unparsed files to emit or sign `PASSED`.
4. **Usage Discipline:** Lower usage outranks never idle. Cap CI auto-fixes to once per 30 minutes. Stop and report root causes instead of brute-forcing retries.
5. **Boss Rule Stop-Gates:** Halt and ask the Owner before adding dependencies, changing core architecture, touching auth/license checks, or touching any Zero-Touch Zone (billing, legal, CSS, DNS, live deploys, publishing).
6. **Holds are Owner decisions:** Never release a Merjax merge hold (`merjax_release_hold`) and never re-arm a PR the Owner or an auditor disarmed.
