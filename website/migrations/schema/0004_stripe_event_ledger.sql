-- 0004 stripe_event_ledger: webhook idempotency and subscription lifecycle ordering.
-- stripe_events: one row per Stripe event id the webhook has claimed. status:
-- processing | done | failed. A retry of a done event is acknowledged without re-running
-- its effects; a failed (or stale processing) one is claimed again.
-- stripe_subscription_lifecycle: the newest customer.subscription.* state seen per subscription
-- (event time in unix seconds), so a late or replayed checkout.session.completed cannot
-- re-activate a subscription that was cancelled.
-- Additive only: two new tables, nothing existing is touched or rewritten.
--#
CREATE TABLE IF NOT EXISTS stripe_events (
  event_id     TEXT PRIMARY KEY,
  event_type   TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'processing',
  attempts     INTEGER NOT NULL DEFAULT 1,
  claimed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
)
--#
CREATE TABLE IF NOT EXISTS stripe_subscription_lifecycle (
  stripe_subscription_id TEXT PRIMARY KEY,
  status                 TEXT NOT NULL,
  last_event_at          BIGINT NOT NULL,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
