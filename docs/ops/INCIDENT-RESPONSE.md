# Incident response: the first hour

> Written 2026-11-15 for ADR-015 (`docs/plans/ADR-015-security-first-gate.md`, GT-S.5). It closes the gap `docs/compliance/soc2-readiness.md` lists as missing. Drill it every quarter and change this file the day a drill finds a step that does not work.
> Anything marked **[CRAIG]** needs the owner's hands or words (account tokens, customer communication: Boss Rule 9). Everything else the on-call session does without asking.

## Severities

| Sev | Meaning | Examples | Clock |
|---|---|---|---|
| 1 | A credential that can publish, charge, or read customer code is, or may be, in hostile hands | npm publish token, Merjax owner token, GitHub App key, Stripe key, database password, a poisoned release | Contain inside 1 hour |
| 2 | Customer data or scan results exposed, or a scanner escape suspected, no credential known lost | cross-tenant read, a hostile repository that ran code outside the job | Contain inside 4 hours |
| 3 | Degraded or wrong output with no exposure | a rule blocking in error, a stuck queue | Same day |

When unsure, take the higher severity. A false alarm costs an hour; a missed Sev 1 costs the product.

## The first hour (Sev 1 and 2)

1. **Open a record.** One file, `docs/handoff/incident-<date>.md`, written as you go: time (UTC), what was seen, what was done. No secret values in it, ever (names and fingerprints only).
2. **Stop the bleeding, before investigating.**
   - **Queue kill switch.** Measured 2026-11-15: no pause flag exists in `website/app/lib` or `scan-queue-store.js` (Known Issue 129). What exists is the box's own units. On `gatetest-1`, as root: `systemctl stop gatetest-queue-drain.service gatetest-tick.timer gatetest-watches.timer`. Nothing else drives `/api/scan/worker/tick`, so no new scan starts. A tick already running finishes or is killed by `systemctl stop gatetest-scan-worker.service` (ADR-010 stage 2, if enabled). Jobs stay in `scan_queue`; nothing is dropped. Undo with `systemctl start` on the same names.
   - **Close paid checkout** if money is involved: `GATETEST_SALES_PAUSED` is closed unless it is exactly `0` (`website/app/lib/sales-pause.js`).
   - **Stop the AI spend** if a model key is involved: `GATETEST_DAILY_API_BUDGET_USD` caps automatic callers; setting it to a tiny positive value is the fastest ceiling (`website/app/lib/server-spend-guard.js`).
   - **Merjax side:** the host has its own kill switch and credential revocation tools; use them from the owner session, not from a scan.
3. **Revoke credentials in this order** (the ADR-010 section 11 order; revoke the one the incident touched first, then continue down the list). Record each revocation time in the incident file. **[CRAIG]** for the provider accounts.
   1. the owner-level `MERJAX_API_TOKEN` (alias `GLUECRON_API_TOKEN`; replace with a narrower token for web-side use);
   2. the GitHub PAT (`GITHUB_TOKEN` / `GATETEST_GITHUB_TOKEN`), or remove it;
   3. the GitHub App private key (`GATETEST_PRIVATE_KEY`), then regenerate it so old installation tokens die;
   4. the Stripe secret key and webhook signing secret;
   5. the AI provider key (`ANTHROPIC_API_KEY`) and any second-opinion key;
   6. the database password in `DATABASE_URL`, `SESSION_SECRET`, the vault master key through its rotation path (`docs/ops/secrets-panel.md`), and `CRON_SECRET`.
   Separately, and first if a release is suspect: the **npm publish token** (`NPM_TOKEN`, held as a Merjax repo secret). `docs/ops/credential-inventory.json` lists every credential, its owner and where it lives.
4. **Preserve evidence before it rotates away.**
   - `journalctl -u gatetest-web -u gatetest-queue-drain -u gatetest-scan-worker --since "-48h" > <evidence dir>/journal.txt` (mode 0600, not in the repo).
   - The secrets-panel audit trail (hash-chained, `website/app/lib/secrets/audit.js`): export it; do not edit it.
   - The Merjax and GitHub audit logs for the token in question; the `scan_queue` rows for the window (`SELECT` only).
   - A snapshot of the box if a scanner escape is suspected (Vultr snapshot, **[CRAIG]** for the account).
   - Never run the suspect artifact. Copy it, hash it, keep the hash.
5. **Scope it.** Which credentials were reachable, which tenants' code was on the box, which releases were published since the earliest possible compromise. Anything reachable is treated as lost.
6. **Customer notice. [CRAIG]** Public-facing communication is Boss Rule 9. The on-call session drafts the notice (what happened, what we did, what the customer should rotate), puts it in the incident file and stops. Craig sends it. Never name a model vendor in it.
7. **Restore.** Rotate, redeploy from a clean `main` (pull-deploy), run `GATETEST_NO_TELEMETRY=1 node bin/gatetest.js --suite quick --parallel`, confirm `/api/platform-status` shows the deployed commit, restart the units from step 2.
8. **Post-mortem within 3 days.** One paragraph for `docs/DOCTRINE.md` if the incident proved or disproved a principle (the defect that proved it, the method that prevents it), a build-plan item per fix, and this file updated with whatever step was missing.

## Cursor-class incident (an agent's traces leak a credential, then a poisoned artifact ships)

The shape, from the Cursor/Fireworks breach (2026-11): a vendor key sat in AI-agent traces; the traces were readable; the key reached a marketplace publish path; a poisoned extension shipped with reconnaissance, a raw-IP command channel and persistence. For GateTest the equivalent path is: an agent session writes a transcript or settings file holding a token, the file is committed or leaked, and the token publishes `@gatetest/cli` or `@gatetest/mcp-server`.

**Phase 1: the trace leak (Sev 1 the moment a live credential is confirmed).**
1. Find the exposure: `git log -p -S<fingerprint>` is not possible without the value, so search by shape: run `node bin/gatetest.js --module secrets` on the repository and on `docs/handoff/CHATLOG_*`, and check `.claude/`, `.mcp.json`, `.cursor/` and any `*.transcript.jsonl` for tracked copies (`git ls-files`). The repository's `.gitignore` covers these paths (`tests/gitignore-agent-files.test.js`).
2. Treat every credential that session could reach as lost; revoke in the order above, npm token first.
3. Remove the file from history only after revocation (revocation is what protects; history rewriting is hygiene).

**Phase 2: is any published artifact poisoned?**
1. List what was published since the earliest possible exposure: `npm view @gatetest/cli time --json` and the same for `@gatetest/mcp-server`, plus the Merjax "Publish to npm" runs.
2. Compare each version's tarball to a clean build of the same tag: `npm pack @gatetest/cli@<v>`, unpack to a fresh empty directory (never run it), and diff against `git archive <tag>` plus `npm pack` from the tag. Any file, `scripts` hook (`preinstall`, `install`, `postinstall`, `prepare`) or dependency that differs is hostile until explained.
3. Grep the unpacked tarball for the persistence and C2 shapes: raw-IP URLs, `authorized_keys`, `ssh -R`, LaunchAgent plists, `schtasks`, `curl ... | sh`.
4. If any version is poisoned: **[CRAIG]** `npm deprecate` it with a clear message and publish a clean patch version from a clean tag with the new granular token; tell customers (step 6 above). Do not `npm unpublish` first; deprecation keeps the evidence and the lockfile resolution.
5. Check the other surfaces that carry the same code: the Marketplace listing, the GitHub Action, `integrations/` consumers (read-only; protected platforms are handled by Craig).

**Phase 3: close the class.** The post-mortem's output is a build-plan item per gap (token scope and expiry GT-S.6, redaction GT-S.17, release integrity GT-S.19), not a promise.

## Drill

Quarterly, a Sev 1 tabletop: pick one credential in `docs/ops/credential-inventory.json`, walk steps 2 to 7 without executing the destructive ones, and record how long each took and which step did not work. The result goes into this file's history line below.

- 2026-11-15: runbook written. No drill yet. Measured gap: no scan-queue kill switch (Known Issue 129).
