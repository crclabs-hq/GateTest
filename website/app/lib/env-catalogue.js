'use strict';
/** Single source of truth for website deployment env vars: REQUIRED, IMPORTANT, OPTIONAL, ALIASES, and IGNORED. */
const { inspectEnvValue } = require('./env-placeholder');
const { aiModeByok, AI_BYOK_REASON } = require('./health-composite');
const { salesPaused } = require('./sales-pause');
const SALES_PAUSED_REASON = 'payments off by design: sales are paused';
const PAYMENT_FLOW_RE = /\bpayment\b/i;

const REQUIRED = [
  { name: "ANTHROPIC_API_KEY", why: "AI review, auto-fix and watch diagnosis do not run without it" },
  { name: "DATABASE_URL", why: "no scan results, sessions, customers, or API keys persist" },
  { name: "SESSION_SECRET", why: "customer + admin login (OAuth) fails to encrypt sessions" },
  { name: "STRIPE_SECRET_KEY", why: "checkout / payment cannot be created" },
  { name: "NEXT_PUBLIC_BASE_URL", why: "redirect + callback URLs resolve wrong" },
];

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
  { name: "MERJAX_EMITTER_SECRET", why: "(alias GLUECRON_EMITTER_SECRET) the Merjax push ingress (POST /api/events/push) fails closed with 503 — every push from our PREFERRED git host is rejected, so no scan is ever queued for a Merjax customer", function: "Merjax push events" },
  { name: "MERJAX_BASE_URL", why: "(alias GLUECRON_BASE_URL) Merjax API base URL (defaults to https://merjax.com) — set it explicitly when pointing at a non-default deployment", function: "Merjax repository reads" },
  { name: "MERJAX_API_TOKEN", why: "(alias GLUECRON_API_TOKEN) no Merjax PAT means repo reads fall back to a GitHub token, and private Merjax repos cannot be scanned at all", function: "Merjax repository reads" },
  { name: "MERJAX_OAUTH_CLIENT_ID", why: "(alias GLUECRON_OAUTH_CLIENT_ID) customer 'Sign in with Merjax' button is absent from /login until set (the OAuth app is registered at merjax.com/settings/applications with redirect URI {NEXT_PUBLIC_BASE_URL}/api/auth/gluecron/callback)", function: "sign-in with Merjax" },
  { name: "GATETEST_APP_ID", why: "GitHub App JWT cannot be minted — commit statuses, PR comments, and the App-installed fix path all fail", function: "GitHub App" },
  { name: "GATETEST_PRIVATE_KEY", why: "pairs with GATETEST_APP_ID. Confirmed dead in production 2026-08-31: the pasted documentation example was still in place, GitHub returned 401 Bad credentials, and EVERY private-repo scan 502'd on both hosts", function: "GitHub App" },
  { name: "GATETEST_SECRETS_MASTER_KEY", why: "admin secrets panel is read-only ('store unavailable') — nothing can be stored, revealed or applied from /admin/secrets until a dedicated 32-byte key is set (openssl rand -base64 32)", function: "secrets store" },
];

const OPTIONAL = [
  "GATETEST_BYOK_API_KEY", "GATETEST_EVIDENCE_HMAC_SECRET", "GATETEST_PR_BASE", "GATETEST_PR_HEAD",
  "GATETEST_ENGINE_RESCAN", "GATETEST_ENGINE_FIX_RESCANS",
  "GATETEST_APP_TRUST", "GATETEST_APP_TRUSTED_REPOS", "GATETEST_APP_GIT_BASE",
  "GATETEST_CONSOLE", "GATETEST_MAIL_CAPTURE_DIR",
  "SLACK_WEBHOOK_URL",
  "GATETEST_SHARE_SIGNING_KEY",
  "GITLAB_CLIENT_ID", "GITLAB_CLIENT_SECRET",
  "MERJAX_OAUTH_CLIENT_SECRET", "MERJAX_OAUTH_BASE_URL",
  "SENTRY_AUTH_TOKEN", "DATADOG_API_KEY", "ROLLBAR_READ_TOKEN",
  "GATETEST_FIX_MODEL", "CONTINUOUS_AI_BUDGET_USD",
  "GATETEST_HOSTED_PARALLEL", "GATETEST_DB_DRIVER", "GATETEST_DB_POOL_MAX", "GATETEST_DB_CONNECT_TIMEOUT_MS", "GATETEST_DB_IDLE_TIMEOUT_MS", "GATETEST_DB_STATEMENT_TIMEOUT_MS",
  "GATETEST_SCAN_CONCURRENCY", "GATETEST_QUEUE_PAUSED", "GATETEST_TENANT_DAILY_SCAN_QUOTA", "GATETEST_WORKER_SHARDS", "GATETEST_SCAN_QUEUE_SHARD_COUNT", "GATETEST_SCAN_QUEUE_NOTIFY", "GATETEST_ENGINE_WORKER_HEAP_MB",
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
  "GATETEST_SALES_PAUSED", "GATETEST_AI_MODE",
  "TALLRIG_PUSH_KEY_ID", "TALLRIG_API_KEY", "MAIL_PROVIDER", "MAIL_FROM",
  "GATETEST_HMAC_SECRET", "GATETEST_ADMIN_ORGS",
  "SENTRY_ORG", "SENTRY_PROJECT", "DATADOG_APP_KEY", "DD_SITE", "DD_SERVICE",
  "APNS_KEY_P8", "APNS_KEY_ID", "APNS_TEAM_ID", "APNS_BUNDLE_ID",
  "GATETEST_MEDIC_DAILY_AI_BUDGET_USD", "GATETEST_MEDIC_SURGEON_MAX_PER_SWEEP", "GATETEST_MEDIC_SURGEON_REPO",
  "GATETEST_SUPPORT_DAILY_AI_BUDGET_USD", "GATETEST_SUPPORT_MAX_MODEL_CALLS_PER_CONVERSATION", "GATETEST_SUPPORT_MAX_MODEL_CALLS_PER_IP_PER_DAY",
  "GATETEST_SUPPORT_MAX_ESCALATIONS_PER_CONVERSATION", "GATETEST_SUPPORT_MAX_ESCALATIONS_PER_IP_PER_DAY",
  "GATETEST_SUPPORT_RETENTION_DAYS",
  "GATETEST_SUPPORT_AGENT_ENABLED", "GATETEST_SUPPORT_MAX_TICKETS_PER_DAY", "GATETEST_SUPPORT_MAX_TICKETS_PER_IP_PER_DAY",
  "GATETEST_SUPPORT_MAX_TURNS_PER_TICKET",
  "GATETEST_TRUSTED_PROXY_HOPS", "GATETEST_TRUSTED_PROXY_CIDRS",
  "GATETEST_ESTATE_INTAKE_TOKENS", "GATETEST_ESTATE_SUBMIT_TOKEN", "GATETEST_ESTATE_SUBMIT_REPO",
];

// Array of { name, why } (not a key:string map) so static secret scanners do not misread descriptions as credentials.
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

const ALIASES = {
  TALLRIG_BASE_URL: ["VAPRON_BASE_URL", "CRONTECH_BASE_URL"],
  TALLRIG_API_TOKEN: ["VAPRON_API_TOKEN", "CRONTECH_API_TOKEN"],
  TALLRIG_DISPATCH_SECRET: ["VAPRON_DISPATCH_SECRET", "CRONTECH_DISPATCH_SECRET"],
  TALLRIG_API_KEY: ["VAPRON_API_KEY", "CRONTECH_API_KEY"],
  MERJAX_CALLBACK_SECRET: ["GLUECRON_CALLBACK_SECRET", "GATETEST_CALLBACK_SECRET"],
  MERJAX_CALLBACK_URL: ["GLUECRON_CALLBACK_URL", "MERJAX_URL", "GLUECRON_URL"],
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

const IGNORED = [
  ['git hardening variables WE SET on a child git process for untrusted repositories (src/core/untrusted-git.js); never read from the operator environment and never secrets',
    'GIT_ALLOW_PROTOCOL GIT_NO_LAZY_FETCH'],
  ['injected by the runtime / build / CI, never set by an operator in the app env file',
    'NODE_ENV PORT HOME VERCEL_ENV APP_VERSION GIT_COMMIT GITHUB_ACTIONS GITHUB_REPOSITORY GITHUB_WORKSPACE GITHUB_SHA PULL_DEPLOY_STATUS_FILE GATETEST_BACKUP_DIR GATETEST_MIGRATE_DUMP_TIMEOUT_S GITHUB_RUN_ID GITHUB_SERVER_URL GITHUB_API_URL GITHUB_EVENT_NAME GITHUB_EVENT_PATH GITHUB_BASE_REF CI CI_PROJECT_PATH CI_SERVER_URL CI_PIPELINE_URL CI_PROJECT_ID CI_API_V4_URL CI_MERGE_REQUEST_IID GATETEST_GITLAB_TOKEN NO_COLOR FORCE_COLOR NODE_TEST_CONTEXT GATETEST_BUILD_COMMIT GATETEST_TELEMETRY_DIR NODE_EXTRA_CA_CERTS PGOPTIONS GATETEST_E2E_FAKE_UPSTREAMS GATETEST_SANDBOX_SKIP_STRIPE_TOS RUNNER_TEMP GATETEST_MUTATION_JOURNAL WORKFLOW_RUN_ID CI_FIX_HEAD_SHA CI_FIX_RECONCILE_URL CI_FIX_RECONCILE_TOKEN'],
  ["read by the scan engine (src/) from the CUSTOMER's environment when they run the CLI — not configuration of this website",
    'ADMIN_TOKEN API_BASE_URL CF_API_TOKEN CF_ZONE_ID VERCEL_TOKEN GH_TOKEN SLACK_BOT_TOKEN SLACK_CHANNEL GATETEST_AI_GUARDRAILS_ENDPOINT GATETEST_ALERT_WEBHOOK GATETEST_API_HEALTH_URL GATETEST_CHAOS_URL GATETEST_CONSOLE_ERRORS_URL GATETEST_CROSS_BROWSER_URL GATETEST_DEPLOY_HOOK GATETEST_DESIGN_COMPLIANCE_URL GATETEST_FORM_TESTING_URL GATETEST_INTERACTIVE_URL GATETEST_MOBILE_URL GATETEST_PERF_BUDGET_URL GATETEST_PURGE_WEBHOOK GATETEST_REPORTS_DIR GATETEST_RESTART_HOOK GATETEST_SANDBOX_TASK GATETEST_SANDBOX_WORKER GATETEST_VISUAL_URL GATETEST_MODEL_VERDICTS_BLOCK GATETEST_VERDICT_CACHE GATETEST_ADMIN GATETEST_ENFORCE_STANDING GATETEST_STANDING_LEDGER GATETEST_NO_UPSELL GATETEST_WEBHOOK_SECRET GATETEST_API_KEY GATETEST_NO_QUARANTINE GATETEST_OFFLINE GATETEST_REGISTRY_CHECK GATETEST_NO_TELEMETRY GATETEST_TELEMETRY GATETEST_TELEMETRY_URL GATETEST_TELEMETRY_ALLOW_HOST GATETEST_REPORT_SIGNING_KEY GATETEST_REPORT_SIGNING_PRIVATE_KEY GATETEST_REPORT_PUBLIC_KEY GATETEST_SURFACE GOMODCACHE GOPATH GATETEST_CVE_CACHE_DIR GATETEST_OSV_CACHE_DIR GATETEST_ESTATE_REPO GATETEST_ESTATE_INTAKE_URL GATETEST_ESTATE_INTAKE_TOKEN'],
  ["read only by the isolated scan worker (ADR-010) from ITS OWN unit's environment, which holds no website secret; not configuration of this website",
    'PATH GATETEST_SCAN_WORKER_ALLOW_UNISOLATED'],
  ['non-secret tunables and build-time public flags — they belong in the app env file, not the secrets panel',
    'ANTHROPIC_BASE_URL ANTHROPIC_VERSION ARENA_REPO GATETEST_BADGE_ORIGIN GATETEST_PUBLIC_BASE_URL GATETEST_SUPPORT_EMAIL GATETEST_CHEAP_MODEL GATETEST_FALLBACK_MODEL GATETEST_DAILY_API_BUDGET_USD GATETEST_FIX_MAX_ATTEMPTS GATETEST_DISABLE_CLI_ENGINE GATETEST_INPUT_USD_PER_MTOK GATETEST_OUTPUT_USD_PER_MTOK GATETEST_FABLE_INPUT_USD_PER_MTOK GATETEST_FABLE_OUTPUT_USD_PER_MTOK GATETEST_MAX_TOKENS_FULL GATETEST_MAX_TOKENS_NUCLEAR GATETEST_MAX_TOKENS_PER_SCAN GATETEST_MAX_TOKENS_QUICK GATETEST_MAX_TOKENS_SCAN_FIX GATETEST_MAX_USD_FULL GATETEST_MAX_USD_NUCLEAR GATETEST_MAX_USD_PER_SCAN GATETEST_MAX_USD_QUICK GATETEST_MAX_USD_SCAN_FIX NEXT_PUBLIC_LAUNCH_HN NEXT_PUBLIC_LIVE_COUNTER NEXT_PUBLIC_PLATFORM_API_URL NEXT_PUBLIC_PLATFORM_ENTITY NEXT_PUBLIC_PLATFORM_ID NEXT_PUBLIC_PLATFORM_NAME NEXT_PUBLIC_PLATFORM_URL PLATFORM_SERVICE_PREFIX PLATFORM_CANONICAL_HOST TALLRIG_MAIL_URL TALLRIG_STATUS_URL GATETEST_RELEASE_NOTIFY_ENABLED GATETEST_WEB_SCAN_BUDGET_MS GATETEST_DRAIN_FILE'],
  ["the secrets panel's own path overrides (where it writes the unit env file / reads the app env file) — never a secret",
    'GATETEST_UNIT_ENV_PATH GATETEST_APP_ENV_PATH'],
  ["written into the sandboxed child's env by src/core/hosted-mode.js (a private home for an untrusted run), never read from the operator's env",
    'USERPROFILE XDG_CONFIG_HOME TMPDIR'],
].map(([reason, list]) => ({ reason, names: list.split(' ') }));

function isSet(name, env) {
  const source = env || process.env;
  const candidates = [name, ...(ALIASES[name] || [])];
  return candidates.some((n) => {
    const v = source[n];
    if (typeof v !== "string" || v.trim().length === 0) return false;
    return inspectEnvValue(n, v).ok;
  });
}

function ready(env) {
  const source = env || process.env;
  const required = catalogueEntries(source).filter((e) => e.tier === 'required');
  const missing = required.filter((v) => !isSet(v.name, source)).map((v) => ({ name: v.name, why: v.why }));
  return { ready: missing.length === 0, total: required.length, missing };
}

function serverAiOff(env) { return aiModeByok(env) && !isSet('ANTHROPIC_API_KEY', env) && !isSet('AI_BASE_URL', env); }
function functionOf(name) { const e = IMPORTANT.find((v) => v.name === name); return e && e.function ? e.function : null; }
function tierOf(name) { const e = catalogueEntries().find((v) => v.name === name); return e ? e.tier : null; }

// Pairs (not a key-value map) so static secret scanners do not misread console ids as credentials.
const CATALOGUE_ID_PAIRS = Object.freeze([['ANTHROPIC_API_KEY', 'AI_API_KEY'], ['AI_API_KEY', 'AI_GATEWAY_API_KEY']]);
const CATALOGUE_IDS = Object.freeze(Object.fromEntries(CATALOGUE_ID_PAIRS));
const NAMES_BY_ID = Object.freeze(Object.fromEntries(CATALOGUE_ID_PAIRS.map(([n, id]) => [id, n])));
function catalogueId(name) { return CATALOGUE_IDS[name] || name; }
function nameForCatalogueId(id) { return NAMES_BY_ID[id] || id; }

function catalogueEntries(env = process.env) {
  const off = serverAiOff(env);
  return [
    ...REQUIRED.map((v) => (
      off && v.name === 'ANTHROPIC_API_KEY' ? { name: v.name, tier: 'optional', why: AI_BYOK_REASON }
        : PAYMENT_FLOW_RE.test(v.why) && salesPaused(env) ? { name: v.name, tier: 'optional', why: SALES_PAUSED_REASON }
          : { name: v.name, tier: 'required', why: v.why }
    )),
    ...IMPORTANT.map((v) => ({ name: v.name, tier: 'important', why: v.why })),
    ...OPTIONAL.map((n) => ({ name: n, tier: 'optional', why: OPTIONAL_WHY[n] || '' })),
  ];
}

module.exports = {
  functionOf, REQUIRED, IMPORTANT, OPTIONAL, OPTIONAL_WHY, ALIASES, IGNORED,
  isSet, ready, serverAiOff, tierOf, catalogueEntries, catalogueId, nameForCatalogueId,
};
