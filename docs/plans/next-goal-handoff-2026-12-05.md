# Next-Goal Handoff — 2026-12-05 (Revenue-First Precision & Autonomous Build)

> **Purpose:** Clean continuation memo so the next `/goal` session starts with zero context loss after `/clear`.

## 1. Proven `<= 5% FP` Blocking Surface: `7 -> 54 PROVEN` Rules Across 14 Ecosystems/Categories
- Baseline on `merjax/main` (`1b76fda17`): `7 proven` (`ci-security:branch-pin`, `ci-security:pr-target`, `ci-security:tag-pin`, `dockerfile:curl-pipe-sh`, `dockerfile:no-user`, `terraform:open-port:ssh`, `terraform:public-bucket`).
- Open standing-expansion & FP-fix PRs ready for Claude read-only audit + Owner merge (zero auto-merge armed):
  - **Priority #1 Repo-Wide CI Unblocker (100% CI GREEN):**
    - **`#11190`** (`agent/sync-build-plan-merged-items`, head `7f7004c28`) — fixes `2026-12-05` `tests/build-plan.test.js` rollover (`GT-F.238`/`GT-F.252`/`GT-F.264`/`GT-F.265`/`GT-F.266`/`GT-F.276`). **Merge this first** to clear `tests/build-plan.test.js` on all open PRs.
  - **Foundational CI/FP Fixes (CI GREEN):**
    - **`#11184`** (`tick.sh` flake killer), **`#11197`** (`dockerfile:root-user` & BuildKit cache FP fix), **`#11212`** (`go:defer-in-loop` unconditional-return FP fix, `647cb9b86`).
  - **Waves 3–23 Standing Expansion (`+47` new `proven` rules + `20` real-world FP fixes, zero holdout/prior-wave overlap, scanner/benchmark/CTF repos strictly excluded):**
    - `#11195` (Wave 3, `50feedeee`): `go:tls-insecure-skip-verify`, `dockerfile:latest-tag`
    - `#11196` (Wave 4, `9e9ea4269`): `terraform:azure-storage-public-network`, `azure-storage-public-blob`, `azure-storage-weak-tls`, `azure-nsg-open-admin`, `gcp-firewall-open-admin`
    - `#11198` (Wave 5, `15532aac4`): `go:http-no-timeout`, `rust:unsafe-block`
    - `#11199` (Wave 6, `d51d44786`): `python:shell-injection`, `python:bare-except`, `python:mutable-default`
    - `#11200` (Wave 7, `9c58ea204`): `k8s:image-tag`, `k8s:privileged`
    - `#11201` (Wave 8, `6edc3bd14`): `tls-security:js-reject-unauthorized`
    - `#11202` (Wave 9, `c3538d5c0`): `terraform:gcp-gke-public-nodes`, `azure-keyvault-no-purge-protection`, `k8s:hostnetwork`, `k8s:run-as-root`
    - `#11203` (Wave 10, `77ab2b286`): `dockerfile:apt-recommends`
    - `#11204` (Wave 11, `947925993`): `tls-security:py-verify-false`, `tls-security:py-unverified-context`
    - `#11206` (Wave 12, `5cb590ed8`): `terraform:gcp-storage-public-iam`, `gcp-sql-public-ip`, `gcp-sql-open-network`, `azure-storage-http-allowed`
    - `#11207` (Wave 13, `94d5db128`): `k8s:privilege-escalation`, `k8s:hostpid`, `k8s:dangerous-host-mount`, `tls-security:js-env-bypass`
    - `#11209` (Wave 14, `638ada5d0`): `java:cipher-ecb`, `java:object-input-stream`, `java:empty-catch`, `java:string-reference-eq`
    - `#11211` (Wave 15, `d25ebc229`): `tls-security:py-cert-none` + loopback `curl -k` & Python TLS server FP fixes
    - `#11214` (Wave 16, `6132d34eb`): `cookie-sec:js-weak-secret`
    - `#11215` (Wave 17, `ade839b78`): `terraform:azure-sql-firewall-open`, `terraform:gcp-gke-legacy-abac`
    - `#11216` (Wave 18, `fce073783`): `python:yaml-unsafe-load`, `rust:todo-macro` + positional `SafeLoader` FP fix
    - `#11217` (Wave 19, `c085b0f9f`): `java:sql-concat` + multiline constant SQL string FP fix
    - `#11218` (Wave 20, `20a7d0948`): `python:sql-concat` + DB-API bind-marker join & `DataFrame.query()` FP fixes
    - `#11219` (Wave 21, `c46d22b70`): `security:hardcoded-crypto-key` (first AST `security:` rule), `terraform:gcp-gke-open-master` + Telegram `WebAppData` KDF salt FP fix
    - `#11220` (Wave 22, `73d595362`): `auth-bypass:session-fixation` (first `auth-bypass:` rule), `terraform:alicloud-sg-open-admin` (first Alibaba Cloud rule)
    - `#11221` (Wave 23, `b1968d0f9`): `log-pii:log-injection` (first `log-pii:` rule) + `go:panic-in-lib` `package main`/`must*` FP fix
- **Rebase helper:** When rebasing parallel standing waves onto `main`, run `node scripts/sync-rule-standing.js` to regenerate `website/app/data/rule-standing.json` and mirror `lib/rule-standing.json` with zero manual conflict resolution.

## 2. Production Server Cutover Trigger (DO NOT Touch Production Servers/DNS — Claude Owns Setup)
- New EU production (`89.167.13.182`) and backup (`78.18.13.49`) servers are being set up by Claude first; leave servers and DNS untouched.
- Monitor `dig +short gatetest.io A` and `https://gatetest.io/api/medic/heartbeat`.
- **The instant heartbeat returns `HTTP 200`**, immediately run `merjax_rerequest_gatetest_scan` across:
  `#11190`, `#11184`, `#10843`, `#11189`, `#11192`, `#11193`, `#11195`, `#11196`, `#11197`, `#11198`, `#11199`, `#11200`, `#11201`, `#11202`, `#11203`, `#11204`, `#11206`, `#11207`, `#11209`, `#11211`, `#11212`, `#11214`, `#11215`, `#11216`, `#11217`, `#11218`, `#11219`, `#11220`, `#11221`.

## 3. Next Autonomous `/goal` Work Queue (Newly Unblocked 2026-12-05)
Craig approved 16 stale engineering `D-*` decisions (`D-Z`, `D-AI`, `D-V`, `D-W`, `D-AU`, `D-Q`, `D-AW3`, `D-BM3`, `D-E`, `D-AS`, `D-L`, `D-Y`, `D-AA`, `D-R`, `D-X`, `D-P`), unblocking 12 build-plan items (`blocked`: `47 -> 35`):
1. **High-demand product expansion (next sellable packs):**
   - **JS/TS Web AppSec taint rules (`ssrf:tainted-url`, `security:sql-injection`, `security:path-traversal`, `security:xss`):** Add missing `controlPair` harnesses where needed and run real-world OSS proofs (`n >= 73, WLB >= 0.95`) for `ai-app-rescue` & `polyglot-appsec`.
   - **WordPress / PHP rules (`php:`):** Run real WordPress.org plugin corpus audits to prove rules for `wordpress-agency` and `wordpress-plugin-cert`.
   - **Post-`#11197` quick win:** Promote `dockerfile:root-user` (`99` real repos already audited) and finish near-threshold held rules (`terraform:alicloud-oss-public-acl`, `terraform:gcp-sql-no-ssl`, `go:panic-in-lib`).
2. **Newly unblocked security & reliability engineering PRs:**
   - `GT-F.102` (`D-AU`): Add `undici` pinned-DNS lookup Agent to close SSRF DNS-rebinding.
   - `GT-F.51` (`D-Q`): Make `typescript` resolvable in production for the paid fix path.
   - `GT-F.38` (`D-L`): Restrict paid fix route to Scan+Fix, Forensic, and authorized MCP keys.
   - `GT-F.45` (`D-Y`): Wire `FALLBACK_MODEL` retry on primary refusal under `server-spend-guard`.
   - Dead-code & copy cleanup: `GT-F.23` (delete `try-fix.js`), `GT-F.24` (delete `fetchPriorArt`), `GT-F.46` (delete stale `/preview` 110+ checks), `GT-F.70` (drop SonarQube leg), `GT-F.47` (document `/api/mcp`), `GT-F.73` (`CONTRIBUTING` links).

## 4. Owner-Only Governance Cleanup (Apply by Craig/Claude Only — Never by Builder PR)
Builder agents must never edit `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, or `scripts/enforce-goal-guardrails.mjs`. When Craig applies the streamlined rules:
1. Trim `AGENTS.md` §3 Boss Rules to **3 hard rails only**: (1) Stripe/billing/pricing/legal, (2) live deploys/DNS/secrets/external publishing, (3) PR review before merging to `main` (drop Boss Rules #1, #2, and `website/**/*.css`).
2. Exclude `docs/proofs/*.json` and `reliability-corpus/verdicts/*.json` from `G7:SUBTRACTION`'s 500-LOC code cap in `scripts/enforce-goal-guardrails.mjs`.
3. Disable Merjax AI auto-pushed ESM test commits on `ccantynz/gatetest` (or configure CommonJS output).
4. Scope the 14-day wall-clock staleness check in `tests/build-plan.test.js` to PRs touching `docs/plans/build-plan.json` or scheduled hygiene runs so midnight date rollovers cannot block unrelated code PRs.

## 5. Always-Run Pre-Push Checklist (Learned Today)
- Run `GATETEST_NO_TELEMETRY=1 node scripts/lib/first-party-cli.js --module noSlop --since merjax/main` locally after committing (watch out for banned words like `placeholder` on added lines).
- Run `node --test tests/module-accounting-and-precision.test.js tests/precision-ratchet.test.js tests/rule-standing*.test.js` locally before every standing PR.
- Never add duplicate `// control-pair: <ruleId>` markers without regenerating `rule-standing.json`.
- Keep `"url"` and `"sha"` on separate lines in `docs/proofs/*.json` to avoid Merjax's line-based secret scanner false triggers.
- Always work in `/private/tmp/gt-wt-*` with both `node_modules` and `website/node_modules` symlinked, and prune worktrees when done.
