-- 0020 digest_deliveries (GT-C.27). Delivery ledger for coalesced digests: one row per
-- (destination, window), so claiming a window is the INSERT and a retried tick or a second
-- worker can never send the same digest twice. Additive and idempotent.
--#
CREATE TABLE IF NOT EXISTS digest_deliveries (
  destination_id TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  event_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (destination_id, window_start)
)
