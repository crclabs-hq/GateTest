# ADR-027: The daily estate full scan — one signed full report per platform per day, mandatory

**Status:** PROPOSED, 2026-11-21. Design only; no code in the PR that adds this file. Plan item `GT-F.240` in `docs/plans/build-plan.json`.
**Needs Craig:** the GateTest-owned runner box (ADR-013, `gatetest-ci-1`, Boss Rule 5/9), minting and placing the per-platform keys (§2.2), any customer-facing tier or price (Boss Rule 3, §10 D-1). Designing is pre-authorised.
**Records:** one new intake endpoint, one new table, a `gatetest --submit` flag, one freshness field on `/api/platform-status`. No rule in `CLAUDE.md` is rewritten (§11).

## 0. The decision in one paragraph

Craig, 2026-11-21: *"you must report everything … run full scans not just the 4000, the full power of gatetest"* and *"one scan per day to gatetest from every platform, mandatory, regardless of what the sessions are doing"*. Each owned platform (GateTest, Tallrig, Merjax, Sazvy, Nyilo, Zoobicon; all on Merjax) runs `gatetest --suite full --json` on its **own** CI runner once a day, uncapped, and POSTs the **signed** report to an authenticated intake on gatetest.io. The intake verifies, binds the report to the key's repo scope, stores it in Postgres and answers accepted or rejected in the body and the exit code. A platform with no accepted report in 26 h reads **red** on `/api/platform-status`, on a dashboard row and in an alert. Every finding is triaged into a recall gap or a false positive (ADR-017). GateTest's own box does **not** run the uncapped scan (it cannot, §1.3); a GateTest-owned CI runner (ADR-013) is the backstop. Until the intake ships, each platform's job keeps the JSON and keeps one issue per day **on its own repository** (§7 stage 0). Platforms stay separate (ADR-007): no GateTest secret lives on another platform beyond the one scoped key that platform submits with, and GateTest holds no write token for any platform.

## 1. What is true today (measured 2026-11-21 on `merjax/main` d3473f07)

### 1.1 Signing and provenance

| Fact | Evidence |
|---|---|
| Every JSON report carries `provenance` (SHA-256 of the canonical finding set, tool version, gate status, what was not checked) and a `signature`. | `src/core/report-provenance.js:124` (`buildProvenance`), `:37` (`fingerprintFindings`) |
| The signature is **HMAC-SHA256**, keyed by `GATETEST_REPORT_SIGNING_KEY` (at least 16 chars); `keyId` is `sha256(key)[0..12]`. A short or absent key yields an **UNSIGNED** report that says why. | `report-provenance.js:181-186` (`signProvenance`), `:191-195` (`MIN_SIGNING_KEY_LENGTH`), `:216-223` |
| Verification recomputes the HMAC, compares `keyId`, constant-time compares, re-checks the gate status and the findings digest. | `report-provenance.js:235-250` (`verifyReport`); CLI `bin/gatetest.js:607-621` (`gatetest verify-report`) |
| The scheme is **symmetric**: the verifier needs the sender's key. So the intake cannot verify a report with a key it does not hold; this drives §2.3. | `report-provenance.js:235` |

### 1.2 Keys and tenant identity

| Fact | Evidence |
|---|---|
| Two key families exist: `gtns_` (No-Slop Gate; org-flat, row carries `owner_scope` = `host/owner`) and `gtmcp_` + 64 hex (MCP; no org). Only the first binds an org. | `website/app/lib/license-verify.js:36-39` (`keyFamily`), `:56` (org returned), `:60` (mcp: `org: null`); `website/app/lib/no-slop-gate-store.js:11` (`owner_scope`), `:50` (`isNoSlopKey`); `website/app/lib/mcp-subscription-store.js:9,29` |
| `POST /api/v1/license/verify` is the one key check: Bearer key, per-IP and per-key DB rate limits, `503` = not checked, key never echoed. | `website/app/api/v1/license/verify/route.ts:1-14,28-37` |
| Keys are stored hashed (`api_key_hash`), found by `findActiveByKey`. | `no-slop-gate-store.js:112`, `license-verify.js:51` |

### 1.3 Hosted scan limits and the box

| Fact | Evidence |
|---|---|
| A hosted scan stops at **4000 files** and **240 s**. | `website/app/lib/scan-executor.ts:56` (`ENGINE_MAX_FILES = 4000`), `:60`; `website/app/lib/scan-queue-store.js:41` (`HOSTED_SCAN_BUDGET_MS = 240_000`) |
| A hosted full scan of a large repo already defers modules: "partial, not a pass". | `docs/plans/ADR-020-diff-scoped-hosted-scans.md:27` |
| The watches tick **cannot** run a full scan: at most 10 due watches, quick tier, over a `github.com` URL, inside a 60 s function. | `website/app/api/watches/tick/route.ts:304-312` (query, `LIMIT 10`), `:333`; `website/app/lib/watch-tick-calls.js:108-118` (`tier: 'quick'`, `https://github.com/${target}`) |
| The watches timer fires every 5 min. | `scripts/deploy/systemd/gatetest-watches.timer` (`OnUnitActiveSec=5min`) |
| Box: 2 vCPU / 3 GB, load 2.5 at 2026-11-21; an uncapped local run of Tallrig (8278 files) took about 515 s. Both are the orchestrator's measurements, **not re-measured here**. | brief |
| One half-hourly fleet probe exists; it reports uptime, not scan results. | `.gluecron/workflows/estate-probe.yml:1-25` |
| A precedent for a small durable run table and the migration directory. | `website/migrations/0033_self_scan_runs.sql`; last migration on main is `0034_control_jobs.sql` |
| `/api/platform-status` composes `healthy` from deep checks and backups by one rule; a new input goes through that rule, not beside it. | `website/app/api/platform-status/route.ts:87-97`; `website/app/lib/platform-health.js` |

Reading: a daily uncapped full scan cannot run inside GateTest's web box (the caps are deliberate, the box is 2 vCPU, and a 515 s run would starve the queue lanes). It has to run where CPU is: the platform's own runner.

## 2. Decision — the intake

### 2.1 Endpoint

`POST /api/v1/estate/report` (`website/app/api/v1/estate/report/route.ts`), Bearer key, `Content-Type: application/json`, body = the `--json` report verbatim, plus headers:

- `X-GateTest-Repo: <host>/<owner>/<repo>` (the claim, checked against the key, §2.2)
- `X-GateTest-Commit: <sha>` (also inside `provenance`; the two must agree)

Same stack as `license/verify`: `dbLimiter` per IP and per key, `no-store`, `X-GateTest-API-Version: v1`, key never echoed, `503` means **not checked** and is returned, never swallowed (`license/verify/route.ts:28-37`).

### 2.2 Authentication, tenant binding and how a key reaches a platform

- A new key family `gtes_` (estate submit), 70 chars like `gtmcp_`, stored hashed, **minted by GateTest, per repo**: one key per platform repo, its row binds exactly that `host/owner/repo` (an explicit allow-list of more repos only where one platform has several). Reusing `gtns_` is rejected: it would let a paid-licence key file reports, and one leak would cross two products.
- The repo claimed in the header must equal the key's bound repo. **A key for repo A can never file for repo B or for another org**: the check is on the server row, never a client field; a mismatch is `403 repo-not-in-scope`.
- `license/verify` learns `gtes_` only to answer "valid, entitlements: [], org", so the CLI's one verify call stays the single key check (`license-verify.js:36`).
- **Issue without chat (the `/admin/secrets` vault flow, ADR-007).** An operator opens a new panel section beside `/admin/secrets` (`website/app/lib/secrets/`, step-up auth required for the mint, the existing audit trail), chooses the platform repo and presses mint. The server generates the `gtes_` key and the matching signing key, stores only the **hash** of the submit key and the signing key **inside the GateTest vault** (the intake needs it to verify the HMAC, §2.3), and shows both **once** on screen, never in a response a log keeps, never through chat. The operator types or pastes them from the panel into the platform's own Merjax repo secrets (`GATETEST_API_KEY`, `GATETEST_REPORT_SIGNING_KEY`) on that platform's secrets page: keyboard to panel to keyboard, the existing rule (CLAUDE.md "Secrets flow keyboard → the panel or the env file, never through chat"). Rotation = mint again, the old row is revoked in the same transaction; a leaked key is revoked from the panel in one action. This is the **only** GateTest secret on a platform, it is scoped to that one repo, and it can only submit reports: it cannot read anything of GateTest's or of another platform. GateTest holds no token for any platform at stage 1 to 3 (the backstop at stage 4 uses its own read-only token per repo, added only with Craig's go).

### 2.3 Signature

The HMAC key is symmetric, so the intake holds the platform's signing key (vault, above); the platform's CI holds the same value. The intake looks it up through the `gtes_` row, runs `verifyReport` (imported from `src/core/report-provenance.js`, **one definition**, Doctrine 4) and compares `signature.keyId`. An asymmetric scheme (Ed25519 per platform; the intake would hold only public keys) is the better end state and is open decision D-3; it changes `signProvenance` for every report, so it is its own ADR, not a bolt-on here.

### 2.4 Limits and rejections

| Reject | Status, reason code | Why |
|---|---|---|
| Body over **8 MB** (on `Content-Length` and again while streaming) | `413 too-large` | A full report of an 8278-file repo must fit; the cap is measured against a real Tallrig report at stage 1 and set from it, not guessed. Nothing is truncated and stored. |
| No or unknown key, revoked key | `401 invalid-key` | |
| Repo outside the key's binding | `403 repo-not-in-scope` | tenant binding |
| `signature` missing, `unsigned` set, `keyId` mismatch, HMAC or digest mismatch | `422 unsigned` / `bad-signature` | an unsigned report is evidence of nothing |
| Not a `full` run (suite is not `full`, or file caps or the module budget skipped modules: `notChecked` lists them) | `422 not-full` with the list | the mandate is the **full** run; a capped run is answered, not hidden, but never counts for freshness |
| Engine older than the minimum | `409 stale-engine` (`minEngine` in the body) | minimum is the previous minor of the released CLI, read from `package.json`, not typed |
| Same `(repo, commit_sha, engine_version)` already stored | `200 duplicate` with the existing id | idempotent: a retried job is not a second report and not an error |
| Rate limit | `429` | |

Every rejection carries `{ ok: false, code, reason }`, is written to the audit chain (`website/app/lib/audit-log-store.js`, hash-chained) and counted per platform, so a platform that is **sending but rejected** reads differently from one that is **silent** (§5). The sender sees every rejection in the response body and in the CLI verdict (§3).

### 2.5 Storage and retention

New migration (next free number at execution; `store-to-migration` skill; **no request-time DDL**): table `estate_reports`:

`id BIGSERIAL`, `owner_scope TEXT`, `repo TEXT`, `commit_sha TEXT`, `engine_version TEXT`, `suite TEXT`, `gate_status TEXT`, `error_count`, `warning_count`, `modules_total`, `modules_checked`, `not_checked JSONB`, `report JSONB` (verbatim), `findings_sha256 TEXT`, `received_at TIMESTAMPTZ`, `UNIQUE (repo, commit_sha, engine_version)`; index on `(repo, received_at DESC)`. Plus a `estate_keys` table (key hash, bound repo, signing-key vault reference, revoked_at, created_by). Every query is scoped by `owner_scope`/repo (zero-trust invariant). Retention: raw `report` JSONB **90 days**, summary columns **2 years** (a nightly job nulls `report` past 90 days and never deletes the summary row). Sizes and the 90 days are estimates until stage 1 measures a real report.

## 3. Decision — the CLI side

`gatetest --suite full --json --submit` (a flag, not a subcommand: the run, the signature and the submit are one act, so no window exists where a report is unsigned or unsent).

- Reads `GATETEST_API_KEY` and `GATETEST_REPORT_SIGNING_KEY`; derives the repo from the git remote through the one repo-identity helper (Doctrine 4) or `--repo`.
- Prints exactly one of: `SUBMIT: ACCEPTED id=<n> repo=<r> sha=<s>`, `SUBMIT: DUPLICATE id=<n>`, `SUBMIT: REJECTED <code> <reason>`, `SUBMIT: NOT SENT <reason>` (network down, no key, report unsigned).
- **Exit code:** the gate's own exit code is unchanged; a rejected or unsent submit is a **separate nonzero code (4)** so a platform job is red when the report did not land even if the gate passed. Silent success is the defect this removes (Doctrine 1). A network failure retries 3 times with backoff, then reports `NOT SENT`.
- `--submit` refuses a report it just made that is UNSIGNED or not `full`, before sending, and says so.

The exact command a platform workflow runs (`.gluecron/workflows/daily-gatetest.yml`, scheduled `cron: "17 3 * * *"`, one job, `timeout-minutes: 45`, never GitHub Actions):

```
npx --yes @gatetest/cli@latest --suite full --json --output gatetest-report.json --submit
```

with `GATETEST_API_KEY` and `GATETEST_REPORT_SIGNING_KEY` as that repo's Merjax secrets. The workflow runs `if: always()` a step that keeps `gatetest-report.json` (run artifact; where Merjax has no artifact upload, in the run log). The job is a scheduled workflow, independent of any session. The template ships from `docs/ops/` and `scripts/`; `integrations/` is protected and is **not** edited. Each platform's own session copies it into its own repo.

## 4. Decision — where the uncapped run executes

| Option | Verdict |
|---|---|
| **Platform's own Merjax CI runner, primary.** | Chosen. CPU is the platform's; no 4000, no 240 s, `timeout-minutes: 45`. Tallrig's 515 s fits. Risk: the shared pool is contended (7 slots, thread-exhaustion kills; CLAUDE.md "No own CI runner"). The freshness signal (§5) turns a missed run into a red row, not a silent gap. |
| **GateTest-owned runner (`gatetest-ci-1`, ADR-013), backstop.** | Chosen as the second lane. A scheduled workflow in `ccantynz/gatetest` runs the same command against a platform whose report is late (stale at hour 24), cloning it with a **read-only** token for that repo and submitting with that platform's key. Needs the box (`infra/ci-runner/bootstrap.sh`, ADR-013 §5) and Craig's go for each read token (it is a cross-platform credential, ADR-007 applies: scoped, read-only, held only by the runner). |
| Watches tick (`gatetest-watches.timer`). | **Rejected for the full run.** `route.ts:304-333` and `watch-tick-calls.js:108-118` are quick-tier, 10 per tick, 60 s, on a 2 vCPU box. It stays the cheap "is the repo moving" signal. |
| Raise the hosted caps for these repos. | **Rejected.** `ENGINE_MAX_FILES` / `HOSTED_SCAN_BUDGET_MS` protect the shared queue lanes and the stuck-run margin (`scan-queue-store.js:67`); a 515 s run on 2 vCPU would starve customer scans. |
| GitHub Actions. | **Forbidden** for repo work (CLAUDE.md). |

**What needs Craig's hands:** ordering `gatetest-ci-1` and typing its registration token (ADR-013 §9, `docs/ops/blocking-on-craig.json`); minting the six keys from the panel and pasting each into its platform's secrets (D-2); a read-only token per repo for the stage-4 backstop (D-4). The primary lane needs none of the box.

## 5. Decision — the freshness signal

A platform is **fresh** when an `estate_reports` row with `suite = 'full'`, no budget-skipped modules and `received_at` within the last **26 h** exists for it (24 h cadence plus 2 h grace; one constant, `ESTATE_FRESH_HOURS`, imported by all three consumers).

1. **`/api/platform-status`:** a block `estate: { required: 6, fresh, stale: [{ platform, lastAcceptedAt, lastRejected: {code, at} | null }] }`. It enters `computePlatformHealth` (`platform-health.js`, the one rule) as a required input: a stale platform makes `healthy` false with a `healthReason` naming it; an unreadable table is "cannot tell", not healthy (existing semantics). Deploy scripts read only `commit` and the HTTP status, so a stale platform never blocks a deploy (`platform-status/route.ts:87-91`).
2. **Dashboard row:** one row per platform on the ops view: last accepted time, gate status, error and warning counts, modules checked of total, and for a stale row whether it is **silent** (no submission) or **rejected** (sending, refused, with the code). Red when stale.
3. **Alert:** the estate probe (`.gluecron/workflows/estate-probe.yml`) gains a step reading `/api/platform-status` `estate`; it opens or updates ONE issue `estate-stale: <platform>` and goes red when any platform is stale (the probe's `if: always()` shape). E-mail through the existing digest mailer when the issue is older than 2 h. No new channel.

## 6. Decision — the feedback loop

Every accepted report is diffed against the previous one for the same repo (finding identity, `src/core/rule-identity.js`). Each **new** finding opens a flywheel item (ADR-017) with exactly two outcomes:

- **Recall gap:** a real defect GateTest rated wrongly or missed on a sibling file. Fix = a rule change.
- **False positive:** the finding is wrong. Fix = a precision change tied to the finding's own evidence (adversarial review).

Either fix ships only with a **control pair** (the real line that fires it, the idiom beside it that stays quiet; Doctrine 3) and a corpus run (Doctrine 2, `scripts/real-world-precision.js`). A true finding stays on the platform's own board. Daily counts feed the flywheel metrics; nothing is closed by silence (Doctrine 9).

## 7. Staged execution

Each stage is its own PR, its own gate, an independent review.

| Stage | Ships | Retires | Cost |
|---|---|---|---|
| **0 (interim, no GateTest code)** | A template workflow `daily-gatetest.yml` in each platform's **own** repo: run the full scan; keep the full JSON as a run artifact (or in the run log where Merjax has no artifact upload); open or update **one issue on that same repository** titled `daily-scan: <platform> <date>` and labelled `gatetest-daily-scan`, with the summary counts (gate, errors, warnings, modules checked of total, what was not checked) and the artifact or run link. **No platform posts on `ccantynz/gatetest`**: that would need a cross-platform write token (ADR-007). GateTest collects them by one of: (a) its own scheduled job searching the `gatetest-daily-scan` label across the granted repos with a **read-only** token (Craig's go, D-4), or (b) the `feat/daily-full-power-scan` work on the sibling branch, whichever lands first; this ADR picks neither and does not duplicate it. | the ad hoc 4000-file hosted spot checks as the estate's view | Platform CI minutes only (about 9 to 45 min a day each). No box. |
| **1** | Migrations `estate_reports` and `estate_keys`, the panel mint flow (§2.2), `POST /api/v1/estate/report`, verification (imports `verifyReport`), rejections, audit, limits. Tests: a control pair per rejection (the accepted report beside each reject), tenant pair (key for repo A filing repo B refused), duplicate pair, body-size pair, a real signed round trip, mint-shows-once pair (second read returns nothing). | nothing yet (additive) | Two tables; about 1 to 10 MB per platform-day raw (estimate, measured here). |
| **2** | `--submit`, exit code 4, the verdict lines, tests incl. network-down and unsigned. Rides the normal release (Craig approves releases). Platform workflows switch from stage 0's issue to `--submit`; the stage-0 issue is **kept until the first accepted report per platform**, then retired platform by platform. | the stage-0 daily issue, per platform | none |
| **3** | The freshness signal (§5). Sync Rule: any public statement of the endpoint goes in the same commit. | the manual "did it run" check | none |
| **4** | The backstop lane on `gatetest-ci-1` (§4). | single-lane dependence on the shared pool | The ADR-013 box (its own estimate there). **Needs Craig.** |
| **5** | The triage loop (§6). | | a few cents a day if AI-assisted, under the daily ceiling (CLAUDE.md Meter 3) |

Testing for the whole ADR: the fast suite plain and under `GITHUB_ACTIONS=true`, the control pairs above, and an end-to-end run on one real platform before the others switch. Rollback: every stage is additive; stage 3's `healthy` input is the only one that can turn a green platform red, so it sits behind `ESTATE_FRESHNESS_ENFORCED`, default **on** once stages 1 and 2 have an accepted report for all six (Built means on); that is the single switch to back out.

## 8. Alternatives rejected

- **Platforms post issues on `ccantynz/gatetest`.** Needs a cross-platform write token on every platform (ADR-007: platforms stay separate). Replaced by own-repo issues (stage 0).
- **Hosted scans of each platform by GateTest's own queue.** Capped at 4000 files and 240 s on a 2 vCPU box; produces the partial report Craig said not to accept (§1.3).
- **Pull instead of push as the primary.** Needs GateTest to hold read tokens for every platform and puts the 515 s load on the web box; push keeps the CPU and the secrets with the owner. It survives only as the stage-4 backstop on the isolated runner.
- **GitHub Actions for the platform jobs.** Forbidden for repo work.
- **Reuse `gtns_` or `gtmcp_` keys.** Different product and revocation; `gtmcp_` has no org binding (`license-verify.js:60`).
- **Unsigned reports with transport auth only.** HMAC plus digest is what makes an edited report detectable (`report-provenance.js:235-250`).
- **Store only summaries.** Triage (§6) needs the findings; 90-day raw retention is the compromise.
- **A bolt-on cron in the watches tick.** Cannot run the full scan (§1.3).

## 9. Risks

- Shared CI pool contention or thread-exhaustion kills a platform's run: seen as a red row within 26 h, never a silent gap; backstop at stage 4.
- Symmetric key theft: a leaked signing key forges that one repo's reports only (the binding bounds it); revocation is one panel action. D-3 removes the class.
- A session "forgets" the job: the job is a scheduled workflow, independent of any session; the freshness row names the platform.
- Report size growth: the 8 MB cap is measured at stage 1; an oversize report is rejected loudly, never truncated.

## 10. Open decisions for Craig

- **D-1 (Boss Rule 3):** *Own platforms only, for now.* Whether a customer-facing "daily full scan, signed history" capability exists, in which tier and at what price, is Craig's. This ADR designs none of it; the `gtes_` family has no Stripe path on purpose.
- **D-2:** Who presses mint for the six platforms and pastes the keys into each platform's Merjax secrets (the panel flow in §2.2 keeps it off chat).
- **D-3:** Asymmetric report signing (Ed25519) as the end state, versus the HMAC that exists today.
- **D-4:** Order `gatetest-ci-1` (ADR-013) for the stage-4 backstop, and whether GateTest may hold a read-only token per platform repo for the label collector and the backstop.
- **D-5:** Whether a stale platform should ever block a merge or only read red (this ADR: red only).

## 11. Rules rewritten

None. If the freshness row is later made a merge condition (D-5), that is a rule change for `docs/handoff/LEDGER.json` `mergeContract`, made in that PR.
