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
> tallrig-01 serves it with TLS and the DNS flip verdict says GO (cutover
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

Neon Postgres today (`@neondatabase/serverless`, `DATABASE_URL`); every
table self-creates via idempotent `CREATE TABLE IF NOT EXISTS` in its
store module — **no migration runner is needed to bring up a fresh DB**.
Tables (generated 2026-10-10):

`admin_step_up_attempts`, `audit_log`, `auth_login_failures`,
`auth_tokens`, `continuous_ai_ledger`, `continuous_subscriptions`,
`customers`, `dissent`, `external_integrations`, `feedback_events`,
`fix_recipes`, `fix_registry`, `fixes_log`, `installations`,
`marketplace_purchases`, `mcp_subscriptions`, `medic_actions`,
`medic_board`, `medic_controls`, `medic_runs`, `module_confidence`,
`notify_signups`, `platform_secret_audit`, `platform_secrets`,
`release_notifications`, `rule_suppressions`, `scan_fingerprint`,
`scan_history`, `scan_queue`, `usage_events`

Moving off Neon to tallrig-01's local PostgreSQL is cutover item 1 in
CLAUDE.md (needs a `pg`-class driver + data migration) — Craig-sequenced.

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
fetch, webhooks), `gitlab.com` (repo fetch), `gluecron.com` (Signal Bus,
callbacks), `api.tallrig.com` (platform APIs), `registry.npmjs.org`
(publish checks), `api.indexnow.org` + `hn.algolia.com` (SEO/signals,
optional).

## Inbound (what must route to the app)

- Public site + API on the app port (currently binds `10.0.1.1:3000` —
  cutover item 3 says move to loopback behind the Tallrig gateway).
- Webhooks that MUST keep their public URLs: `/api/webhook` (GitHub App),
  `/api/events/push` (Gluecron Signal Bus, HMAC), `/api/stripe-webhook`,
  `/api/heal/sentry-webhook`.
- Badge URLs embedded in customers' READMEs (`/api/badge/...`) can never
  break — same class as the gatetest.ai 301 rule.

## Systemd/box extras beyond the web unit

- `gatetest-secrets-apply.path` + `.service` (admin secrets panel apply
  chain — `scripts/deploy/install-secrets.sh`).
- The deploy flow: `deploy-box.yml` → `scripts/deploy/deploy-on-box.sh`
  (git pull, build on box with staging dir swap, restart `gatetest-web`).
