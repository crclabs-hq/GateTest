# GateTest → Tallrig onboarding manifest (names only — NEVER values)

> Requested 2026-10-10 by the Tallrig coordination session for the ONE
> consolidated onboarding plan (GateTest is pilot #1). Everything here is
> GENERATED from this repo's one-definition sources on 2026-10-10, not
> recalled: env names from `website/app/lib/env-catalogue.js`, tables from
> the stores' `CREATE TABLE IF NOT EXISTS` statements, crons and outbound
> hosts from the code. Values travel keyboard → secrets intake, never
> through chat or this file.
>
> **Standing constraint:** gatetest.io's live serving does not change until
> the Tallrig host serves it with TLS and the DNS flip verdict says GO (cutover
> discipline — never move a pointer before the target answers).

## Environment variables (the set the app checks for)

**REQUIRED (5)** — the site does not run honestly without these:
`ANTHROPIC_API_KEY`, `DATABASE_URL`, `SESSION_SECRET`,
`STRIPE_SECRET_KEY`, `NEXT_PUBLIC_BASE_URL`

**IMPORTANT (20)** — a named capability goes dark per missing name:
`STRIPE_WEBHOOK_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`,
`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GATETEST_ADMIN_PASSWORD`,
`CRON_SECRET`, `RESEND_API_KEY`, `TALLRIG_BASE_URL`, `TALLRIG_API_TOKEN`,
`TALLRIG_DISPATCH_SECRET`, `TALLRIG_PUSH_SECRET`,
`GATETEST_RECIPE_STORE_TOKEN`, `GLUECRON_EMITTER_SECRET`,
`GLUECRON_BASE_URL`, `GLUECRON_API_TOKEN`, `GLUECRON_OAUTH_CLIENT_ID`,
`GATETEST_APP_ID`, `GATETEST_PRIVATE_KEY`, `GATETEST_SECRETS_MASTER_KEY`

(~50 OPTIONAL names exist with safe defaults — `env-catalogue.js` is the
one definition; `/api/status` reports presence by name. `VAPRON_*` names
are read as deprecated aliases of the `TALLRIG_*` ones.)

## Database shape

Neon Postgres today (`@neondatabase/serverless`, `DATABASE_URL`). Most
tables self-create via idempotent `CREATE TABLE IF NOT EXISTS` in their
store modules, but **not all of them: five tables are created ONLY by
`POST /api/db/init` (admin-gated), which is therefore a REQUIRED
bring-up step on a fresh database** (the unexecuted manual mirror
`website/app/lib/schema.sql` covers three of the five but no code path
applies it) — skipping it breaks the customer
watchdog (`watches`), scan records (`scans`), API keys (`api_keys`,
`api_calls`) and heal history (`heal_history`), with nothing
self-creating to save you.

*Corrected 2026-10-10 after independent review: this section's first
version claimed "no migration runner is needed" and listed 30 tables;
the code at the same commit defines 43, five of them init-only. The list
below was regenerated from the `CREATE TABLE IF NOT EXISTS` statements
under `website/app` — init-only tables are marked.*

`admin_auth_attempts`, `admin_auth_audit`, `admin_github_profiles`,
`admin_platforms`, `admin_step_up_attempts`, `api_calls` **(init-only)**,
`api_keys` **(init-only)**, `audit_log`, `auth_login_failures`,
`auth_tokens`, `continuous_ai_ledger`, `continuous_subscriptions`,
`customer_memory`, `customers`, `dissent`, `external_integrations`,
`feedback_events`, `finding_dismissals`, `fix_recipes`, `fix_registry`,
`fixes_log`, `heal_history` **(init-only)**, `heal_log`,
`installations`, `marketplace_purchases`, `mcp_subscriptions`,
`medic_actions`, `medic_board`, `medic_controls`, `medic_runs`,
`module_confidence`, `notify_signups`, `platform_secret_audit`,
`platform_secrets`, `release_notifications`, `rule_suppressions`,
`scan_findings`, `scan_fingerprint`, `scan_history`, `scan_queue`,
`scans` **(init-only)**, `usage_events`, `watches` **(init-only)**

Moving off Neon to the Tallrig host's local PostgreSQL is cutover item 1
in CLAUDE.md (needs a `pg`-class driver + data migration) — Craig-sequenced.

## Cron (the ONLY scheduled entry points — KI #41)

- `GET|POST /api/scan/worker/tick` every ~2 min — drains `scan_queue`,
  reclaims stuck rows.
- `GET|POST /api/watches/tick` every ~5 min — customer watchdog + carries
  the platform medic sweep (self-gated ~30 min).
- Both authenticated with `Authorization: Bearer $CRON_SECRET`.

## Outbound calls (hosts the box must reach)

`api.anthropic.com` (AI fix/review paths), `api.stripe.com` +
`checkout.stripe.com` + `hooks.stripe.com` (billing),
`api.resend.com` (mail, until the MAIL_PROVIDER=tallrig flip),
`api.github.com` + `github.com` + `codeload.github.com` (App auth, repo
fetch, webhooks), `gitlab.com` (repo fetch), `merjax.com` (Signal Bus,
callbacks), `api.tallrig.com` (platform APIs), `registry.npmjs.org`
(publish checks), `api.indexnow.org` + `hn.algolia.com` (SEO/signals,
optional).

## Inbound (what must route to the app)

- Public site + API on the app port (the service binds `127.0.0.1:3000` on
  `gatetest-1`, behind Caddy; the old `10.0.1.1` bind belonged to box 161).
- Webhooks that MUST keep their public URLs: `/api/webhook` (GitHub App),
  `/api/events/push` (Merjax (formerly Gluecron) Signal Bus, HMAC), `/api/stripe-webhook`,
  `/api/heal/sentry-webhook`.
- Badge URLs embedded in customers' READMEs (`/api/badge/...`) can never
  break — same class as the gatetest.ai 301 rule.

## Systemd/box extras beyond the web unit

Everything under `scripts/deploy/systemd/` (regenerated 2026-10-10 — the
first version of this section listed only the secrets pair and would
have left a fresh box with no scheduler and no deploys):

- `gatetest-web.service` — the app itself (`infra/systemd/gatetest-web.service`, placed by `scripts/new-box/bootstrap.sh`).
- `gatetest-tick.timer` + `.service` — fires `/api/scan/worker/tick`
  (~2 min) and `gatetest-watches.timer` + `.service` — fires
  `/api/watches/tick` (~5 min): the two cron entry points above ARE these
  timers on the box.
- `gatetest-pull-deploy.timer` + `.service` +
  `gatetest-pull-deploy-onfailure.service` — the box-side pull deploy
  that actually ships every merge within ~8 min (ROADMAP KI #79); without
  it merges never reach production.
- The cross-product estate smoke probe is no longer a box timer (the
  `gatetest-empire-smoke` unit was removed 2026-11-21): it runs from
  `.gluecron/workflows/estate-probe.yml`.
- `gatetest-secrets-apply.path` + `.service` (admin secrets panel apply
  chain — `scripts/deploy/install-secrets.sh`).
- The GitHub-side flow `deploy-box.yml` → `scripts/deploy/deploy-on-box.sh`
  (git pull, build on box with staging dir swap, restart `gatetest-web`).
