'use strict';
/**
 * The environment catalogue — ONE definition of which variables the website
 * deployment needs, how badly, and why.
 *
 * Moved here from website/app/api/status/route.ts (2026-09-30) so it can be
 * required by plain CommonJS: the admin secrets panel
 * (website/app/lib/secrets/panel.js), the node test suite and the catalogue
 * drift test cannot import a Next route file. /api/status and the admin
 * Overview checklist import these same arrays (Doctrine #4 — no second
 * hand-typed copy).
 *
 * Each list:
 *   REQUIRED  — absence BREAKS a core user flow (scan / auth / payment);
 *               drives /api/status `ready`.
 *   IMPORTANT — absence DEGRADES a feature.
 *   OPTIONAL  — purely optional integrations (names only; `why` lives in
 *               OPTIONAL_WHY so the existing string[] shape is unchanged).
 *   IGNORED   — names the code reads that are NOT deployment configuration
 *               for this website (runtime-injected, the engine reading a
 *               CUSTOMER's environment, tunables). Only the drift test reads
 *               it: a `process.env.X` in website/app or src that is in none
 *               of these lists fails the 'env catalogue drift' block in
 *               tests/admin-secrets-wiring.test.js.
 */

const { inspectEnvValue } = require('./env-placeholder');
const { aiModeByok, AI_BYOK_REASON } = require('./health-composite');
const { salesPaused } = require('./sales-pause');
const SALES_PAUSED_REASON = 'payments off by design: sales are paused';
// A REQUIRED payment-flow entry (per its `why`) is optional while sales are paused (lib/sales-pause.js).
const PAYMENT_FLOW_RE = /\bpayment\b/i;

// Vars whose absence BREAKS a core user flow (scan / auth / payment).
const REQUIRED = [
  { name: "ANTHROPIC_API_KEY", why: "AI review, auto-fix and watch diagnosis do not run without it" },
  { name: "DATABASE_URL", why: "no scan results, sessions, customers, or API keys persist" },
  { name: "SESSION_SECRET", why: "customer + admin login (OAuth) fails to encrypt sessions" },
  { name: "STRIPE_SECRET_KEY", why: "checkout / payment cannot be created" },
  // No NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: checkout is Stripe-hosted (a
  // server-created session + redirect); nothing loads Stripe.js, so nothing
  // reads the publishable key (envVars, 2026-09-13).
  { name: "NEXT_PUBLIC_BASE_URL", why: "redirect + callback URLs resolve wrong" },
];

// Vars whose absence DEGRADES a feature but doesn't break the core flow.
const IMPORTANT = [
  { name: "SENTRY_DSN", why: "server errors (scan worker, API routes) are not reported anywhere: a failing scan is silent until a customer writes in", function: "error reporting" },
  { name: "STRIPE_WEBHOOK_SECRET", why: "Stripe webhooks can't be verified (subscription lifecycle)", function: "payment webhooks" },
  { name: "GITHUB_CLIENT_ID", why: "customer 'Sign in with GitHub' disabled", function: "sign-in with GitHub" },
  { name: "GITHUB_CLIENT_SECRET", why: "pairs with GITHUB_CLIENT_ID", function: "sign-in with GitHub" },
  { name: "GOOGLE_CLIENT_ID", why: "customer 'Continue with Google' returns 503 (login modal button dead)", function: "sign-in with Google" },
  { name: "GOOGLE_CLIENT_SECRET", why: "pairs with GOOGLE_CLIENT_ID — needed for the Google token exchange", function: "sign-in with Google" },
  { name: "GATETEST_ADMIN_PASSWORD", why: "admin console password login disabled ('Admin access is not configured')", function: "operator sign-in" },
  { name: "CRON_SECRET", why: "background cron jobs (watch tick, scan worker) exit early in prod", function: "scheduled jobs" },
  { name: "RESEND_API_KEY", why: "MCP API-key emails can't send — subscriber pays, key never arrives (webhook 500s until set)", function: "e-mail delivery" },
  { name: "TALLRIG_BASE_URL", why: "runtime-scan dispatch to the Tallrig worker tier disabled — /web and /wp scans ship static probes only", function: "live-site scan worker" },
  { name: "TALLRIG_API_TOKEN", why: "pairs with TALLRIG_BASE_URL — Tallrig rejects unauthenticated dispatch", function: "live-site scan worker" },
  { name: "TALLRIG_DISPATCH_SECRET", why: "pairs with TALLRIG_BASE_URL — signs outbound jobs and verifies Tallrig's result callbacks", function: "live-site scan worker" },
  { name: "TALLRIG_PUSH_SECRET", why: "Tallrig's deploy-event push to POST /api/integrations/tallrig/events is refused with 503 — the admin never hears about Tallrig-side deploys. Issued by Tallrig when the push endpoint is registered", function: "deploy notifications" },
  { name: "GATETEST_RECIPE_STORE_TOKEN", why: "fix-recipe WRITES (PUT) and READS (GET /api/recipes) are refused with 503 until set (reads answer 401 without it; the feed is never public) — the flywheel cannot learn from CLI fixes; must equal the token CLI users set as GATETEST_RECIPE_STORE_TOKEN", function: "fix-recipe learning" },
  // ── Gluecron: the PREFERRED git host (Craig 2026-08-29 — customers may use
  // GitHub, but we steer them to Gluecron). These were classified "purely
  // optional" while GitHub was the only door, which is no longer true: this
  // is now the host we actively want customers on, so its ingress going dark
  // has to be visible here. Confirmed dead in production on 2026-08-29 —
  // POST /api/events/push returned 503 and nothing in this probe said so.
  { name: "MERJAX_EMITTER_SECRET", why: "(alias GLUECRON_EMITTER_SECRET) the Merjax push ingress (POST /api/events/push) fails closed with 503 — every push from our PREFERRED git host is rejected, so no scan is ever queued for a Merjax customer", function: "Merjax push events" },
  { name: "MERJAX_BASE_URL", why: "(alias GLUECRON_BASE_URL) Merjax API base URL (defaults to https://merjax.com) — set it explicitly when pointing at a non-default deployment", function: "Merjax repository reads" },
  { name: "MERJAX_API_TOKEN", why: "(alias GLUECRON_API_TOKEN) no Merjax PAT means repo reads fall back to a GitHub token, and private Merjax repos cannot be scanned at all", function: "Merjax repository reads" },
  { name: "MERJAX_OAUTH_CLIENT_ID", why: "(alias GLUECRON_OAUTH_CLIENT_ID) customer 'Sign in with Merjax' button is absent from /login until set (the OAuth app is registered at merjax.com/settings/applications with redirect URI {NEXT_PUBLIC_BASE_URL}/api/auth/gluecron/callback)", function: "sign-in with Merjax" },
  // ── The GitHub App credentials. Previously listed ONLY in the extras array
  // handed to findPlaceholders, so they could be reported as fake while no
  // classified list contained them — nothing could act on the finding.
  // IMPORTANT, not REQUIRED, and deliberately so: a Gluecron-only deployment
  // legitimately has no GitHub App, and flipping `ready` false there would be
  // the same over-correction this file just fixed in the other direction.
  { name: "GATETEST_APP_ID", why: "GitHub App JWT cannot be minted — commit statuses, PR comments, and the App-installed fix path all fail", function: "GitHub App" },
  { name: "GATETEST_PRIVATE_KEY", why: "pairs with GATETEST_APP_ID. Confirmed dead in production 2026-08-31: the pasted documentation example was still in place, GitHub returned 401 Bad credentials, and EVERY private-repo scan 502'd on both hosts", function: "GitHub App" },
  // ── The admin secrets panel's own master key (docs/ops/secrets-panel.md).
  // Lives ONLY in the box's app env file, typed by the owner — it is a
  // reserved name the panel can never store (website/app/lib/secrets/reserved.js).
  { name: "GATETEST_SECRETS_MASTER_KEY", why: "admin secrets panel is read-only ('store unavailable') — nothing can be stored, revealed or applied from /admin/secrets until a dedicated 32-byte key is set (openssl rand -base64 32)", function: "secrets store" },
];

// Purely optional integrations.
const OPTIONAL = [
  "GATETEST_BYOK_API_KEY", "GATETEST_EVIDENCE_HMAC_SECRET", "GATETEST_PR_BASE", "GATETEST_PR_HEAD",
  "GATETEST_ENGINE_RESCAN", "GATETEST_ENGINE_FIX_RESCANS",
  "GATETEST_APP_TRUST", "GATETEST_APP_TRUSTED_REPOS", "GATETEST_APP_GIT_BASE",
  "GATETEST_CONSOLE", "GATETEST_MAIL_CAPTURE_DIR",
  "SLACK_WEBHOOK_URL",
  "GATETEST_SHARE_SIGNING_KEY",
  "GITLAB_CLIENT_ID", "GITLAB_CLIENT_SECRET",
  // Gluecron sign-in works as a public client (PKCE only) without these two;
  // the secret adds client_secret_post, the base URL re-points the OAuth
  // server away from MERJAX_BASE_URL / https://merjax.com.
  "MERJAX_OAUTH_CLIENT_SECRET", "MERJAX_OAUTH_BASE_URL",
  "SENTRY_AUTH_TOKEN", "DATADOG_API_KEY", "ROLLBAR_READ_TOKEN",
  "GATETEST_FIX_MODEL", "CONTINUOUS_AI_BUDGET_USD",
  "GATETEST_HOSTED_PARALLEL", "GATETEST_DB_DRIVER", "GATETEST_DB_POOL_MAX", "GATETEST_DB_CONNECT_TIMEOUT_MS", "GATETEST_DB_IDLE_TIMEOUT_MS", "GATETEST_DB_STATEMENT_TIMEOUT_MS",
  "GATETEST_SCAN_CONCURRENCY", "GATETEST_QUEUE_PAUSED", "GATETEST_TENANT_DAILY_SCAN_QUOTA", "GATETEST_WORKER_SHARDS", "GATETEST_SCAN_QUEUE_SHARD_COUNT", "GATETEST_SCAN_QUEUE_NOTIFY", "GATETEST_ENGINE_WORKER_HEAP_MB",
  // Added 2026-09-30 by the catalogue drift test: credentials the web app
  // already reads that no list named, so the secrets panel could not show them.
  "GITHUB_WEBHOOK_SECRET", "GITHUB_MARKETPLACE_WEBHOOK_SECRET",
  "GITHUB_TOKEN", "GATETEST_GITHUB_TOKEN", "GITHUB_OAUTH_REDIRECT_URI",
  "MERJAX_CALLBACK_SECRET", "MERJAX_CALLBACK_URL",
  "MERJAX_FEEDBACK_TOKEN",
  "MERJAX_PAT", "PULL_DEPLOY_GLUECRON_TOKEN_FILE", // retired-ok: compatibility env name
  "GATETEST_INTERNAL_TOKEN", "GATETEST_INTERNAL_API_KEY",
  "INTEGRATIONS_SECRET", "INDEXNOW_KEY",
  "AI_BASE_URL", "AI_API_KEY",
  "SENTRY_CLIENT_ID", "SENTRY_CLIENT_SECRET", "SENTRY_WEBHOOK_SECRET_HEAL",
  "SLACK_SIGNING_SECRET", "RESEND_FROM", "GATETEST_ADMIN_USERNAMES", "GATETEST_ADMIN_EMAILS",
  "GATETEST_ADMIN_TOTP_SECRET", "GATETEST_ADMIN_RECOVERY_CODES",
  "GATETEST_STATUS_TOKEN", "CONTROL_AUDIT_KEY",
  "GATETEST_SECRETS_MASTER_KEY_NEXT",
  // The sales switch (lib/sales-pause.js) — listed so the panel shows and sets it.
  "GATETEST_SALES_PAUSED", "GATETEST_AI_MODE",
  // Added 2026-10-01: read through an injected `env` object or platformEnv(),
  // which the drift test could not see until then — TALLRIG_PUSH_SECRET was
  // read in production and listed nowhere.
  "TALLRIG_PUSH_KEY_ID", "TALLRIG_API_KEY", "MAIL_PROVIDER", "MAIL_FROM",
  "GATETEST_HMAC_SECRET", "GATETEST_ADMIN_ORGS",
  "SENTRY_ORG", "SENTRY_PROJECT", "DATADOG_APP_KEY", "DD_SITE", "DD_SERVICE",
  // The GateTest Ops iPhone app's push sender (lib/ops-app/apns.js, 2026-10-22).
  "APNS_KEY_P8", "APNS_KEY_ID", "APNS_TEAM_ID", "APNS_BUNDLE_ID",
  // The medic surgeon rung's own caps (KI #119 rung a, lib/medic/budget.js).
  // Read through the medic's injected `env`; listed here, not in IGNORED,
  // so the secrets panel can show and set them: unset DISABLES the rung.
  "GATETEST_MEDIC_DAILY_AI_BUDGET_USD", "GATETEST_MEDIC_SURGEON_MAX_PER_SWEEP", "GATETEST_MEDIC_SURGEON_REPO",
  // The support agent's own caps (lib/support/budget.js). Read through the
  // agent's injected `env`; unset cap means the agent never calls a model.
  "GATETEST_SUPPORT_DAILY_AI_BUDGET_USD", "GATETEST_SUPPORT_MAX_MODEL_CALLS_PER_CONVERSATION", "GATETEST_SUPPORT_MAX_MODEL_CALLS_PER_IP_PER_DAY",
  "GATETEST_SUPPORT_MAX_ESCALATIONS_PER_CONVERSATION", "GATETEST_SUPPORT_MAX_ESCALATIONS_PER_IP_PER_DAY",
  "GATETEST_SUPPORT_RETENTION_DAYS",
  "GATETEST_SUPPORT_AGENT_ENABLED", "GATETEST_SUPPORT_MAX_TICKETS_PER_DAY", "GATETEST_SUPPORT_MAX_TICKETS_PER_IP_PER_DAY",
  "GATETEST_SUPPORT_MAX_TURNS_PER_TICKET",
  // Which forwarded-for entry is the client (lib/client-ip.js, read from
  // the repo-root lib/, so the drift walk below does not see it —
  // tests/client-ip.test.js pins these two names instead).
  "GATETEST_TRUSTED_PROXY_HOPS", "GATETEST_TRUSTED_PROXY_CIDRS",
  "GATETEST_ESTATE_INTAKE_TOKENS", "GATETEST_ESTATE_SUBMIT_TOKEN", "GATETEST_ESTATE_SUBMIT_REPO",
];

// One `why` per OPTIONAL name — the secrets panel shows it next to the row.
// An array of { name, why } like REQUIRED / IMPORTANT, not a name-keyed
// object: `SOME_SECRET: "text"` reads as a hardcoded credential to the
// secrets module (and to every other scanner a customer runs on this repo).
const OPTIONAL_WHY_LIST = [
  { name: "GATETEST_PR_BASE", why: "names the PR base ref for diff-only blocking (GT-C.14): findings new in the diff block, legacy findings are advisory; unset outside a PR run means no diff scope and every finding blocks" },
  { name: "GATETEST_PR_HEAD", why: "names the PR head ref paired with GATETEST_PR_BASE for diff-only blocking (GT-C.14); defaults to HEAD" },
  { name: "GATETEST_EVIDENCE_HMAC_SECRET", why: "keyed HMAC key (16+ chars) that hashes IP, e-mail and user-agent before they enter the refund evidence ledger; unset, evidence hashing fails closed" },
  { name: "GATETEST_BYOK_API_KEY", why: "customer BYOK API key read first by the demote-only AI referee (ADR-034 section 9); unset leaves findings labelled not_refereed" },
  { name: "GATETEST_ENGINE_RESCAN", why: "set to 1 to enable ADR-026 engine-fix rescans on open PR heads after a new engine release; defaults off (dark Stage 1)" },
  { name: "GATETEST_ENGINE_FIX_RESCANS", why: "compatibility flag alias for GATETEST_ENGINE_RESCAN (ADR-026 Stage 1 engine-fix rescans); defaults off" },
  { name: "GATETEST_APP_TRUST", why: "set to trusted to run EVERY repository's scan unsandboxed on the hosted GitHub App server (src/app-server.js); unset, every repository is UNTRUSTED and sandboxed, the safe default" },
  { name: "GATETEST_APP_TRUSTED_REPOS", why: "comma-separated owner/name list the hosted GitHub App server runs unsandboxed; unset, no repository is trusted (src/app-server.js)" },
  { name: "GATETEST_APP_GIT_BASE", why: "git host base URL the hosted GitHub App server clones from; unset keeps https://github.com (src/app-server.js)" },
  { name: "GATETEST_CONSOLE", why: "set to 1 to serve the Mission Control console at /admin (the legacy admin moves to /admin/legacy); unset or anything else keeps the legacy admin and 404s the console routes (ADR-008)" },
  { name: "GATETEST_SHARE_SIGNING_KEY", why: "signs playground share links; unset, a key derived from SESSION_SECRET signs them" },
  { name: "GATETEST_SALES_PAUSED", why: "the sales switch: paid checkout is CLOSED unless this is exactly 0 — unset keeps every paid plan off sale (Craig 2026-10-01)" },
  { name: "GATETEST_AI_MODE", why: "set to byok to declare server AI off on purpose (customers bring their own key): with no server key the health check reads not-checked instead of down and readiness does not require the key; unset or anything else keeps a missing key a failure" },
  { name: "TALLRIG_PUSH_KEY_ID", why: "pairs with TALLRIG_PUSH_SECRET — when set, a Tallrig push whose X-Tallrig-Key-Id differs is refused (key rotation)" },
  { name: "TALLRIG_API_KEY", why: "Tallrig platform mail transport bearer (MAIL_PROVIDER=tallrig) — falls back to TALLRIG_API_TOKEN when unset" },
  { name: "MAIL_PROVIDER", why: "which service sends e-mail: 'resend' or 'tallrig' — unset sends through Resend while RESEND_API_KEY is set" },
  { name: "GATETEST_MAIL_CAPTURE_DIR", why: "test-only directory for MAIL_PROVIDER=capture (GT-C.28 Sandbox proof): one JSON file per message, never sent; refused when NODE_ENV=production, unset reports NOT CHECKED" },
  { name: "MAIL_FROM", why: "From-address for outgoing mail — unset uses watchdog@ on the site domain" },
  { name: "GATETEST_HMAC_SECRET", why: "alternative to MERJAX_CALLBACK_SECRET: signs scan-result callbacks to Merjax with X-GateTest-Signature" },
  { name: "GATETEST_ADMIN_ORGS", why: "admin allowlist by GitHub org: members of these orgs pass the admin GitHub sign-in" },
  { name: "SENTRY_ORG", why: "pairs with SENTRY_AUTH_TOKEN — which Sentry org production-error correlation reads" },
  { name: "SENTRY_PROJECT", why: "pairs with SENTRY_AUTH_TOKEN — which Sentry project production-error correlation reads" },
  { name: "DATADOG_APP_KEY", why: "pairs with DATADOG_API_KEY — Datadog requires both to read errors" },
  { name: "DD_SITE", why: "Datadog site (e.g. datadoghq.eu) — unset uses datadoghq.com" },
  { name: "DD_SERVICE", why: "Datadog service name to read errors for" },
  { name: "APNS_KEY_P8", why: "Ops app push: the Apple .p8 auth key (PEM) — unset, alerts to the iPhone app are reported not-configured instead of sent" },
  { name: "APNS_KEY_ID", why: "pairs with APNS_KEY_P8 — the 10-character key id shown beside the key in the Apple developer portal" },
  { name: "APNS_TEAM_ID", why: "pairs with APNS_KEY_P8 — the 10-character Apple team id" },
  { name: "APNS_BUNDLE_ID", why: "Ops app push topic — unset uses io.gatetest.ops" },
  { name: "SLACK_WEBHOOK_URL", why: "scan-result notifications to Slack are skipped" },
  { name: "GITLAB_CLIENT_ID", why: "customer 'Sign in with GitLab' disabled" },
  { name: "GITLAB_CLIENT_SECRET", why: "pairs with GITLAB_CLIENT_ID" },
  { name: "MERJAX_OAUTH_CLIENT_SECRET", why: "Merjax sign-in runs as a public PKCE client without it (still works)" },
  { name: "MERJAX_OAUTH_BASE_URL", why: "re-points Merjax OAuth away from MERJAX_BASE_URL — unset means the default host" },
  { name: "SENTRY_AUTH_TOKEN", why: "production-error correlation (src/core/production-errors.js) skips Sentry" },
  { name: "DATADOG_API_KEY", why: "production-error correlation skips Datadog" },
  { name: "ROLLBAR_READ_TOKEN", why: "production-error correlation skips Rollbar" },
  { name: "GATETEST_FIX_MODEL", why: "fix model override — unset uses the engine default" },
  { name: "CONTINUOUS_AI_BUDGET_USD", why: "Continuous tier monthly AI allowance — unset defaults to 10 USD" },
  { name: "GATETEST_DB_DRIVER", why: "force the database driver (neon or pg) instead of letting DATABASE_URL's host choose it (db-driver.js); unset = by host, a Neon host uses the Neon driver, any other postgres:// URL the pg pool" },
  { name: "GATETEST_HOSTED_PARALLEL", why: "opt-in bounded parallel module execution in the hosted engine: a positive integer (max 32) is the concurrency; unset keeps modules serial (measured no speedup on one thread, 2026-11-20)" },
  { name: "GATETEST_DB_POOL_MAX", why: "pg pool size when DATABASE_URL is the box's own PostgreSQL — positive integer, default 10; ignored on Neon" },
  { name: "GATETEST_DB_CONNECT_TIMEOUT_MS", why: "pg pool: how long to wait for a connection before the query fails visibly — default 10000; ignored on Neon" },
  { name: "GATETEST_DB_IDLE_TIMEOUT_MS", why: "pg pool: how long an idle connection is kept — default 30000; ignored on Neon" },
  { name: "GATETEST_DB_STATEMENT_TIMEOUT_MS", why: "pg pool: server-side statement_timeout so a stuck query frees its connection — default 30000; ignored on Neon" },
  { name: "GATETEST_ENGINE_WORKER_HEAP_MB", why: "--max-old-space-size of one hosted engine child process, in MB (default 512, scan-memory-budget.js) — never above what fits the web unit's MemoryMax at the configured scan slots; a repository past it is reported not checked (engine:out-of-memory), the site is not affected; a bad value uses the default" },
  { name: "GATETEST_SCAN_CONCURRENCY", why: "hosted scans the box runs at once (scan_slots in scan-queue-store.js) — unset, blank or invalid uses 2, values above 32 are clamped; a bad value never stops the queue" },
  { name: "GITHUB_WEBHOOK_SECRET", why: "GitHub App webhook deliveries (/api/webhook) are refused with 503 — no push/PR scans from GitHub" },
  { name: "GITHUB_MARKETPLACE_WEBHOOK_SECRET", why: "GitHub Marketplace purchase webhook fails closed with 503" },
  { name: "GITHUB_TOKEN", why: "server GitHub token for fleet scans, build status and the watch tick (GATETEST_GITHUB_TOKEN is tried first in some routes)" },
  { name: "GATETEST_GITHUB_TOKEN", why: "preferred server GitHub token for the fleet routes and gluecron-client's GitHub fallback — falls back to GITHUB_TOKEN (the Sentry heal webhook stopped reading it on 2026-10-24: it observes, the medic acts)" },
  { name: "GATETEST_MEDIC_DAILY_AI_BUDGET_USD", why: "the medic's OWN daily AI cap in USD for the surgeon rung (KI 119 rung a) — unset means the rung is disabled with reason 'medic AI budget not configured'; it sits under GATETEST_DAILY_API_BUDGET_USD, never beside it" },
  { name: "GATETEST_MEDIC_SURGEON_MAX_PER_SWEEP", why: "observed production errors the surgeon rung diagnoses per sweep — unset uses the default in website/app/lib/medic/budget.js (DEFAULT_SURGEON_MAX_PER_SWEEP)" },
  { name: "GATETEST_MEDIC_SURGEON_REPO", why: "owner/repo on Merjax the surgeon rung opens draft PRs against — unset uses the code of record (DEFAULT_SURGEON_REPO in website/app/lib/medic/budget.js)" },
  { name: "GATETEST_SUPPORT_DAILY_AI_BUDGET_USD", why: "the support agent's OWN daily AI cap in USD (lib/support/budget.js) — unset means the agent makes no model call at all: it answers from the generated fact sheet only and hands the conversation to a person; it sits under GATETEST_DAILY_API_BUDGET_USD, never beside it" },
  { name: "GATETEST_SUPPORT_MAX_TURNS_PER_TICKET", why: "maximum user turns allowed per support conversation/ticket (lib/support/policy.js, GT-F.14) — defaults to 20; invalid or non-positive values fail closed (misconfigured)" },
  { name: "GATETEST_SUPPORT_MAX_MODEL_CALLS_PER_CONVERSATION", why: "model calls one support conversation may make — unset uses DEFAULT_MAX_CALLS_PER_CONVERSATION in website/app/lib/support/budget.js; past it the agent answers from the fact sheet only" },
  { name: "GATETEST_SUPPORT_MAX_MODEL_CALLS_PER_IP_PER_DAY", why: "model calls one client IP may cause per UTC day across its support conversations — unset uses DEFAULT_MAX_CALLS_PER_IP_PER_DAY in website/app/lib/support/budget.js" },
  { name: "GATETEST_SUPPORT_MAX_ESCALATIONS_PER_CONVERSATION", why: "escalation-tier model calls one support conversation may make — unset uses DEFAULT_MAX_ESCALATIONS_PER_CONVERSATION in website/app/lib/support/budget.js; past it a hard question is answered from the fact sheet and handed to a person" },
  { name: "GATETEST_SUPPORT_MAX_ESCALATIONS_PER_IP_PER_DAY", why: "escalation-tier model calls one client IP may cause per UTC day — unset uses DEFAULT_MAX_ESCALATIONS_PER_IP_PER_DAY in website/app/lib/support/budget.js" },
  { name: "GATETEST_SUPPORT_AGENT_ENABLED", why: "the support agent's privacy gate (lib/support/chat-handler.js) — unless exactly 1, the chat answers statelessly from the fact sheet and stores nothing (no conversation, no ticket, no model call); set it only once the privacy text and a retention window exist" },
  { name: "GATETEST_SUPPORT_MAX_TICKETS_PER_DAY", why: "support@ hand-off tickets the agent may send per UTC day in total — unset uses DEFAULT_MAX_TICKETS_PER_DAY in website/app/lib/support/budget.js; past it the reply gives the address instead" },
  { name: "GATETEST_SUPPORT_MAX_TICKETS_PER_IP_PER_DAY", why: "support@ hand-off tickets one client may cause per UTC day — unset uses DEFAULT_MAX_TICKETS_PER_IP_PER_DAY in website/app/lib/support/budget.js" },
  { name: "GATETEST_SUPPORT_RETENTION_DAYS", why: "days a support conversation is kept after its last message (lib/support/store.js) — unset keeps everything; maintenance-tick.js schedules the purge only once Craig sets the window" },
  { name: "GITHUB_OAUTH_REDIRECT_URI", why: "admin GitHub OAuth redirect override — unset derives it from NEXT_PUBLIC_BASE_URL" },
  { name: "MERJAX_CALLBACK_SECRET", why: "bearer for the scan-result callback to Merjax — without it (or MERJAX_CALLBACK_URL) the callback is skipped" },
  { name: "MERJAX_CALLBACK_URL", why: "where scan results are posted back to Merjax — unset skips the callback" },
  { name: "MERJAX_FEEDBACK_TOKEN", why: "dedicated Merjax issue-write token for customer feedback and false-positive escalation on ccantynz/gatetest (website/app/lib/feedback-escalation.js, ADR-007) — falls back to MERJAX_API_TOKEN / MERJAX_TOKEN; when none is set, feedback is stored and escalation reports not_checked" },
  { name: "MERJAX_PAT", why: "(alias GLUECRON_PAT) read-only Merjax token for scripts/ops/deploy-lag.js and the deploy-lag field of /api/platform-status; unset makes that field not_checked (no_forge_token), never ok" }, // retired-ok: compatibility env name
  { name: "PULL_DEPLOY_GLUECRON_TOKEN_FILE", why: "path of the read-only Merjax token file the pull-deploy script also reads (default /etc/gatetest/gluecron-ci-read.token); deploy-lag falls back to it when MERJAX_PAT is unset" }, // retired-ok: compatibility env name
  { name: "GATETEST_INTERNAL_TOKEN", why: "internal /api/fixes and /api/releases/notify fall back to the admin password as their bearer" },
  { name: "GATETEST_INTERNAL_API_KEY", why: "Slack events route calls the scan API without an Authorization bearer" },
  { name: "INTEGRATIONS_SECRET", why: "external integration credentials cannot be encrypted — the integrations store refuses to save" },
  { name: "INDEXNOW_KEY", why: "IndexNow search-engine submission disabled" },
  { name: "AI_BASE_URL", why: "operator AI gateway base URL (https or loopback http bridge); unset uses the default provider endpoint" },
  { name: "AI_API_KEY", why: "optional bearer credential paired with AI_BASE_URL; omitted when talking to an unauthenticated loopback bridge" },
  { name: "SENTRY_CLIENT_ID", why: "Sentry integration OAuth connect disabled" },
  { name: "SENTRY_CLIENT_SECRET", why: "pairs with SENTRY_CLIENT_ID" },
  { name: "SENTRY_WEBHOOK_SECRET_HEAL", why: "Sentry self-heal webhook deliveries cannot be verified" },
  { name: "SLACK_SIGNING_SECRET", why: "Slack events route cannot verify requests" },
  { name: "RESEND_FROM", why: "legacy From-address name for outgoing mail (MAIL_FROM is preferred)" },
  { name: "GATETEST_ADMIN_USERNAMES", why: "admin allowlist: GitHub logins for the admin GitHub OAuth; an entry with @ counts as an admin email — empty means nobody gets in that way" },
  { name: "GATETEST_ADMIN_EMAILS", why: "admin allowlist by email: a Google / GitHub / Merjax / email+password sign-in whose provider-verified address is listed opens /admin — unset means only the password or the GitHub admin login do" },
  { name: "CONTROL_AUDIT_KEY", why: "Mission Control audit chain key (HMAC-SHA256, at least 16 characters) — unset means every console action and console login is refused as not_checked, because an unaudited change must not happen" },
  { name: "GATETEST_ADMIN_TOTP_SECRET", why: "secrets-panel step-up by authenticator code is off — the admin password (or a recovery code) is the only proof" },
  { name: "GATETEST_ADMIN_RECOVERY_CODES", why: "secrets-panel step-up by recovery code is off (comma-separated hashes of single-use codes)" },
  { name: "GATETEST_STATUS_TOKEN", why: "optional total lock in front of /api/status" },
  { name: "GATETEST_SECRETS_MASTER_KEY_NEXT", why: "only during a master-key rotation: new writes use it, reads accept both (docs/ops/secrets-panel.md)" },
  { name: "GATETEST_TRUSTED_PROXY_HOPS", why: "how many proxies WE run in front of the app (lib/client-ip.js) — the client IP for every rate limit and the admin lockout is that many entries from the RIGHT of the forwarded-for chain; unset means 1 (the box's front door, Caddy, alone; Cloudflare DNS-only). Accepted 1-16; 0 or anything else is refused (warning) and 1 is used. Set 2 only if a second proxy of ours (a gateway in front of Caddy, or Cloudflare proxying) appends too" },
  { name: "GATETEST_TRUSTED_PROXY_CIDRS", why: "alternative to the hop count: comma list of our proxies' addresses/CIDRs (e.g. a CDN's published ranges); the forwarded-for chain is walked from the right past them. When set it replaces GATETEST_TRUSTED_PROXY_HOPS; unset uses the hop count" },
  { name: "GATETEST_QUEUE_PAUSED", why: "emergency scan-queue kill switch (KI 129, website/app/lib/scan-queue-pause.js) — unset or 0 lets workers claim normally (subject to the database scan_queue_paused control); 1/true/on/paused pauses claiming immediately with not checked: paused and never drops queued jobs" },
  { name: "GATETEST_TENANT_DAILY_SCAN_QUOTA", why: "per-tenant UTC daily scan admission quota enforced in scan-queue-store.js enqueueScan (GT-S.22) — unset/blank leaves daily quota unconfigured; non-negative integer caps per-owner daily scans (429 not_checked when exceeded); invalid values fail closed (503 not_checked)" },
  { name: "GATETEST_WORKER_SHARDS", why: "opt-in comma-separated shard ids (0..1023, max 1024 entries) scoping /api/scan/worker/tick claims via claimNextJobInShards (GT-S.23) — unset keeps unscoped claiming; malformed values fail closed (503 not_checked)" },
  { name: "GATETEST_SCAN_QUEUE_SHARD_COUNT", why: "opt-in shard count (1..1024) for scan-queue-store.js enqueueScan to populate scan_queue.shard_key and metadata.shardKey (GT-S.23) — unset leaves rows unsharded; malformed values fail closed" },
  { name: "GATETEST_SCAN_QUEUE_NOTIFY", why: "opt-in PG LISTEN/NOTIFY wake-up switch for scan-queue-store.js enqueueScan (GT-F.120) — unset keeps single-statement enqueue; =1 emits standalone post-commit SELECT pg_notify after INSERT unless notify:false is passed" },
  { name: "GATETEST_ESTATE_INTAKE_TOKENS", why: "ADR-027 daily estate full-scan intake: JSON list/map of per-repo bearer tokens, bound repos, and HMAC signing keys for POST /api/estate/intake; unset fails closed (503 not_checked) unless GATETEST_ESTATE_SUBMIT_TOKEN is set" },
  { name: "GATETEST_ESTATE_SUBMIT_TOKEN", why: "ADR-027 single-repo fallback bearer token for POST /api/estate/intake paired with GATETEST_ESTATE_SUBMIT_REPO and GATETEST_REPORT_SIGNING_KEY; unset leaves intake disabled unless GATETEST_ESTATE_INTAKE_TOKENS is set" },
  { name: "GATETEST_ESTATE_SUBMIT_REPO", why: "bound owner/repo (or comma-separated list) for GATETEST_ESTATE_SUBMIT_TOKEN on POST /api/estate/intake; unset rejects all single-token submissions as repo-not-in-scope" },
];
const OPTIONAL_WHY = Object.freeze(Object.fromEntries(OPTIONAL_WHY_LIST.map((v) => [v.name, v.why])));

// Older env names still honored by the code that reads the canonical var
// (vapron-dispatch.js reads TALLRIG_* → VAPRON_* → CRONTECH_* through
// platform-config). A var counts as set when either the canonical name or
// any alias is set — otherwise this probe would report "missing" for a
// deployment that actually works. TALLRIG_* is canonical since the rename
// (Craig 2026-09-14); VAPRON_* is the pre-rename name a not-yet-flipped box
// still carries, CRONTECH_* the one before that.
const ALIASES = {
  TALLRIG_BASE_URL: ["VAPRON_BASE_URL", "CRONTECH_BASE_URL"],
  TALLRIG_API_TOKEN: ["VAPRON_API_TOKEN", "CRONTECH_API_TOKEN"],
  TALLRIG_DISPATCH_SECRET: ["VAPRON_DISPATCH_SECRET", "CRONTECH_DISPATCH_SECRET"],
  TALLRIG_API_KEY: ["VAPRON_API_KEY", "CRONTECH_API_KEY"],
  // gluecron-callback.js reads either name of each pair (one-definition merge
  // of the .ts and .js callbacks, which had each used one of them).
  MERJAX_CALLBACK_SECRET: ["GLUECRON_CALLBACK_SECRET", "GATETEST_CALLBACK_SECRET"],
  MERJAX_CALLBACK_URL: ["GLUECRON_CALLBACK_URL", "MERJAX_URL", "GLUECRON_URL"],
  // The Merjax rename (Craig 2026-11-10): MERJAX_* is canonical, the GLUECRON_* name still works
  // (git-host-config.js merjaxEnv), so a box that has not renamed its variables stays "set".
  MERJAX_EMITTER_SECRET: ["GLUECRON_EMITTER_SECRET"],
  MERJAX_BASE_URL: ["GLUECRON_BASE_URL"],
  MERJAX_API_TOKEN: ["GLUECRON_API_TOKEN", "MERJAX_TOKEN", "GLUECRON_TOKEN"],
  MERJAX_FEEDBACK_TOKEN: ["GLUECRON_FEEDBACK_TOKEN"], // retired-ok: compatibility env alias
  MERJAX_API_URL: ["GLUECRON_API_URL"],
  MERJAX_OAUTH_CLIENT_ID: ["GLUECRON_OAUTH_CLIENT_ID"],
  MERJAX_OAUTH_CLIENT_SECRET: ["GLUECRON_OAUTH_CLIENT_SECRET"],
  MERJAX_OAUTH_BASE_URL: ["GLUECRON_OAUTH_BASE_URL"],
  MERJAX_STATUS_URL: ["GLUECRON_STATUS_URL"],
};

/**
 * Names the code reads that are deliberately NOT in the catalogue, grouped by
 * reason. Read only by the 'env catalogue drift' block in
 * tests/admin-secrets-wiring.test.js.
 */
const IGNORED = [
  {
    reason: 'git hardening variables WE SET on a child git process for untrusted repositories (src/core/untrusted-git.js); never read from the operator environment and never secrets',
    names: ['GIT_ALLOW_PROTOCOL', 'GIT_NO_LAZY_FETCH'],
  },
  {
    reason: 'injected by the runtime / build / CI, never set by an operator in the app env file',
    names: ['NODE_ENV', 'PORT', 'HOME', 'VERCEL_ENV', 'APP_VERSION', 'GIT_COMMIT', 'GITHUB_ACTIONS',
      'GITHUB_REPOSITORY', 'GITHUB_WORKSPACE', 'GITHUB_SHA', 'PULL_DEPLOY_STATUS_FILE', 'GATETEST_BACKUP_DIR', 'GATETEST_MIGRATE_DUMP_TIMEOUT_S',
      'GITHUB_RUN_ID', 'GITHUB_SERVER_URL', 'GITHUB_API_URL', 'GITHUB_EVENT_NAME', 'GITHUB_EVENT_PATH', 'GITHUB_BASE_REF', 'CI', 'CI_PROJECT_PATH', 'CI_SERVER_URL', 'CI_PIPELINE_URL', 'CI_PROJECT_ID', 'CI_API_V4_URL', 'CI_MERGE_REQUEST_IID', 'GATETEST_GITLAB_TOKEN',
      'NO_COLOR', 'FORCE_COLOR', 'NODE_TEST_CONTEXT', 'GATETEST_BUILD_COMMIT',
      // Set by scripts/run-tests.js per test file so test runs never write
      // into the flywheel store the nightly trainer reads (src/core/telemetry-home.js).
      'GATETEST_TELEMETRY_DIR',
      // Node's own extra-CA variable, read (never set) by src/core/tls-intercept.js
      // to tell a local intercepting proxy's certificate from the site's.
      'NODE_EXTRA_CA_CERTS',
      // libpq's own startup options variable, read (never set) by website/app/lib/migrate/snapshot.js
      // to fail closed when session/role GUC overrides could diverge from pg_dump.
      'PGOPTIONS',
      // E2E/Sandbox-only flags (never set in production): fake upstreams (e2e-env.ts -> visible.js) and
      // test-key-only Stripe ToS opt-in for unactivated Sandboxes (consent-receipt.js; live keys stay fail-closed).
      'GATETEST_E2E_FAKE_UPSTREAMS', 'GATETEST_SANDBOX_SKIP_STRIPE_TOS',
      // The CI runner's temp dir and the nightly mutation workflow's journal file (src/core/suite-sandbox.js).
      'RUNNER_TEMP', 'GATETEST_MUTATION_JOURNAL',
      // Handed to one CI-fixer run by its dispatcher (src/core/ci-fix-spend.js): the failed run's id and head commit, and the
      // run-scoped address and one-time token that run reports its AI spend to. Set per job, never by an operator.
      'WORKFLOW_RUN_ID', 'CI_FIX_HEAD_SHA', 'CI_FIX_RECONCILE_URL', 'CI_FIX_RECONCILE_TOKEN'],
  },
  {
    reason: "read by the scan engine (src/) from the CUSTOMER's environment when they run the CLI — not configuration of this website",
    names: ['ADMIN_TOKEN', 'API_BASE_URL', 'CF_API_TOKEN', 'CF_ZONE_ID', 'VERCEL_TOKEN', 'GH_TOKEN',
      'SLACK_BOT_TOKEN', 'SLACK_CHANNEL', 'GATETEST_AI_GUARDRAILS_ENDPOINT', 'GATETEST_ALERT_WEBHOOK',
      'GATETEST_API_HEALTH_URL', 'GATETEST_CHAOS_URL', 'GATETEST_CONSOLE_ERRORS_URL', 'GATETEST_CROSS_BROWSER_URL',
      'GATETEST_DEPLOY_HOOK', 'GATETEST_DESIGN_COMPLIANCE_URL', 'GATETEST_FORM_TESTING_URL', 'GATETEST_INTERACTIVE_URL',
      'GATETEST_MOBILE_URL', 'GATETEST_PERF_BUDGET_URL', 'GATETEST_PURGE_WEBHOOK', 'GATETEST_REPORTS_DIR',
      'GATETEST_RESTART_HOOK', 'GATETEST_SANDBOX_TASK', 'GATETEST_SANDBOX_WORKER', 'GATETEST_VISUAL_URL',
      'GATETEST_MODEL_VERDICTS_BLOCK', 'GATETEST_VERDICT_CACHE', 'GATETEST_ADMIN', 'GATETEST_ENFORCE_STANDING', 'GATETEST_STANDING_LEDGER', 'GATETEST_NO_UPSELL', 'GATETEST_WEBHOOK_SECRET', 'GATETEST_API_KEY',
      'GATETEST_NO_QUARANTINE', 'GATETEST_OFFLINE', 'GATETEST_REGISTRY_CHECK', 'GATETEST_NO_TELEMETRY', 'GATETEST_TELEMETRY', 'GATETEST_TELEMETRY_URL',
      'GATETEST_TELEMETRY_ALLOW_HOST', 'GATETEST_REPORT_SIGNING_KEY', 'GATETEST_REPORT_SIGNING_PRIVATE_KEY', 'GATETEST_REPORT_PUBLIC_KEY', 'GATETEST_SURFACE', 'GOMODCACHE', 'GOPATH',
      'GATETEST_CVE_CACHE_DIR', 'GATETEST_OSV_CACHE_DIR',
      'GATETEST_ESTATE_REPO', 'GATETEST_ESTATE_INTAKE_URL', 'GATETEST_ESTATE_INTAKE_TOKEN'],
  },
  {
    reason: "read only by the isolated scan worker (ADR-010) from ITS OWN unit's environment, which holds no website secret; not configuration of this website",
    names: ['PATH', 'GATETEST_SCAN_WORKER_ALLOW_UNISOLATED'],
  },
  {
    reason: 'non-secret tunables and build-time public flags — they belong in the app env file, not the secrets panel',
    names: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_VERSION', 'ARENA_REPO', 'GATETEST_BADGE_ORIGIN',
      'GATETEST_PUBLIC_BASE_URL', 'GATETEST_SUPPORT_EMAIL', 'GATETEST_CHEAP_MODEL', 'GATETEST_FALLBACK_MODEL',
      'GATETEST_DAILY_API_BUDGET_USD', 'GATETEST_FIX_MAX_ATTEMPTS', 'GATETEST_DISABLE_CLI_ENGINE',
      'GATETEST_INPUT_USD_PER_MTOK', 'GATETEST_OUTPUT_USD_PER_MTOK', 'GATETEST_FABLE_INPUT_USD_PER_MTOK',
      'GATETEST_FABLE_OUTPUT_USD_PER_MTOK', 'GATETEST_MAX_TOKENS_FULL', 'GATETEST_MAX_TOKENS_NUCLEAR',
      'GATETEST_MAX_TOKENS_PER_SCAN', 'GATETEST_MAX_TOKENS_QUICK', 'GATETEST_MAX_TOKENS_SCAN_FIX', 'GATETEST_MAX_USD_FULL',
      'GATETEST_MAX_USD_NUCLEAR', 'GATETEST_MAX_USD_PER_SCAN', 'GATETEST_MAX_USD_QUICK', 'GATETEST_MAX_USD_SCAN_FIX',
      'NEXT_PUBLIC_LAUNCH_HN', 'NEXT_PUBLIC_LIVE_COUNTER', 'NEXT_PUBLIC_PLATFORM_API_URL', 'NEXT_PUBLIC_PLATFORM_ENTITY',
      'NEXT_PUBLIC_PLATFORM_ID', 'NEXT_PUBLIC_PLATFORM_NAME', 'NEXT_PUBLIC_PLATFORM_URL',
      'PLATFORM_SERVICE_PREFIX', 'PLATFORM_CANONICAL_HOST', 'TALLRIG_MAIL_URL', 'TALLRIG_STATUS_URL',
      'GATETEST_RELEASE_NOTIFY_ENABLED', 'GATETEST_WEB_SCAN_BUDGET_MS',
      // Where the deploy drain flag lives (scan-drain.js); only tests and the deploy script move it.
      'GATETEST_DRAIN_FILE'],
  },
  {
    reason: "the secrets panel's own path overrides (where it writes the unit env file / reads the app env file) — never a secret",
    names: ['GATETEST_UNIT_ENV_PATH', 'GATETEST_APP_ENV_PATH'],
  },
  {
    reason: "written into the sandboxed child's env by src/core/hosted-mode.js (a private home for an untrusted run), never read from the operator's env",
    names: ['USERPROFILE', 'XDG_CONFIG_HOME', 'TMPDIR'],
  },
];

// A variable holding documentation filler is NOT set. It is worse than unset:
// unset fails loudly at the first call, filler sails past every presence check
// and fails at the credential exchange, where nothing is watching.
//
// /api/status already DETECTED the fake GATETEST_PRIVATE_KEY and listed it
// under invalid_placeholders — and then computed `ready` from presence alone,
// so it answered `ready: true` / HTTP 200 for weeks while GitHub App auth
// returned 401 and every private-repo scan 502'd. The detection was never
// wired to the verdict. isSet() is that wiring.
function isSet(name, env) {
  const source = env || process.env;
  const candidates = [name, ...(ALIASES[name] || [])];
  return candidates.some((n) => {
    const v = source[n];
    if (typeof v !== "string" || v.trim().length === 0) return false;
    return inspectEnvValue(n, v).ok;
  });
}

/**
 * The ONE definition of "Ready": every REQUIRED variable is genuinely set
 * (isSet — a placeholder does not count). /api/status (and through it the
 * admin Overview) and the /admin/health self-test both call this. Until
 * 2026-10-15 the self-test had its own env list, where the AI key was
 * optional, and called itself ready when no check failed — so the two pages
 * could disagree about the same deployment (docs/admin-audit/01-measure.md,
 * "Health": "'Ready' defined differently from Overview").
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ ready: boolean, total: number, missing: Array<{ name: string, why: string }> }}
 */
function ready(env) {
  const source = env || process.env;
  const required = catalogueEntries(source).filter((e) => e.tier === 'required');
  const missing = required.filter((v) => !isSet(v.name, source)).map((v) => ({ name: v.name, why: v.why }));
  return { ready: missing.length === 0, total: required.length, missing };
}

/**
 * The ONE answer to "is the missing server AI key deliberate?": the explicit
 * BYOK flag, no real key and no gateway. Readiness (the key is then optional)
 * and the deep health AI check both read it, so they cannot disagree.
 */
function serverAiOff(env) {
  return aiModeByok(env) && !isSet('ANTHROPIC_API_KEY', env) && !isSet('AI_BASE_URL', env);
}

/** Tier of a name in the catalogue, or null when the catalogue does not know it. */
/** The plain words for what a setting powers (IMPORTANT entries carry `function`), or null. Never a name or a vendor. */
function functionOf(name) {
  const e = IMPORTANT.find((v) => v.name === name);
  return e && e.function ? e.function : null;
}

function tierOf(name) {
  const e = catalogueEntries().find((v) => v.name === name);
  return e ? e.tier : null;
}

/**
 * Catalogue ids — the name the owner console SHOWS and LINKS by.
 *
 * For almost every entry the id is the variable's own name. A variable named
 * after an AI vendor gets a neutral id instead, because console copy never
 * names a vendor (Craig 2026-09-14). The id is a key, not a description: it
 * is unique, it round-trips (nameForCatalogueId(catalogueId(n)) === n), and
 * /admin/secrets/<id> resolves it back to the variable the env file holds.
 *
 * Defect this replaces (docs/admin-audit/01-measure.md, Overview): /api/status
 * reports a missing vendor-named key under a renamed label, and the Overview
 * matched that body against the RAW name — so a missing AI key read
 * "present". The Overview now reads the catalogue itself and only DISPLAYS
 * through this id; nothing is matched by display name any more.
 */
// [variable name, console id] pairs. Written as pairs, not as an object keyed
// by the variable name: the secrets rule keys off an api-key identifier
// followed by a quoted value and read these ids as two credentials, blocking
// the self-scan (quick suite on Gluecron #6490, 2026-10-16). Both values are
// identifiers, never secrets; the rule gap is logged for a corpus-checked fix.
const CATALOGUE_ID_PAIRS = Object.freeze([
  ['ANTHROPIC_API_KEY', 'AI_API_KEY'],
  ['AI_API_KEY', 'AI_GATEWAY_API_KEY'],
]);
const CATALOGUE_IDS = Object.freeze(Object.fromEntries(CATALOGUE_ID_PAIRS));
const NAMES_BY_ID = Object.freeze(Object.fromEntries(CATALOGUE_ID_PAIRS.map(([n, id]) => [id, n])));

/** The id the console shows for a variable name. */
function catalogueId(name) {
  return CATALOGUE_IDS[name] || name;
}

/** The variable name behind a console id (an unknown id is taken as a name). */
function nameForCatalogueId(id) {
  return NAMES_BY_ID[id] || id;
}

/** Catalogue entries in display order: required, important, optional. */
function catalogueEntries(env = process.env) {
  const off = serverAiOff(env);
  return [
    ...REQUIRED.map((v) => {
      if (off && v.name === 'ANTHROPIC_API_KEY') return { name: v.name, tier: 'optional', why: AI_BYOK_REASON };
      if (PAYMENT_FLOW_RE.test(v.why) && salesPaused(env)) return { name: v.name, tier: 'optional', why: SALES_PAUSED_REASON };
      return { name: v.name, tier: 'required', why: v.why };
    }),
    ...IMPORTANT.map((v) => ({ name: v.name, tier: 'important', why: v.why })),
    ...OPTIONAL.map((n) => ({ name: n, tier: 'optional', why: OPTIONAL_WHY[n] || '' })),
  ];
}

module.exports = {
  functionOf,
  REQUIRED, IMPORTANT, OPTIONAL, OPTIONAL_WHY, ALIASES, IGNORED,
  isSet, ready, serverAiOff, tierOf, catalogueEntries, catalogueId, nameForCatalogueId,
};
