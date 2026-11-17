# ADR-015: A security-first gate. Detection, a closed precision loop, platform hardening and scale

**Status:** ACCEPTED, 2026-11-15, by the lead architect under the owner's 2026-11-15 directive ("what ever we need to change in any build plans, md's and doctrine's then thats what we do"). Rulebook and doctrine edits that serve this design are authorised. Executing the platform and scale stages is still Boss Rule 1 where it needs Craig's accounts, and each step that needs his hands is marked **[CRAIG]**. (Decision ids read `D-AW1`, `D-AW3`, `D-AW4`: the plan validator's id pattern has no inner hyphen.)
**Owner:** Craig. **Next free number:** ADR-015 (`docs/plans/` ends at ADR-014). **New build-plan phase:** `S` ("Security posture"), items `GT-S.n`. **New decisions:** from `D-AW` onward (the ledger ends at `D-AV`).
**Builds on, and does not redesign:** ADR-010 (scanner isolation), ADR-011 (licensing), PR 8718 (worker thread, deadline, heap cap), and the in-flight `secrets:ai-agent-file-credential` and `supply-chain:install-time-backdoor` rules.
**Craig, 2026-11-15 (paraphrased):** GateTest must be the strongest security and slop gate, with zero false positives, and must improve every day at very large multi-tenant scale.

## 0. Measured on execution day (2026-11-15)

- `gatetest-1` runs PostgreSQL server **17.12** (the 2026-11-12 release, current per postgresql.org/support/versioning), restarted 2026-11-14.
- Node was upgraded **22.23.4 to 22.23.5** (the 2026-11-11 security release) by the lead on 2026-11-15 at about 09:25Z, signature-verified against infra/node. The pin bump is branch `fix/node-22.23.5-security`.
- The app database role `gatetest` holds CREATE on schema public. That is the precondition of the PostgreSQL object-creation RCE class. The class is patched in 17.12 and the role is tightened later by GT-S.20.

## 1. Measured facts (2026-11-15, main `d90f7bb0`)

| Area | What exists | Gap a 2026 security buyer will find |
|---|---|---|
| SAST / taint | `security.js` (2,111 lines). `cross-file-taint.js` is "line-heuristic, no AST" (its header), JS/TS sources only. Also `ssrf.js`, `auth-bypass.js`, `redos.js`, `log-pii.js` (log injection), and `src/core/language-rules/*` | No AST/IR taint and no sanitizer model. Python, Go and Java are single-file regex. No general rule for delimiter or protocol injection. |
| SCA | `security.js:485` runs `npm audit`. On hosted scans it is **not checked** (`:477`, because it would read the customer's `.npmrc`). `dependency-reachability.js` reaches import level, npm only. | `cve-feed.js` (OSV, including `MAL-` malicious advisories) **is not registered**: it is absent from `gatetest --list` (run 2026-11-15) and missing from `registry.js` and `module-manifest.js`, while `docs/MODULES.md:17` tells users to run `--module cveFeed`. GT-F.25 is blocked on this. No vulnerability lookup exists outside npm. |
| Secrets | `secrets.js:430-466`: about 15 provider regexes plus identifier-keyed generics. `secret-value-shape.js` has an entropy guard. A dangerous-file list sits at `:1445`. | **No history scan**, although the header says "or git history". **No Anthropic key shape**: `sk-[A-Za-z0-9]{32,}` stops at the hyphen in `sk-ant-…`. No `glpat-`, `npm_`, `ghs_`, `rk_live_`, `AIza`, `hf_`. AI-agent artifacts (`.claude/settings.local.json`, `.mcp.json`, `.cursor/`, transcripts) are not in the file list. |
| IaC / container | `dockerfile.js` (17 checks), `terraform.js` (4), `kubernetes.js` (4), `systemd.js`, `ci-security.js` (pinning, pwn-request, injection) | Thin coverage. No image or OS-package scan, no Helm or CloudFormation, no database-version checks. |
| Supply chain | `src/core/supply-chain/`: typosquat, install scripts (only for packages already on disk in `node_modules`), lockfile drift, policy | Nothing detects persistence or C2 behaviour: `authorized_keys`, LaunchAgent, `schtasks`, `ssh -R` and raw-IP URLs have no hits in `src/`. No registry metadata (package age, maintainer change). Editor, agent and MCP extensions are not modelled. |
| SBOM / license | `sbom.js` (CycloneDX 1.4, license passed through) | No license policy, no VEX, an old schema, and no SBOM of **our own** release. |
| AI-code risk | `aiHallucination` checks imports against the manifest. Also `noSlop` (10 rules) and `no-slop-diff` `banned-line`, `forensicStub` (4 rules), `fakeFixDetector`, `promptSafety`, `aiGuardrails`, `claudeCompliance`. | A slopsquat passes: an invented package that is declared *and* registered by an attacker. No checks on agent permissions or config. |
| Precision | `reliability-corpus/real-world.json`: 20 repos with blocking-count ceilings, a NodeGoat floor of 42, and a per-vulnerability check (`nodegoat-planted.json`). `verdicts.json` holds per-finding verdicts for **5** repos. `confidence-calibration.js`. A per-rule tally exists at `real-world-precision.js:542`. | No **per-rule** precision number and no bar. Warnings are never measured. Recall per module is unpublished (GT-F.132 is open). The corpus is static and has no AI-generated code. |
| Flywheel | `scan-telemetry.js` records per-rule fired and silenced counts. `rule-demotion.js` applies `data/rule-demotions.json`. | The loop is open. That file was generated **2026-09-17** with `status: not-enough-data` and `scans: 0`, by a manual script. Nothing regenerates it, nothing promotes a rule, and nothing protects against **telemetry poisoning**. `fp-sla-guard.js` reads GitHub labels on the frozen mirror (GT-F.141). |
| Our platform | ADR-010 stage 1 (flag off). `infra/systemd/gatetest-web.service` sets `User=gatetest`; box 161 still runs as root. Output-side `scanOutputForLeaks` covers 5 website AI paths. `sentry-scrubber.js`. Unattended upgrades come from `lib-harden.sh` and are checked by `verify-host.sh:228`. | The `GLUECRON_API_TOKEN` is owner-level. **`NPM_TOKEN` bypasses 2FA, and we publish without provenance** (`publish.yml:14`). `ci.yml:225` used `actions/cache@v4` by tag (closed 2026-11-16 by GT-S.4, PR 8745 merged as 1fb12111: pinned to a full commit SHA). **No input-side redaction**: `ai-review.js:270` sends code straight to the provider. `scripts/lib/chatlog.js:185` has a *private* redaction list, and agent transcripts are committed to `docs/handoff/CHATLOG_*` in a repo going public (GT-D.0). `.claude/settings.local.json` was ignored only by the operator's global gitignore (`git check-ignore -v`), not by the repo's `.gitignore` (closed in this change: `/.claude/settings.local.json` is in `.gitignore`, pinned by `tests/gitignore-agent-files.test.js`). Node is pinned by hand (`bootstrap.sh:52`, 22.23.4) with no SLA. `/api/platform-status` reports backups but not versions. **No incident-response runbook** (`docs/compliance/soc2-readiness.md:46` lists it as missing). |
| Scale | `scan_queue` claims with `SKIP LOCKED`. `scan_slots` cap: default 2, maximum 32 (`scan-queue-store.js:91-93`). The snapshot cache is keyed by credential (`tests/snapshot-cache-tenant-scope.test.js`). `cache.js` hashes content, locally. | One 2 vCPU / 4 GB box. No per-tenant fairness (GT-F.122) and no RLS (GT-F.124). Cost per scan is unmeasured. |

## 2. Threat model

**(a) Customers' repositories.** The adversaries are:
- leaked credentials, including AI-agent artifacts and history;
- malicious dependencies and editor or agent extensions;
- AI-generated injection and hallucinated packages;
- misconfigured IaC;
- slow patching, now that exploits arrive within a day of the patch.

**(b) GateTest itself.** Assets, from highest leverage down:
1. **The npm publish credential.** A trojanized `@gatetest/cli` runs inside thousands of CI jobs that hold their owners' secrets. This is Cursor's marketplace path, aimed at us.
2. The GitHub App key and the Merjax (Gluecron) owner token.
3. Customer code and results.
4. The Stripe and AI keys.
5. The database.
6. The telemetry ledger, because poisoning it demotes rules.

The scanner runs hostile code, and ADR-010 covers that. Agents act as the owner (DOCTRINE §11), so an agent's traces are credential-bearing.

| Incident | Detection for customers | Control for GateTest |
|---|---|---|
| Cursor / Fireworks: vendor key, traces holding credentials, poisoned marketplace, trojan with recon, raw-IP C2, `authorized_keys`, reverse SSH, LaunchAgent/schtasks | `supply-chain:persistence` and `supply-chain:raw-ip-c2` in install hooks, extension entry points and agent hooks. `agent-config:unpinned-mcp-server` (`npx -y pkg` with no version). `secrets:history`. The registered `cveFeed` `MAL-` match. | Short-lived, scoped, IP-restricted credentials with an inventory. One redactor in front of every AI call, log, telemetry record and transcript. A granular, CIDR-bound npm token with expiry and a provenance path. Signed checksums. CI pinned by SHA. A rotation runbook. |
| `.claude/settings.local.json` leaked in 1,122 public repos | `secrets:ai-agent-file-credential` (in flight), plus `secrets:ai-agent-file-not-ignored` when the file is tracked or the repo's `.gitignore` does not cover it, plus a history pass | Add the file to our own `.gitignore`. The chatlog export uses the shared redactor. |
| UnrealIRCd: an unescaped echoed tag, exploited the day after the patch | `injection:delimiter`: a request-derived value written into a line- or field-delimited sink (IRC/SMTP/HTTP header, SSE, CSV, log) without CR/LF/delimiter escaping. This generalises `log-pii:log-injection`. Advisory freshness: OSV within hours, CISA KEV ranks first. | A patch SLA with a clock (§5), measured by `doctor` and `/api/platform-status`. |
| PostgreSQL: 52 flaws, authenticated RCE through object creation | `pg-privileges.js` grows `pg-app-role-create` (an app role with CREATE on a schema) and `pg-definer-search-path`. `iac:db-version-behind` checks Dockerfile, compose and terraform images. | The app role loses CREATE (migrations get their own role). The scan role already has none (ADR-010 §5.3). Postgres minor releases within 72 h. `server_version` appears in platform-status. |

## 3. Target state

### 3.1 Detection, ordered by customer impact

- **P0. Secrets.** Extend the secrets work in three ways:
  - **History:** `secrets:history`, bounded `git log -p`. It reports *not checked* when the clone is shallow, through `history-checks.js`.
  - **AI-agent artifacts:** agent files and transcripts.
  - **More provider shapes:** the missing shapes listed in §1.
- **P0. Malicious supply chain.**
  - Register `cveFeed`.
  - Add the persistence and C2 rule family.
  - Read registry metadata for `aiHallucination`: whether the package exists, its age under 30 days, and a recent maintainer change. Offline runs report *not checked*.
- **P0. SCA beyond npm.** OSV for every lockfile the SBOM already parses, ranked by reachability (import-level for npm first).
- **P1. Taint and injection.**
  - AST-backed taint for JS/TS on the already-approved `typescript` compiler API (ADR-010 §6 calls it present).
  - The `injection:delimiter` rule.
  - Python AST needs a parser decision: **[CRAIG] D-AW3**.
- **P1. Agent-config risk.** `Bash(*)`-style allow-all permissions committed to a repo, hooks that pipe `curl` into a shell, `--dangerously-skip-permissions` in scripts.
- **P1. Container.** A base-image SBOM read from the registry manifest. This adds an external service: **[CRAIG] D-AW4**.
- **P2. Licences and slop.**
  - License policy, CycloneDX 1.6, and VEX.
  - Slop and stub extensions (GT-F.134): tests that assert nothing, a handler that returns a constant success.

### 3.2 Precision flywheel: "zero false positives" made operational

Literal zero is not a claim anyone can make. It is a **target enforced by measurement**: a rule blocks only while its measured precision clears the bar, and the gate checks that bar mechanically.

1. **Every rule has a measured precision.** `scripts/generate-rule-precision.js` writes `data/rule-precision.json` from the corpus verdicts:
   - judged findings per rule, split into real, false-positive and environment;
   - the Wilson 95 % lower bound of precision;
   - recall on planted bugs where any exist.
2. **Standing, from one home.** `src/core/rule-standing.js` replaces `rule-demotion.js` and is read once in `runner.js` `addCheck`. A rule's standing is one of:
   - **blocking:** lower bound ≥ 0.95 and ≥ 20 judged findings;
   - **warning:** lower bound ≥ 0.80;
   - **not checked:** below 0.80. The rule is printed with its reason and never silently dropped (Doctrine §1).
   - A new rule ships as a warning until it has the evidence to block.
3. **Telemetry loop.** Silenced and fired counts are a *second* signal. A rule's silenced rate demotes it only when the silencing comes from ≥ 10 distinct orgs and ≥ 50 findings. **Telemetry can never demote `secrets:*`, `supply-chain:*` or `injection:*` below warning, and can never promote anything.** Only judged corpus evidence promotes, so an attacker who mass-silences a rule cannot switch it off.
4. **Ratchets.** A rule's bar and the repo ceilings only move toward strict. NodeGoat and a new planted-malware corpus are floors, so precision cannot be bought with silence.
5. **Automatic.** The nightly precision workflow (`.gluecron/workflows/precision.yml`) regenerates the ledger and opens a PR that changes a rule's standing. The PR goes through the merge contract, so a human-independent reviewer sees every demotion.
6. **The corpus grows weekly.**
   - Two pinned third-party repos a week.
   - A pinned set of AI-generated repos, built by our agents from fixed prompts, as the slop and stub ground truth.
   - An archived, never-executed sample of OpenSSF malicious packages.
   - `--require-verdicts` becomes the default once 20 of 20 repos are judged (5 today).
7. **Field reports become tests.** A customer false-positive report becomes a verdict entry and a control-pair test within 7 days. `fp-sla-guard.js` moves to Merjax issues (GT-F.141).

### 3.3 Platform security for GateTest

- **Tenant isolation.** ADR-010 stages 2 to 4, unchanged. RLS on tenant tables (GT-F.124). Result caches are shared across tenants only for public repositories.
- **Credentials.** `docs/ops/credential-inventory.json` records, for each secret: scope, TTL, IP restriction, owner, rotation date and where it lives (never the value). A test fails when an `env-catalogue.js` secret has no entry.
  - Per-job read-only repo tokens (D-AV-3).
  - Stripe restricted keys (`rk_`) with the minimum scope.
  - A separate, capped AI key for the worker (D-AV-4).
  - IP allowlists wherever the provider offers one.
- **Redaction.** `src/core/redact.js` is the one definition. It exports the pattern table from `secrets.js` and replaces the private copy in `scripts/lib/chatlog.js:185`. It sits in front of every model call (engine and website) through one `ai-gateway` choke point, and in front of the logger, telemetry, the Sentry scrubber, fix-PR bodies and transcript export. `tests/ai-calls-through-gateway.test.js` fails on any direct `/v1/messages` call outside the gateway.
- **Release integrity.**
  - The npm token becomes granular, package-scoped, CIDR-bound to our runner and 30-day **[CRAIG]**.
  - Provenance comes back through npm trusted publishing from a supported OIDC issuer: **D-AW1**.
  - Every release attaches `SHA256SUMS`, a signature and a CycloneDX SBOM of our own build. `gatetest verify-release` checks them.
  - CI actions are pinned by SHA, and `npm ci --ignore-scripts` runs wherever the build allows.
- **Patch SLA.**
  - Critical or KEV-listed advisories in our runtime, OS, Node or Postgres: **24 h**.
  - High: **72 h**. Postgres minor releases: **72 h**. Node security releases: **7 days**. Others: **14 days**.
  - `data/patch-floors.json` is regenerated nightly from the nodejs.org release index and the PostgreSQL versioning page.
  - `doctor.js` and `/api/platform-status` gain a `patch` block: running version, floor, days behind, and *not checked* when the floor is stale.
- **Incident response.** `docs/ops/INCIDENT-RESPONSE.md` sets severities and the first-hour steps:
  - the queue kill switch;
  - token revocation in the ADR-010 §11 order;
  - preserving the journal and audit-log evidence;
  - the customer notice **[CRAIG]** (Boss Rule 9);
  - a post-mortem that becomes a DOCTRINE entry.
  - It is drilled every quarter.

### 3.4 Scale for very large multi-tenant volume

The sizing below is an assumption, not a measurement: 100k tenants × 50 diff scans a day is about 58 scans/s. At 10 CPU-seconds a scan that is roughly 580 cores sustained, which is a compute-tier problem, not a box problem. The design:

- **Measure first.** Each scan records CPU-seconds, wall time, bytes read and AI dollars in the usage ledger, giving cost per scan by tier.
- **Per-tenant quotas.** A concurrency cap, round-robin claiming (GT-F.122), daily scan and byte quotas, and a *not checked: quota* verdict rather than a silent drop.
- **Queue sharding.** `scan_queue` is partitioned by a hash of the tenant. Workers claim within assigned shards with `SKIP LOCKED`, and the slot table is per shard.
- **Stateless workers on separate boxes.** The compute tier (GT-3.2, ADR-010 stage 4), with no platform secret inside.
- **Snapshot cache.** Content-addressed by tree SHA and credential scope, in object storage (GT-4.5).
- **Incremental scans.** Diff scans by default on push. Per-file results are cached by (rule-set version, blob SHA), shared across tenants only for public repos.

## 4. Staged execution

Every item ships with a control pair, the corpus run on any rule change, and the determinism check on any module change.

**Stage 0: hygiene (days, pre-authorised unless marked)**

| Id | Work and files | Tests / control | Proof |
|---|---|---|---|
| GT-S.0 | Dormant-capability inventory, then turn on (Craig 2026-11-15, "built means on"): list every module, flag, generator and probe that is built but off (`cveFeed` is the first); each is enabled in a PR with a control pair, the corpus on rule changes, the determinism check and the self-scan, or stays off with the harm recorded as a Known Issue. | The inventory, one row per item with its disposition | `gatetest --list` and the build plan show no built-but-off item without a Known Issue |
| GT-S.1 | `.gitignore` gains `.claude/settings.local.json`. `secrets.js` dangerous-file list gains agent files. | `tests/secrets-ai-agent-files.test.js`: a tracked `settings.local.json` holding a key fires; `.claude/settings.json` holding only permissions stays quiet | `git check-ignore` without the global ignore; corpus unchanged |
| GT-S.2 | Provider shapes in `secrets.js` (`sk-ant-api03-`, `glpat-`, `npm_`, `ghs_/ghu_/ghr_`, `rk_live_`, `AIza`, `hf_`) | One positive and one elided-docs negative per shape | Corpus at or under ceilings |
| GT-S.3 | Register `cveFeed` (closes GT-F.25): `registry.js`, `module-manifest.js`, suites. The count goes 124 → 125 on every surface in the same commit (Sync Rule). | `tests/cve-feed.test.js` plus an offline *not checked* control | `--list` shows 125; NodeGoat floor held |
| GT-S.4 | Pin `ci.yml`/`publish.yml` actions by SHA | Our own `ci-security` scan is clean | Self-scan |
| GT-S.5 | `docs/ops/INCIDENT-RESPONSE.md`, `docs/ops/credential-inventory.json` plus a test | The inventory test fails on an uncovered secret | Test green |
| GT-S.6 **[CRAIG]** | Replace `NPM_TOKEN` (granular, CIDR, 30 days). Decide D-AW1 (provenance path). | n/a | `npm token list` recorded in LEDGER |

**Stage 1: P0 detection (2 to 4 weeks)**
- **GT-S.7 `secrets:history`.**
  - Files: `secrets.js`, `history-checks.js`.
  - Test: a key added and then deleted fires; a shallow clone reports *not checked*.
- **GT-S.8 persistence and C2 rules.**
  - Files: `supply-chain/install-scripts.js`, plus a new extension-manifest reader for `package.json` `contributes`, `.claude-plugin/`, `.mcp.json` and `.vscode/extensions.json`.
  - Controls: real trojan shapes fire; `node-gyp` and `husky` hooks stay quiet.
- **GT-S.9 agent-config rules.** A new `agentConfig` module (count 126; follow the `new-module` skill).
- **GT-S.10 registry-existence check for `aiHallucination`.** Network access goes through `guarded-fetch.js`.
- **GT-S.11 `injection:delimiter`.** Positive control: the UnrealIRCd-shaped echo. Negative control: the same value after a CR/LF strip.

**Stage 2: closed precision loop (parallel with stage 1)**
- **GT-S.12** `generate-rule-precision.js`, `rule-standing.js` (absorbing `rule-demotion.js`) and the `runner.js` read. Test: a rule below its bar is *not checked* and printed.
- **GT-S.13** The nightly regenerates the ledger and opens a PR. A ratchet test refuses any change that loosens a bar.
- **GT-S.14** Verdicts for all 20 repos, then `--require-verdicts` on by default.
- **GT-S.15** Weekly corpus growth, the AI-generated repo set and the malicious-package set.
- **GT-S.16** Telemetry-poisoning guards (org floor, protected families). Test: 1,000 silences from one org demote nothing.
- **Measurement:** the published per-rule table on `/precision` and the count of blocking rules with ≥ 0.95 lower bound.

**Stage 3: platform**
- **ADR-010 stage 2.** D-AV-1 to D-AV-6, then the rotation **[CRAIG]**.
- **GT-S.17 redaction.** `src/core/redact.js`, the `ai-gateway`, and changes to `chatlog.js`, `ai-review.js`, `scan-telemetry.js` and `sentry-scrubber.js`. Test: a planted `sk-ant-` value in a scanned file never reaches a captured provider request.
- **GT-S.18 patch SLA.** `data/patch-floors.json`, `doctor.js` and platform-status, with a stale-floor *not checked* control.
- **GT-S.19 release integrity.** Signed `SHA256SUMS`, our own SBOM and `verify-release`. A signing key is a secret **[CRAIG]**.
- **GT-S.20 database roles.** RLS (GT-F.124), and an app role without CREATE, proven by a heavy real-Postgres test.
- **Box steps, done:** the Postgres minor upgrade (17.12) and the Node bump (22.23.5) were done by the lead on 2026-11-15 under the owner's authority. Craig said patching must not wait on him. Measured by the platform-status `patch` block showing `daysBehind: 0` once GT-S.18 lands.

**Stage 4: scale**
- **GT-S.21** Per-scan cost metering.
- **GT-S.22** Per-tenant fairness and quotas (GT-F.122).
- **GT-S.23** Shard key and partitioned queue (migration skill).
- **GT-S.24** Workers on the compute tier (GT-3.2) **[CRAIG: boxes, DNS]**.
- **GT-S.25** Content-addressed snapshot and result cache in object storage (GT-4.5) **[CRAIG: bucket]**.
- **Measurement:** p95 claim wait under load, cost per scan by tier, and zero cross-tenant reads in the heavy test.

**Craig's hands, collected:**
- the npm token and D-AW1;
- the signing key;
- D-AV-1 to D-AV-6 and the secret rotation;
- the Python parser (D-AW3) and the container-registry access (D-AW4), both new dependencies or external services;
- the boxes, bucket and DNS for stage 4;
- any price for higher-quota tiers (Boss Rule 3);
- the customer notices in the runbook.

## 5. Doctrine and rulebook changes (exact text)

**DOCTRINE §15 (new): Security posture is measured, and patches have a clock.**
> GateTest holds customers' code and the keys to their git hosts, and ships a CLI that runs inside their CI. Its own posture is a product feature and is measured like one. Every credential has a scope, a TTL, an owner and, where the provider supports it, an IP restriction, recorded in `docs/ops/credential-inventory.json`. Patches have a clock: critical or KEV-listed within 24 h, high within 72 h, Postgres minors within 72 h, Node security releases within 7 days, everything else within 14 days. `doctor` and `/api/platform-status` report days behind, and a stale floor reads *not checked*. Earned by: the Cursor/Fireworks breach (2026-11), where one vendor key led to a poisoned extension shipped to developers, and by our own 2FA-bypass npm token publishing without provenance.

**DOCTRINE §16 (new): Every rule has a measured precision and a standing.**
> "Zero false positives" is a target enforced by measurement, not a claim. A rule blocks only while the Wilson lower bound of its judged precision on the corpus is at least 0.95 over at least 20 findings. Below 0.80 it reports *not checked*, with the reason printed. Bars only tighten. Field telemetry can demote a rule but never promote one, and it can never take `secrets`, `supply-chain` or `injection` rules below warning. Earned by: `data/rule-demotions.json`, generated once (2026-09-17, zero scans) and never again.

**CLAUDE.md, ZERO-TRUST SECURITY INVARIANTS, append:**
> - **AI-agent artifacts are secret-bearing files.** `.claude/settings.local.json`, `.mcp.json`, agent transcripts and tool traces are scanned as credentials, ignored by the repository's own `.gitignore` (never only a personal global ignore), and pass `src/core/redact.js` before they are written anywhere, committed transcripts included.
> - **No secret reaches a log, trace, telemetry record or model prompt.** Every model call goes through the one gateway and the one redactor; a direct provider call is a test failure.
> - **Releases are verifiable.** Every published artifact carries signed checksums and our own SBOM; publish credentials are granular, expiring and network-restricted.

**CLAUDE.md, ENGINEERING DOCTRINE:** "fourteen principles" becomes "sixteen", with one-line §15 and §16 entries. **Quality Bar §3** gains: "Patch SLA met (`/api/platform-status` `patch`)."

## 6. Alternatives rejected, and costs

- **Embedding Semgrep, Trivy or Gitleaks.** These are new dependencies (Boss Rule 2) under licences we do not control, and they would make the product a wrapper. Kept as head-to-head benchmarks (`scripts/head-to-head.js`) instead.
- **An LLM as the blocking judge.** It is non-deterministic, costs money per scan and can be steered by prompt injection. AI stays advisory and behind the redactor.
- **Verifying secret liveness by calling the provider.** That sends the customer's secret to a third party. Opt-in only, if ever.
- **Telemetry-only demotion.** It can be poisoned (§3.2.3).
- **Making every rule a warning to reach "zero".** That kills recall, and the NodeGoat floor forbids it.
- **A microVM per scan now.** Unchanged from ADR-010.

**Costs.** Stages 0 to 2 are engineering only. OSV and the npm registry are free public APIs, and egress is already allowed. Stage 3 adds a signing key and possibly a GitHub Actions OIDC publish job. Stage 4 is compute-tier capacity and object storage, priced when GT-S.21 measures cost per scan.

## 7. Cross-platform note

- **Merjax (Gluecron):**
  - Push protection with the same secret pack, AI-agent files included.
  - Per-repo, read-only, expiring tokens (D-AV-3).
  - An OIDC issuer that npm accepts, which restores our provenance.
  - Pinned actions in the runner image.
- **Tallrig:**
  - Do the redaction once in the AI gateway, plus per-key IP allowlists and spend caps.
  - Adopt the patch SLA and the incident-response runbook template.
  - Publish an SBOM per release.
- **Jarvis:**
  - Agent traces never store credentials; redact before persisting.
  - "Allow always" permissions never live in a committable file.
  - Run GateTest's `agentConfig` and AI-agent secret rules on its own repo.

### Critical files for implementation
- /Users/tallrig/gatetest/src/modules/secrets.js
- /Users/tallrig/gatetest/src/core/registry.js (with /Users/tallrig/gatetest/src/modules/cve-feed.js)
- /Users/tallrig/gatetest/src/core/rule-demotion.js (becomes `rule-standing.js`) and /Users/tallrig/gatetest/scripts/real-world-precision.js
- /Users/tallrig/gatetest/src/core/supply-chain/install-scripts.js
- /Users/tallrig/gatetest/.gluecron/workflows/publish.yml and /Users/tallrig/gatetest/scripts/lib/chatlog.js

These findings were measured on 2026-11-15 and should be raised early:
- `cveFeed` is not registered, so it does not appear in `gatetest --list`, yet `docs/MODULES.md:17` tells users to run `--module cveFeed`.
- `secrets.js` has no history scan, even though its header says it covers git history.
- `secrets.js` has no Anthropic key shape: the `sk-` regex stops at the hyphen in `sk-ant-…`, so only the generic identifier rule can catch one.
- The repo's own `.gitignore` does not cover `.claude/settings.local.json`; only the operator's global gitignore does.
- Agent transcripts are committed under `docs/handoff/` in a repo that is going public, and the chatlog export redacts with a private pattern list.
- The npm token bypasses 2FA, and releases are published without provenance.
- `data/rule-demotions.json` has never had any data behind it (`scans: 0`, `status: not-enough-data`, generated 2026-09-17).
