# ADR-008: Mission Control, the GateTest admin rebuilt from first principles

Status: ACCEPTED 2026-10-31. Craig directed the build ("full rebuild and redesign of the GateTest admin area … Do not patch the existing admin", and "please use best options available").
Supersedes: the `/admin` tab panel (AdminPanel.tsx) and its ten separate admin-check helpers.
Related: ADR-003 (schema and migrations), ADR-004 (estate mutual scanning), ADR-007 (secrets platform separation).

## 1. Why the current admin fails (measured on main d7d2613e, 2026-10-31)

### Architecture
- **Two admins in one.** A sidebar has 12 links (`admin/AdminShell.tsx:17-28`) and a tab bar has 10 tabs (`admin/AdminPanel.tsx:8-16`). All tabs are statically imported into one client bundle. 56 of 68 `.tsx` files are `"use client"`. Medic and Primitives are reachable only by URL.
- **No data layer.** There are 49 direct `fetch(` calls. Only 4 files use the three-state `useAdminFetch`. Polling is 60s, 30s or never, depending on the screen. 24 `res.json()` reads have no type.
- **In-memory state.**
  - The `platform-siblings` route keeps a 30s module cache (`api/admin/platform-siblings/route.ts:75`). This breaks the stateless control plane rule.
  - Self-scan history lives in process memory (`lib/self-scan-status.js:84-87`).
- **Size.** 11 files are over 300 lines and 74 functions are over 50 lines. The largest are `TriageDashboard` at 381 lines and `api/admin/triage/pipeline/route.ts` at 815 lines.
- **No migrations.** About 59 tables are created lazily at request time across 39 files (ADR-003).

### Data the operator needs that does not exist anywhere
- mutual-scan (estate) findings and disputes
- fleet-scan results (`/api/scan/fleet` spends paid scans and discards the report)
- self-scan history
- worker-tick and watches-tick heartbeats
- nightly precision results (CI artifacts that runtime cannot read)
- per-module latency and catch rate

A screen for any of these would be a stub. **The backend has to come first.**

### Security (severities from the recon)
- **HIGH:** GitHub PATs are stored in plaintext (`lib/admin-github-profiles.ts:34,107`).
- **MEDIUM:**
  - Login lockout **fails open** when the DB is down (`lib/admin-lockout.ts:108-131`).
  - `X-Admin-Token` is a static HMAC of the password with no expiry or revocation. It also works as a paid-scan bypass (`lib/admin-auth.ts:35-37`).
  - Sessions survive a password rotation.
  - Sessions last 7 days with no idle timeout, and the cookie is `Secure` only when `NODE_ENV=production`.
  - **No roles.** Admin is all or nothing, and an allowlisted customer email gets full admin.
  - **Ten** separate admin-check implementations.
  - Step-up is missing on api keys, PATs, platforms, revoke-all, pairing codes, the support kill switch and paid fan-outs.
  - **No audit** on api keys, PATs, platforms, revoke-all, notify delete or the paid-spend actions. The only chained audit (secrets) is unkeyed SHA-256, so a DB writer can rewrite the whole chain undetected.
  - `learning/cron` is open whenever `NODE_ENV` is not `production`.
  - `stats` answers HTTP 200 with zeros when the DB is down. That is a silent failure, which Doctrine 1 forbids.

### UX
- Two styling systems: custom `gt-admin` tokens in 27 files, and hard-coded light Tailwind in 15 tab files.
- Destructive actions with no confirmation: device revoke and platform remove.
- A fixture page is reachable in production.
- Six routes have no UI.
- 14 areas have no e2e test.

### What carries over
- All 52 admin routes do call a guard.
- There is no `any`.
- The CSRF same-origin check (`lib/password-auth-policy.js:228-244`) is sound.
- `client-ip.js` resists spoofing.
- The secrets vault (being brought to parity with the Tallrig infra design under ADR-007) becomes a pillar of the new console as it stands.

## 1a. Host model (Craig 2026-10-31: "the code lives on gluecron but we will have gatetest on the github market place")
- **The code of record and all repo work live on Gluecron.** That covers PRs, merges, CI and the "promote rule" PRs opened from the sandbox, which go to Gluecron `ccantynz/gatetest`.
- **GitHub is the customer distribution surface.** That means the Marketplace listing, the GitHub App, its installs and webhooks, and Marketplace purchases. The console treats both hosts as first-class through `HostBridge`.
  - Tenants show GitHub App installations and Marketplace purchases alongside Gluecron customers.
  - Fleet shows queue jobs from both `/api/webhook` (GitHub) and `/api/events/push` (Gluecron).
  - Overview shows the Marketplace App's health: webhook delivery freshness, and whether the permissions declared in `github-app-permissions.js` match what the App uses.
- No console action pushes code to GitHub.

## 2. Target architecture

### 2.1 Boundaries

```
website/app/admin/(console)/…        Server Components; pages render from server data
website/app/admin/(console)/_ui/     design system: tokens, primitives, Cmd+K, status bar
website/app/api/control/…            the only admin HTTP surface: read endpoints, one action endpoint, stream
website/app/lib/control/             the domain core, plain TS with no React
  authz.ts        requireActor(req, {role, mutating, stepUp}) is the ONE admin check
  session.ts      sessions: 12h absolute, 30 min idle, bound to UA hash and IP /24, always Secure, rotated on privilege change
  roles.ts        viewer < operator < owner, stored in control_roles; owner is seeded from GATETEST_ADMIN_USERNAMES
  audit.ts        HMAC-SHA256 hash chain (CONTROL_AUDIT_KEY); append-only; verify(); daily anchor
  actions.ts      action registry: {name, role, stepUp, validate(input), load(before), apply(), describe()}
  events.ts       control_events outbox with a cursor; the source for SSE
  stepup/         passkeys (WebAuthn, primary) and TOTP (RFC 6238 on node:crypto, fallback); single-use, action-bound
  read/           one typed read model per pillar (fleet.ts, modules.ts, triad.ts, tenants.ts, security.ts)
  migrate.ts      the ADR-003 subset: numbered SQL files, advisory lock, applied-once ledger
website/migrations/NNNN_*.sql        every table this console owns is created here, never lazily
```

**The rules:**
- **One admin check.** The ten legacy helpers are retired in stage 4, and every route in the console calls `requireActor`.
- **One write path.** Every mutation is `POST /api/control/actions/<name>` and goes through the registry. That entry point is where role, CSRF, step-up, validation, audit and the event are enforced, so an unaudited mutation cannot exist.
- **No audit, no effect.** The audit row (actor, ip, ua, action, input hash, before, after, prev_hash, entry_hash) is written in the same statement batch as the effect. If the audit write fails, the action fails and the operator sees the failure.
- **Three-state reads.** Every read model returns `{state: 'ok' | 'empty' | 'not_checked', reason?, data?}`. The UI renders each state explicitly. Nothing turns a failure into a zero.
- **Stateless.** No module-level caches. Live updates come from SSE that reads `control_events` by cursor. Each connection is bounded at 55s, and the client reconnects with `Last-Event-ID`. There is no in-process fan-out.
- **Typed end to end.** Contracts live in `lib/control/contracts.ts`, and validators are hand-written type guards. No schema library is added.

### 2.2 Information architecture

| Route | Pillar | Backed by |
|---|---|---|
| `/admin` | Overview: deploy SHA, health, queue, ticks, estate blocking count, precision, spend vs ceiling | every read model; the status bar on every page |
| `/admin/fleet` | Scan queue, slots, workers, backpressure, stuck jobs. Actions: retry, cancel, quarantine tenant | `scan_queue`, `scan_slots`, `control_heartbeats` |
| `/admin/modules` | The registry of 122 modules: suite membership, p50/p99, fired/silenced, corpus ceilings, severity overrides for hosted scans. **Rule sandbox:** paste a snippet, run any module, see the findings. **Promote** opens a Gluecron PR containing the snippet as a control pair, which then goes through CI, the corpus and review. Rules are code and are never hot-loaded (Doctrine 2/3) | `src/core/registry.js`, `module_stats`, `precision.json`, `scan_findings`, `control_severity_overrides` |
| `/admin/triad` | Event stream for GateTest↔Gluecron↔Tallrig: GateTest's own scans of each platform, findings by owner and state (open, blocking, disputed, fixed), repair status, routine and medic heartbeats. Action: force sweep, which enqueues scans of all three through the normal queue | `estate_scan_runs`, `estate_findings`, `control_heartbeats`, `medic_*`, `fixes_log` |
| `/admin/tenants` | Orgs, subscriptions, scan volume, API keys (issue, rotate, revoke), quotas, rate-limit overrides, abuse quarantine | `customers`, `installations`, `*_subscriptions`, `api_keys`, `control_tenant_controls` |
| `/admin/security` | Sessions (revoke), passkeys and TOTP, roles, the audit log with live chain verification, login and step-up attempts | `control_*` |
| `/admin/secrets` | The ADR-007 vault | `platform_secrets` |

**Design language:**
- dark-first; tokens on `:root`, so there are no hard-coded colours
- `tabular-nums` on every number
- Cmd+K command palette covering navigation and every registered action
- `g f`, `g m`, `g t` style shortcuts
- a skeleton-free fixed layout, so nothing shifts
- every number links to the query behind it, and every action shows its role and its step-up requirement before you click
- a clear **LIVE / FLAGGED / NOT CHECKED** marker on every tile

### 2.3 Data that has to be created (Stage 0)
- `control_audit`: the chained, append-only log. Writes go through `audit.ts` only, and a DB trigger refuses UPDATE and DELETE.
- `control_sessions`, `control_roles`, `control_passkeys`, `control_totp`, `control_stepup_grants`
- `control_events` (the outbox)
- `control_heartbeats`: worker tick, watches tick, medic, routines, pull-deploy. One row per beat source, upserted.
- `estate_scan_runs`, `estate_findings`: the ADR-004 persistence. The fleet route and crawl write these instead of discarding results.
- `module_stats`: per-module duration samples and finding counts, written by the hosted runner, with p50 and p99 computed in SQL.
- `control_severity_overrides`, `control_tenant_controls` (quota, rate override, quarantined_at, reason)

### 2.4 Security model
- **Auth.**
  - GitHub OAuth adds PKCE, and the allowlist is the bootstrap only. Customer-email admin is removed.
  - The password is break-glass only: owner role, and it always requires step-up.
- **Step-up.**
  - Passkey (`@simplewebauthn/server` and `@simplewebauthn/browser`, pinned exactly; Craig's "use best options available" is the dependency go, Boss Rule 2) or a TOTP code.
  - A grant is single-use, bound to `(session, action, sha256(input))`, and expires after 5 minutes.
  - It is required for every action marked `stepUp`, which covers every destructive or spending action.
- **Service credentials.** `X-Admin-Token` is retired. Server-to-self calls use `CRON_SECRET`, or a short-lived signed service token (5 min, audience-bound).
- **Rate limits.** Login, step-up and actions are rate-limited in Postgres and **fail closed**.
- **Encryption.** GitHub PATs move into the encrypted vault.
- **Audit anchoring.** The chain head hash is committed daily to the GateTest repo (`docs/audit-anchors/YYYY-MM-DD`), so a full rewrite of the chain becomes detectable.

## 3. Staged execution

Each stage ships behind `GATETEST_CONSOLE` (unset or `0` means the legacy admin at `/admin`; `1` means Mission Control at `/admin` and legacy at `/admin/legacy`) and is merged under the merge contract.

| Stage | Ships | Retires |
|---|---|---|
| 0 | Migrations runner and control tables; `lib/control` core (authz, session, roles, audit chain, actions, events, step-up TOTP and passkeys); heartbeats and estate persistence writers | nothing yet |
| 1 | Shell, design system, Cmd+K, status bar, SSE; the Overview and Security pillars | the stats-200-zeros path |
| 2 | Fleet and Modules (including sandbox and promote-to-PR) | triage, pipeline-trace and watchdog tabs |
| 3 | Triad and Tenants | platforms, keys, accounts and customers tabs; PATs moved to the vault |
| 4 | Flag defaults on; legacy admin, the 10 helpers and `X-Admin-Token` deleted | the whole legacy admin |

## 4. Failure modes and mitigations

| Failure | Effect | Mitigation |
|---|---|---|
| DB down | Reads return `not_checked`; actions are refused with the reason | three-state contract; no zero-fill |
| Audit write fails | Action refused | same batch; "no audit, no effect" |
| Audit tampered by a DB writer | Detected on verify and at the anchor | HMAC key outside the DB, plus a daily anchor in git |
| Lockout store down | Login refused | fail closed; the break-glass password still has its own throttle |
| Passkey lost | Owner uses TOTP; if both are lost, a recovery code (single-use, audited, alerts) | — |
| SSE dropped by the proxy | Client reconnects from its cursor; nothing is lost | outbox plus cursor |
| Migration fails | Advisory lock released; the console shows `not_checked: migrations`; legacy admin untouched | flag off |
| Sandbox snippet loops | Module run is capped at 5s / 2MB input in a worker thread | hard limit |
| Bad severity override | Hosted scans only; audited; one-click revert | before/after in audit |

## 5. Rollback
- `GATETEST_CONSOLE=0` returns the legacy admin in one env change, with no deploy needed after stage 1. Until stage 4 the legacy admin is untouched.
- Migrations are additive only, so rolling back means ignoring the new tables.

## 6. Verification, per stage, before merge
- Unit tests on every read model and action, with control pairs:
  - a viewer is refused an operator action
  - a replayed step-up grant is refused
  - a tampered audit row fails verify
  - DB-down produces `not_checked`
- Playwright e2e for every pillar: every button is clicked, and each of the four data states is rendered.
- The full sweep from CLAUDE.md. The self-scan of the console code must produce zero findings in `website/app/admin/(console)` and `website/app/lib/control`.
- Craig clicks through on the box with the flag on before stage 4.

## 7. Alternatives rejected
- **Patching the tab panel:** rejected by Craig, and the measured failures above are architectural.
- **Client-side SPA with a GraphQL layer:** adds a dependency and a second schema, when Server Components plus typed read models give the same result with less surface.
- **WebSockets:** need a stateful fan-out process, so SSE over an outbox is used instead.
- **Hot-loading rules from the sandbox:** bypasses Doctrine 2/3; promote-to-PR is used instead.
- **Zod:** a new dependency for something that hand-written type guards at one boundary already cover.
