# Moved from CLAUDE.md on 2026-11-30 (lockdown rulebook trim)

Dated narrative cut from `CLAUDE.md` so it holds rules and current truth only. Kept verbatim; measured on the dates stated. Companion to `docs/HISTORY.md` (a legacy file the G11 PR-SIZE ratchet forbids growing).

### CURRENT FACTS: rename and measurement detail

- **Craig 2026-10-27 (standing rule, no agent cap):** "we shouldnt have a two agent limit ive said many times if we need more agents then lets run them rather than starving production".

- **Gluecron was renamed Merjax (merjax.com) by Craig on 2026-11-10** ("full sweep gluecron.com rename to merjax.com all platforms need to follow the full sweep rename"). The same host answers on merjax.com and gluecron.com; the repo of record is `ccantynz/merjax.com`, its MCP tools are `merjax_*`, and it reads `.merjax/workflows/` first and still `.gluecron/workflows/`. The `GLUECRON_*` env names, `.gluecron/workflows`, `--host gluecron`, the `gluecron` git remote and `gluecron-*` file names in this repo are compatibility names, not retired ones; code and workflows move in their own PRs.

- **Full-power mandate (Craig 2026-11-21; the standing rule is under ALWAYS-ON "Full power, every platform, every day"). Measured 2026-11-21:** GateTest has no intake that accepts a platform's report and no CLI flag that sends one; the design is ADR-027 (PR 9677). Each platform's interim daily job (Tallrig, Merjax, Sazvy, Nyilo, being built on their own repos) runs `@gatetest/cli@1.63.0 --suite full --json` on that platform's CI, never our server key, and opens one issue a day on its own repository labelled `gatetest-daily-scan`. Hosted per-PR scans stay capped at 4000 files and 240 s on the 2 vCPU / 3 GB box (load 2.5); an uncapped Tallrig run took 515 s locally and 727 s with 1.9 GB peak in Tallrig's CI, and Merjax's shared CI pool is already saturated, so an uncapped GateTest-side run needs the ADR-013 runner or a larger box (Craig, `docs/ops/blocking-on-craig.json` `estate-uncapped-scan-capacity`).

- **No own CI runner (measured 2026-11-06):** the `ccantynz` Gluecron account has no runner of its own; the merge gate and publish run on Gluecron's shared pool (7 slots, 16 runs queued at 14:35Z), which has also killed runs by thread exhaustion. Design: PR 8231 / `docs/plans/ADR-013-own-ci-runner.md` (`gatetest-ci-1`, plan item GT-F.149); the box and its token need Craig's hands (`docs/ops/blocking-on-craig.json`).

### Usage Doctrine detail

The former two-agent cap came from the 16 Sep limit; it starved production and was withdrawn (Craig 2026-10-27).

Item 7: as of 2026-10-25 the AI CI Fixer ran nowhere; one red merge once fired it eleven times.

### Cutover status items 1-5 (2026-09-11 to 2026-11-22)

**Cutover status (2026-09-11; each item is a Craig-sequenced migration, not a session's initiative):**

1. Database is PostgreSQL on GateTest's own box (ADR-009, D-G), measured 2026-11-22: `/api/platform-status` `patch.postgres` reads `17.12 (Ubuntu 17.12-1.pgdg24.04+1)` through the app's own connection, an Ubuntu build that a Neon host does not report. The URL picks the driver (`website/app/lib/db-driver.js`: a Neon host keeps `@neondatabase/serverless`, any other postgres:// URL uses a bounded `pg` Pool). Remaining: the sub-processor list (`website/app/legal/_facts.js`, still naming Neon on main 2026-11-22) is unchanged and Craig sequences deleting the Neon project and the DNS flip.

2. E-mail is Resend by default (`website/app/lib/digest-mailer.js`; domain verified 2026-09-11). The Tallrig transport exists (`website/app/lib/mail-transport.js`, `MAIL_PROVIDER=tallrig`) and is flipped by Craig after `node scripts/ops/mail-test.js` proves it on the box.

3. Box 161 is retired (2026-11-21, see the Runtime line); `gatetest-1` serves, with the app on loopback only, port 3000 (`infra/systemd/gatetest-web.service`, with tick and deploy drop-ins in `infra/systemd/`, including the deploy drain's `GATETEST_TICK_BASE`). The service binds `127.0.0.1:3000` (`-H 127.0.0.1` in the unit), and the script defaults in `scripts/deploy/tick.sh`, `queue-drain.js` and `deploy-drain.js` name the same address; the drop-ins pin it on the box. The old blue/green template (a per-port web unit on `10.0.1.1`) is gone from the repo.

4. Env lives at `/opt/gatetest/website/.env.local`, not `/opt/<service>/.env`.

5. DNS/registrar is Cloudflare (DNS-only) and error monitoring is Sentry; the legal sub-processor list (`website/app/legal/_facts.js`) names Neon, Vultr, Cloudflare, Resend, Sentry and must change in the same commit as any cutover (Sync Rule).

### VERSION section: module entries and release narrative (2026-09-29 to 2026-11-26)

**2026-11-19 — cveFeed (module 125), "Built means on":** the OSV.dev live vulnerability check (pinned lockfile dependencies, `MAL-` malicious-package advisories, companion-package advisory floors) is registered and runs in `standard` (now 49), `full` (now 92) and `nuclear` (now 100), not in `quick` (Craig decides that, Boss Rule 3). Offline, `--offline` or an unreachable API reports NOT CHECKED, never a pass. Every other off-by-default switch is classified in `docs/ops/FEATURE-SWITCHES.md`, and `tests/feature-switch-guard.test.js` fails a new unannotated one.

**2026-11-04 — noSlop left `standard` (48) for licensing, ADR-011:** the No-Slop Gate is a paid, key-gated licensed module ($49/mo per org, Craig 2026-11-04); `full` (91), `nuclear` (99) and the `no-slop` suite (13) keep it, and a run without the `no-slop` entitlement reports it as not checked. The entry below stays as written the day the module entered.

**2026-11-04 — noSlop (module 124):** ten rules from Craig's "No-Slop Rules" (finish or flag, never fake): `empty-body` and `fake-success` are errors; `todo-marker`, `arbitrary-value`, `slop-gradient`, `emoji-icon`, `filler-copy`, `multiple-h1`, `missing-state` and `dep-unexplained` are warnings (diff mode for the last), promotable via `modules.noSlop.severity`; `// no-slop-ok` suppresses. Runs in `standard` (now 49), `full` (now 91) and `nuclear` (now 99), not in `quick` (Craig decides that, Boss Rule 3). New suite `no-slop` (13 modules): `gatetest --suite no-slop --diff` is the pre-merge banned-pattern gate.

**2026-11-04 — forensicStub (module 123):** four whole-repo honesty rules (`mock-fallback`, `hollow-route`, `dead-ui-wire`, `drift-bypass`); runs in `standard` (now 48), `full` (now 90) and `nuclear` (now 98), not in `quick` (Craig decides that, Boss Rule 3).

**2026-09-29 — estate module (module 122):** sibling-host discovery with a per-host outside-in verdict; runs in `full` (now 89), `nuclear` (97) and `wp` (31), not in `quick` or `standard`.

GateTest v1.64.1 — **prepared 2026-11-26, not yet on npm** (Craig approved the release; the branch `release/v1.64.1` bumps `@gatetest/cli` to 1.64.1 alongside `@gatetest/mcp-server` 1.3.1, still requiring cli `^1.62.0`); it supersedes the unpublished `v1.64.0` tag so npm ships the proprietary `LICENSE` and cleaned package metadata (#10479) plus the aligned hosted Free/Quick Scan checks (#10480). The tag `v1.64.1` runs `.gluecron/workflows/publish.yml` after merge. Before it: v1.64.0 (prepared 2026-11-17, never published to npm; shipped #8905); v1.63.0 — **`@gatetest/cli` 1.63.0 is on npm since 2026-11-06** (measured 2026-11-06 with `npm view @gatetest/cli version`; published by Gluecron run 5c879209, "Publish to npm" #6, after Craig replaced the Gluecron secret `NPM_TOKEN` at ~14:00Z with a token that bypasses 2FA). **`@gatetest/mcp-server` 1.3.0 is on npm since 2026-11-06** (Gluecron run 554367ef, "Publish to npm" #7, success 16:22Z; measured with `npm view @gatetest/mcp-server version`), so v1.63.0 is fully released. Earlier tag runs #4 (ff033325) and #5 (4ec88985) died on shared-runner thread exhaustion (`pthread_create` EAGAIN); run #6's post-publish verify gave up after 113 s and skipped the mcp publish (fix: PR 8240). `@gatetest/mcp-server` requires `@gatetest/cli` `^1.62.0`, never the version being released: CI and the publish workflow run `npm install` in `packages/mcp-server` (no lockfile) before the new CLI is on npm, and `^1.63.0` failed it with ETARGET (CI run #1369); the caret still resolves fresh installs to the newest CLI. The tag runs `.gluecron/workflows/publish.yml`. v1.62.0 was released 2026-10-03 (Craig: "publish npm") from GitHub Actions. **125 modules.**

### Gate Rules and Rules-serve-the-outcome (before compaction)

## GATE RULES — NON-NEGOTIABLE

1. **ZERO TOLERANCE**: Any error-severity check failure blocks the pipeline. No exceptions.
2. **NO MANUAL OVERRIDES**: Checks pass or the build is rejected. Craig only.
3. **NO PARTIAL DEPLOYS**: Everything passes or nothing ships.
4. **EVIDENCE REQUIRED**: Every gate pass produces a timestamped report.
5. **TEST THE TESTS**: Mutation testing validates tests catch bugs.
6. **FIX IMMEDIATELY**: If it's broken, fix it. Don't ask. Don't wait.
7. **ROOT CAUSE ONLY**: Never patch symptoms. Find and fix the real problem.
8. **END-TO-END VERIFICATION**: "It compiles" is not testing. Click every button.

- Design decisions are made on engineering merit at enterprise scale (millions of scans, multi-tenant, sold to security teams), never bent to fit a rule written for an earlier, smaller system.
- A decision that outgrows a rule rewrites the rule in the same PR: this file, `docs/DOCTRINE.md`, `docs/ARCHITECTURE.md` and the deploy doctrine are living documents.
- The Boss Rule is the list of actions Craig EXECUTES (it records who holds the accounts), not a veto on what gets designed. The design is written first, in full, as an ADR (measured facts, target state, staged execution, what each stage retires, cost, alternatives rejected), with the steps that need his hands listed in it. First instance: `docs/plans/ADR-001-production-architecture.md`.

### Authorization on record (Strategic Direction)

- **Authorization on record:** Craig, originally: *"we need to integrate with Gluecron rather than putting all our time and effort into GitHub. GitHub is going to be obsolete."* Dual-host revival, 2026-04-22: *"how do we get the product in front of people how do they even know it's there"* (GitHub Marketplace is the distribution channel, so the webhook stays live). The `HostBridge` refactor and both bridges are pre-authorized as first-class.

### Rules serve the outcome: Craig 2026-10-23 quote

*"We need to always assume that we are not building and preparing for our own PRs — we could be talking millions in time as well as enterprise. When we are thinking of the future build-outs no boss rule or doctrine should determine the outcome, as those rules might very well be outdated. If that is the case, the conflicting files must be updated upon decisions being made. Without question we need the smartest, most intelligent, no-shortcuts engineering and the cleanest hygiene possible."*

### VERSION: tier line

**Six tiers live:** Quick / Full / Scan+Fix / Forensic (one-time) + Continuous $49/mo + MCP $29/mo. MCP server `bin/gatetest-mcp.mjs`, 24 tools; CLI and MCP fix paths default to Sonnet.
