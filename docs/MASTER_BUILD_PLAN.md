> **SUPERSEDED 2026-12-10** by `docs/plans/build-plan.json` (the one plan) and `docs/plans/launch-path.json` (its order; prose in `docs/plans/LAUNCH-PATH.md`). This file is kept as history. Verdicts below were read from code against main 423f54369; each unfinished milestone maps to the GT row that now owns it.

# GateTest Master Build Plan

**Status:** Active Execution Contract  
**Scope:** Core Engine Lockdown (Phases 1–3) → Modular Revenue Packs (Phase 4) → Commercial Activation (Phase 5)  
**Architecture Rule:** One deterministic, zero-egress compiler core (`gatetest-core`) powering thin, strictly bounded plugin packs (`packs/`). Zero third-party SaaS, proxy, or cloud dependencies.

---

## 0. Non-Negotiable Operating Contract

1. **Sequential Gate Discipline:** Never begin Phase `N+1` until every hard exit gate in Phase `N` passes with machine-readable proof in `artifacts/goal-proof.json`.
2. **Governance Lock:** Every autonomous `/goal` session MUST obey `docs/ops/goal-guardrails.md` and exit 0 on `npm run guardrails:local` before opening or updating a PR.
3. **Zero-Touch Zones:** Autonomous sessions may never modify Stripe, billing, pricing, DNS, `website/app/legal/`, `website/**/*.css`, live production deploys, or live secrets.
4. **Defensive Scope Boundary:** GateTest is strictly a defensive static analysis, software supply-chain, reachability, and compliance verification platform. Never add automated offensive exploit or PoC attack generators targeting third-party software.
5. **Three-State Honesty:** Every check emits `PASSED`, `BLOCKED`, or `NOT CHECKED` (`ADVISORY` for unproven rules). Unproven rules may never block by default.

### Standard CLI Invocation Format
Launch every milestone with this exact 2-line command:

```text
/goal Execute milestone [M#.#] from docs/MASTER_BUILD_PLAN.md under docs/ops/goal-guardrails.md.
Stop immediately once [M#.#] passes all exit criteria, writes artifacts/goal-proof.json, and exits 0 on npm run guardrails:local.
```

---

## Phase 1: Lock Production, Governance & Subtraction (Week 1)

**Objective:** Close live exposure, enforce server-side guardrails, eliminate legacy regex sprawl, and establish a clean baseline.

### M1.1 — Production Security Verification & Host Hygiene *(Human-Executed)*
* **Scope:** Manual verification of Phase A patches and live Vultr production VPS.
* **Tasks:**
  1. Confirm legacy compromised VPS instances `158` and `161` are destroyed and zero pre-teardown API tokens, DB passwords, Stripe keys, runner tokens, or SSH keys remain active. Close resolved entries in `docs/ops/blocking-on-craig.json`.
  2. Manually verify Phase A commits via `curl` against staging/production:
     * `/api/scan/guidance` rejects unauthenticated requests (`401`).
     * `/api/scan/nuclear` performs zero outbound TCP port probes.
     * `website/proxy.ts` preserves CSP and auth redirects when prefetch headers are set.
     * Sentry config excludes `includeLocalVariables`.
     * Customer session tokens are revocable and cannot access `/admin`.
  3. Deploy patched `main` with `GATETEST_SALES_PAUSED=true`.
* **Exit Gate:** All 5 `curl`/config checks pass live; sales remain paused until Phase 5.

### M1.2 — Governance & Anti-Sprawl Lock
* **Target Files:** `CODEOWNERS`, `.githooks/pre-push`, `scripts/enforce-goal-guardrails.mjs`, `docs/ops/goal-guardrails.md`, `package.json`, CI workflow.
* **Tasks:**
  1. Commit `CODEOWNERS`, `.githooks/pre-push`, and `scripts/enforce-goal-guardrails.mjs` (including `CODEOWNERS` and `.githooks/pre-push` inside `IMMUTABLE_FILES`).
  2. Wire `npm run guardrails:local`, `npm run guardrails:ci`, and `prepare` (`git config core.hooksPath .githooks`) in `package.json`.
  3. Require `goal-guardrails` as a mandatory check on the Merjax merge train for `main`.
* **Exit Gate:** A dry-run test branch modifying a zero-touch file or adding a regex security module is blocked locally by `.githooks/pre-push` and remotely by `guardrails:ci`.

### M1.3 — 125-Module Accounting & Strict Rule Standing
* **Target Files:** `src/modules/**`, `src/core/parser-architecture-ratchet.js`, `website/app/data/rule-standing.json`, CLI/MCP default runners.
* **Tasks:**
  1. Classify every file in `src/modules/` into:
     * **Keep (AST/CFG or valid structural/lockfile prover)**
     * **Demote (Advisory / `NOT CHECKED` only)**
     * **Delete (Duplicate or shallow regex sprawl)**
  2. Delete dead/duplicate regex modules and expand `src/core/parser-architecture-ratchet.js` so zero unmonitored regex security modules can emit `BLOCKED`.
  3. Enforce `website/app/data/rule-standing.json` ON by default across CLI, CI, and MCP: any rule not marked `proven` emits `ADVISORY` or `NOT CHECKED`, never `BLOCKED`.
* **Exit Gate:** Net negative LOC; 0 unproven rules capable of emitting `BLOCKED`; Merjax CI 100% green.

### M1.4 — Website De-Bloat & Local Workspace Hygiene
* **Target Files:** `website/**` (excluding CSS and `website/app/legal/`), local git worktrees.
* **Tasks:**
  1. Remove dead draft pages, unused experimental routes, duplicate UI systems, and redundant admin consoles in `website/` while preserving active routes and Phase A security fixes. Target >= 50% LOC reduction (moving from ~190k LOC toward < 40k LOC).
  2. Audit and prune orphaned git worktrees and stale `scratchpad/` checkouts after confirming zero uncommitted unique work remains.
  3. Fix CI runner oversubscription (cap concurrent lanes to physical cores; bake Chromium into runner image to eliminate HTTP 413 cache failures).
* **Exit Gate:** `website/` reduced by >= 50% LOC; `git worktree list` shows 1 clean tree; local `bin/gatetest.js --suite quick --parallel` returns `PASSED` (no longer `NOT CHECKED`); CI build passes cleanly.

---

## Phase 2: Core Engine Precision & Defensive WordPress AST Powerhouse (Weeks 2–3)

**Objective:** Prove external standards compliance, real-world sub-5% false positives, multi-threaded speed, and production-grade PHP/WordPress static analysis.

### M2.1 — External Standards & Boundary Verification
* **Target Files:** `scripts/adversarial-verify.sh`, `scripts/adversarial-probes.mjs`, `src/core/aibom-cyclonedx.js`, `src/core/merge-attestation.js`, `src/core/target-ownership-guard.js`, `integrations/**`.
* **Tasks:**
  1. Run `scripts/adversarial-verify.sh` against clean `main` and fix every root-cause failure without weakening checks:
     * Pass official `cyclonedx validate --input-version v1_6 --fail-on-errors` on generated SBOM/AIBOM artifacts.
     * Verify `merge-attestation.js` emits standard DSSE envelopes wrapping `in-toto` Statement v1 with valid Ed25519 PAE signatures and rejects 1-byte tampering.
     * Verify `target-ownership-guard.js` enforces single-lookup DNS IP pinning (preventing DNS rebinding TOCTOU), blocks all 18 SSRF/CIDR/IP-encoding/redirect payloads, and contains zero `process.env` bypasses.
     * Pass `actionlint` and fail-closed checks (zero `continue-on-error: true`, `allow_failure: true`, or mutable `@vX` tags) across GitHub, GitLab, and Forgejo CI templates.
* **Exit Gate:** 100% pass across all external CLI and cryptographic probes; `artifacts/wave1-3-external-proof.json` written.

### M2.2 — Multi-Threaded Core, Content-Hash Caching & SARIF 2.1.0
* **Target Files:** `src/core/scanner.js`, `src/core/worker-pool.js`, `src/core/cache.js`, `src/core/sarif-exporter.js`, `bin/gatetest.js`.
* **Tasks:**
  1. Replace single-threaded `Promise.all` over synchronous `readFileSync` modules with real `worker_threads` parallel parsing and SHA-256 content-hash incremental caching.
  2. Emit schema-valid **SARIF 2.1.0** (`--format=sarif,json,pretty`) with exact `file:line`, CWE IDs, taint code-flows, and three-state verdicts.
  3. Validate SARIF output externally against the official OASIS SARIF 2.1.0 JSON schema.
* **Exit Gate:** Incremental re-scan of a 50k-LOC repo completes in < 5 seconds; full cold scan under 60 seconds; external SARIF 2.1.0 schema validator exits 0.

### M2.3 — Defensive PHP/WordPress AST/CFG Suite
* **Target Files:** `src/core/ast-php-lexer.js`, `src/core/ast-php.js`, `src/core/wp-diff-auditor.js`.
* **Tasks:**
  1. Harden `ast-php.js` across 5 core static WordPress provers (zero regex fallbacks):
     * **Auth & Nonce Prover:** State-changing `wp_ajax_*`, `wp_ajax_nopriv_*`, and admin handlers missing `check_ajax_referer()` / `wp_verify_nonce()` and `current_user_can()`.
     * **REST Permission Prover:** `register_rest_route()` missing capability checks or using `'permission_callback' => '__return_true'` on mutating endpoints.
     * **Multi-Line `$wpdb` Taint Prover:** User input reaching `$wpdb->query()` / `get_results()` without `$wpdb->prepare()` or strict numeric casts (`absint`/`intval`).
     * **Escaping & Upload Hygiene:** Unescaped echoes missing `esc_html`/`esc_attr`/`wp_kses`, unsafe file paths, and unvalidated uploads.
     * **Update-Diff Supply-Chain Auditor (`N-1` vs `N`):** Statically diff two plugin versions to flag newly added obfuscated code, unexpected outbound HTTP hooks, or removed capability/nonce guards.
  2. Torture-test against real stable `woocommerce`, `contact-form-7`, and `classic-editor` archives plus a 1 MB pathological PHP 8.4 fixture (property hooks, asymmetric visibility, heredocs/nowdocs).
* **Exit Gate:** 0 crashes across all 3 real WordPress plugins; 1 MB pathological PHP parse < 2000 ms; 0 false positives on hardened negative controls.

### M2.4 — Static Public CVE Patch-Diff Harvester & Holdout Precision Gate
* **Target Files:** `scripts/cve-diff-harvester.mjs`, `reliability-corpus/golden/train/**`, `reliability-corpus/golden/holdout/**`.
* **Tasks:**
  1. Build the static CVE patch-diff harvester (`--ecosystem=wordpress,npm`, traversal-safe extraction, zero script execution) fetching pre-patch (`N-1`) and post-patch (`N`) source pairs for >= 10 disclosed WordPress CVEs and >= 10 disclosed npm CVEs.
  2. Partition minimized (< 150 lines) fixtures deterministically into 80% `train/` and 20% `holdout/`, supporting 100% offline replay (`--offline-replay`).
  3. Run initial refinement against `train/` only and measure real-world blocking precision across `holdout/` and `reliability-corpus/verdicts/estate-a`.
* **Exit Gate:** Blocking false-positive / non-actionable rate strictly `< 5.0%` on both `estate-a` (down from 94.1%) and `holdout/`; `--offline-replay` runs in < 10 seconds with 0 crashes.

---

## Phase 3: Zero-Cloud Product Packaging & Blinded Benchmark (Week 4)

**Objective:** Package one offline appliance, responsive IDE/CI surfaces, and a public reproducible competitor bake-off so technical buyers can verify GateTest independently.

### M3.1 — Sovereign Air-Gapped Appliance Bundle
* **Target Files:** `infra/appliance/Dockerfile`, `infra/appliance/install.sh`, `infra/appliance/systemd/**`, `src/core/sovereign-appliance.js`.
* **Tasks:**
  1. Package scanner worker pool, 24-tool MCP server, CycloneDX 1.6 SBOM/AIBOM generator, DSSE attestation signer, and lean single-tenant local console into one deterministic offline Docker + systemd bundle.
  2. Verify clean installation and full scan on a fresh Linux host/container under `--network=none --read-only --tmpfs /tmp:rw,noexec,nosuid`.
* **Exit Gate:** Clean offline boot and scan exit 0 in < 15 minutes with zero outbound network traffic.

### M3.2 — Developer Surfaces & Progressive-Disclosure Reporting
* **Target Files:** `src/core/lsp-server.js`, `bin/gatetest-lsp.js`, `integrations/vscode/**`, `src/core/report-renderer.js`.
* **Tasks:**
  1. Verify `gatetest-lsp` stdio handshake + 10k-line incremental diagnostics in < 2000 ms and live-test `integrations/vscode/` inside VS Code / Cursor on a 50k-LOC repository.
  2. Implement dual-audience progressive-disclosure rendering from one canonical JSON output:
     * **Plain-English View:** `SAFE` / `BLOCKED` / `NOT CHECKED`, business impact, and copy-paste remediation diff.
     * **Engineer / Auditor View:** Cross-file AST/CFG taint chain, missing guards, SCA reachability call path, CycloneDX ref, and DSSE verification command.
* **Exit Gate:** Real VS Code/Cursor diagnostic latency < 2s; Markdown, HTML, JSON, and SARIF outputs render cleanly from one scan artifact.

### M3.3 — Blinded Head-to-Head Competitor Bake-Off
* **Target Files:** `benchmarks/bakeoff-runner.mjs`, `benchmarks/README.md`, `artifacts/bakeoff-scoreboard.json`.
* **Tasks:**
  1. Build a reproducible benchmark runner executing GateTest, Opengrep / Semgrep CE, Bandit, and gosec side-by-side on OWASP Benchmark subsets and 5 untouched open-source JS/TS, Python, Go, and PHP repos.
  2. Score true-positive recall, blocking false-positive rate, scan wall-clock time, and explicit coverage honesty (`NOT CHECKED`).
* **Exit Gate:** Reproducible scoreboard published showing GateTest `< 5.0%` blocking false-positive rate and clear differentiation on cross-file taint, PHP/WordPress coverage, and zero-egress execution.

---

## Phase 4: Modular Plugin-Pack Architecture (Weeks 5–16)

**Objective:** Monetize multiple high-margin markets without ever recreating codebase sprawl.

### 4.1 — The Anti-Sprawl Pack Contract (`packs/<pack-id>/`)

Every vertical product or compliance offering MUST be implemented as a thin plugin pack consuming `gatetest-core` primitives. Core engine code never imports from `packs/`.

```text
packs/
  _sdk/
    pack-contract.js        # Strict JSON schema validator & CoreContext interface
  ai-app-rescue/            # M4.1
  wordpress-agency/         # M4.2
  tech-dd-license/          # M4.3
  mcp-security/             # M4.4
  eu-cra/                   # M4.5
  eu-ai-act/                # M4.6
```

**Hard Pack Constraints (Enforced by `scripts/enforce-goal-guardrails.mjs`):**
1. **LOC Ceiling:** Maximum **1,500 LOC** per pack (excluding static JSON policy/license catalogs and test fixtures). If a pack needs deeper language parsing, that capability belongs in `src/core/` once for all packs.
2. **Zero Parser Duplication:** Packs may never implement custom lexers, regex security scanners, or parallel file walkers. They register declarative rule profiles, `invariant-sdk.js` policies, and report formatters against `CoreContext`.
3. **Standard Manifest (`packs/<pack-id>/pack.json`):** Declares `id`, `version`, `requiredCoreParsers`, `rules`, `reportTemplates`, and `standingThreshold` (`>= 0.95` precision for blocking rules).
4. **Unified CLI Entry:** Every pack runs through one command:
   ```bash
   gatetest audit <target-dir> --profile=<pack-id> --format=md,sarif,json --attest
   ```

---

### Wave A — Fast-Cash Packs (Weeks 5–6)

#### M4.1 — `packs/ai-app-rescue` ("Vibe-Coded" AI-App Rescue Audit)
* **Target Market:** Founders shipping Cursor/Lovable/Bolt/Replit/v0 apps ($199–$1,490 rapid audits; $2k–$5k deep audits).
* **Pack Scope (<= 1,000 LOC):**
  * Curated policy bundle over core JS/TS/PHP/SQL provers targeting Next.js, Express, Supabase, Firebase, and Prisma patterns: missing auth middleware on API routes, disabled/permissive Row-Level Security (RLS) migrations, exposed service-role keys, client-trusted user IDs, and unprepared SQL queries.
  * Plain-English founder report ranked by severity with copy-paste patch diffs and a clean "Pre-Launch Readiness" scorecard.
* **Exit Gate:** 100% catch rate on a 10-case vulnerable Next.js/Supabase fixture, 0 false positives on hardened controls, `< 1,000 LOC`.

#### M4.2 — `packs/wordpress-agency` (WordPress Plugin & Agency Pre-Deploy Gate)
* **Target Market:** Commercial plugin developers ($300–$1,000 per release audit) and WordPress agencies ($250–$1,000/mo fleet retainers).
* **Pack Scope (<= 1,200 LOC):**
  * Wires all 5 defensive `ast-php.js` provers + `wp-diff-auditor.js` (`N-1` vs. `N` plugin update diffing) + Composer/vendor SCA reachability.
  * Multi-site fleet summary table (`Safe to Update` / `Review Required` / `Blocked`) plus developer patch diffs.
* **Exit Gate:** Clean fleet audit across 5 real WordPress plugins + synthetic `N-1`/`N` backdoor-diff fixture with 0 crashes and `< 5%` false positives.

#### M4.3 — `packs/tech-dd-license` (M&A Tech DD & Transitive License Contamination)
* **Target Market:** Startups pre-fundraise, M&A boutiques, PE/VC firms ($5k–$25k per deal; $25k–$60k/yr firm license).
* **Pack Scope (<= 1,200 LOC):**
  * Transitive lockfile license graph built on `aibom-cyclonedx.js` flagging strong copyleft (`AGPL`/`GPL`), missing, and incompatible licenses across npm, PyPI, Go, Rust, and Composer.
  * Executive Data-Room Dossier combining critical AST vulnerabilities, reachable CVEs, secret-leak git history summary, AI-dependency footprint, and estimated remediation hours.
* **Exit Gate:** Runs 100% offline inside a clean data-room container; detects transitive AGPL dependency 3 hops deep; exports CycloneDX 1.6 SBOM with valid SPDX license expressions passing `cyclonedx validate`.

---

### Wave B — Midsize & Regulatory Enterprise Packs (Months 2–4, Post-Wave A Revenue)

#### M4.4 — `packs/mcp-security` (MCP Server & IDE Extension Supply-Chain Guard)
* **Target Market:** Engineering orgs deploying coding agents and internal MCP servers ($400–$2,000/mo; $5k–$15k setup).
* **Pack Scope (<= 1,200 LOC):**
  * Static OAuth 2.1 / PKCE / audience-token & over-broad tool-permission auditor for MCP server implementations.
  * Deterministic SHA-256 **tool-schema & description pinning** (`mcp-lock.json`) detecting post-approval "rug pull" prompt/tool mutations in CI.
  * Integrates `src/core/ide-extension-audit.js` for pre-install VSIX provenance auditing.
* **Exit Gate:** Detects mutated MCP tool descriptions and missing auth scopes on fixture servers with 0 false positives on pinned clean manifests.

#### M4.5 — `packs/eu-cra` (EU Cyber Resilience Act Readiness & SBOM Pack)
* **Target Market:** European & global software/IoT vendors preparing for CRA reporting and 2027 CE obligations ($15k–$50k/yr + setup).
* **Pack Scope (<= 1,500 LOC):**
  * Release-level CycloneDX 1.6 SBOM + symbol-level SCA reachability VEX (Vulnerability Exploitability eXchange) statement proving zero known reachable exploitable vulnerabilities at release.
  * DSSE Ed25519 signed Technical Documentation Annex evidence bundle mapping repo controls to CRA essential security requirements.
* **Exit Gate:** Exported SBOM + VEX passes `cyclonedx validate --input-version v1_6`; DSSE signature verifies independently offline.

#### M4.6 — `packs/eu-ai-act` (EU AI Act & AIBOM Governance Pack)
* **Target Market:** Enterprises deploying GPAI/LLM pipelines under live EU AI Act enforcement ($10k–$60k/yr).
* **Pack Scope (<= 1,200 LOC):**
  * Extended CycloneDX 1.6 **AIBOM** cataloging every LLM SDK, model identifier, local weight file, prompt template, dataset reference, and MCP agent config in the codebase.
  * Maps DSSE `in-toto` signed merge attestations and `trust-context.js` reviews into an auditable human-oversight and transparency log.
* **Exit Gate:** Accurately inventories models, agents, and SDKs across multi-language test repos; passes `cyclonedx validate --input-version v1_6` and independent Ed25519 verification.

---

## Phase 5: Commercial Activation (After Core & Wave A Pass Technical Gates)

### M5.1 — Billing, Legal & Sales Launch *(Human-Approved Only)*
* **Scope:** Manual/explicitly approved PRs only (never autonomous `/goal`).
* **Tasks:**
  1. Register legal entity details in `website/app/legal/_facts.js` and verify every factual statement on `/trust`.
  2. Fix Stripe cancellation webhooks to fail closed (`HTTP 500` on DB error for retries), wire refund/dispute key revocation, and repair paid scan webhook persistence.
  3. Publish the reproducible M3.3 competitor bake-off scoreboard and unpause `GATETEST_SALES_PAUSED`.
* **Exit Gate:** End-to-end Stripe test-mode purchase, cancellation, refund, and DB-failure retry tests pass; zero false claims on `/trust`; live production scan verified.

---

## Weekly Continuous Flywheel (Runs After M2.4)

1. **Monday:** Run `scripts/cve-diff-harvester.mjs` to pull newly disclosed WordPress and npm CVE patch diffs into `reliability-corpus/golden/` (80% `train/`, 20% private CI-mounted `holdout/`).
2. **Wednesday:** Run the weekly AST/CFG refinement `/goal` loop strictly against `train/` (capped at top 3 structural failure clusters, zero overfitting).
3. **Merge Gate:** Merjax CI grades the PR blind against the private `holdout/` vault + `estate-a`, auto-promoting rules >= 95% precision and auto-demoting any rule dropping below 95%.

---

## Fold-in table (2026-12-10): where each Master milestone went

Verdicts come from a read-only code check against main 423f54369 (tests were not run for these rows). DONE and STALE rows have no remaining work.

| Master item | Verdict | Remaining work | Owning row |
| --- | --- | --- | --- |
| 0.1 Sequential Gate Discipline | STALE | Retired: continuous shipping per CLAUDE.md (2026-12-06) | none (retired) |
| M1.1 Live hardening checks | NEEDS_LIVE_CHECK | 5 live curl and config checks; teardown confirmation | GT-3.1, GT-3.9 |
| M1.2 Governance guardrails | PARTIAL | `prepare` script so hooks install; dry-run block test | GT-S.29 |
| M1.3 Parsers and rule standing | PARTIAL | Reconcile ledger counts (0/141 vs 103/239 proven); prove default-on enforcement | GT-S.30 |
| M1.4 Website de-bloat and CI cleanup | NOT_STARTED | 197,527 lines to under 40,000; worktree pruning | GT-S.33 |
| M2.1 External oracles | DONE | Needs node_modules to reproduce | none |
| M2.2 Speed and SARIF | PARTIAL | Official SARIF 2.1.0 schema validation; timing artifacts | GT-S.31 |
| M2.3 PHP/WordPress AST | PARTIAL | woocommerce, classic-editor and 1 MB PHP 8.4 torture runs | GT-S.31 |
| M2.4 CVE-diff flywheel | PARTIAL | Re-measure estate and holdout blocking false positives under 5%; offline replay timing | GT-S.14, GT-S.15 |
| M3.1 Sovereign appliance | NEEDS_LIVE_CHECK | infra/appliance/systemd missing; offline boot proof | GT-S.33 |
| M3.2 LSP and report render | PARTIAL | Live editor latency on a 50k-LOC repo | GT-F.62 |
| M3.3 Bake-off | PARTIAL | Run opengrep, bandit, gosec; fix semgrep 0.25 claim; then publish | GT-S.32 |
| M4 pack contract | DONE | none | none |
| M4.1 ai-app-rescue | DONE | Run its test on main | none |
| M4.2 wordpress-agency | PARTIAL | 5-plugin fleet audit; N-1/N backdoor-diff fixture | GT-S.31 |
| M4.3 tech-dd-license | DONE | CycloneDX 1.6 validate not run | none |
| M4.4 mcp-security | NOT_STARTED | On unmerged branch (a01c82891) | GT-S.26 |
| M4.5 eu-cra | NOT_STARTED | On unmerged branch (c671d9a7e) | GT-S.26 |
| M4.6 eu-ai-act | NOT_STARTED | On unmerged branch (592a198c0) | GT-S.26 |
| M5.1 Commercial activation | NEEDS_CRAIG | PAID_PACKS is empty; entity, billing, publication, unpause sales | GT-S.28, GT-C.6, D-C2 |
| artifacts/goal-proof.json | PARTIAL | Regenerate against current main (waveAPacksVerified false) | GT-S.29 |
| Weekly flywheel | NEEDS_LIVE_CHECK | Confirm scheduled runs and holdout grading on Merjax | GT-S.13, GT-0.1 |

Dashboard claims of 2026-11-30 that the check disproved: "13 packs" (there are 12); "website sells packs" (no price or checkout; GT-S.28); "Wave B packs on main" (none; GT-S.26); "auditors reachable by customers" (CLI only, not MCP or the website; GT-S.27). Packs register and load (55 audit kinds: 43 auditors and 12 packs).
