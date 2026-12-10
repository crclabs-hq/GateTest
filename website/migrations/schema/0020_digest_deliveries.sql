-- 0020 digest_deliveries (GT-C.27): one row per (destination, window); claiming is the INSERT.
--#
CREATE TABLE IF NOT EXISTS digest_deliveries (
  destination_id TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  event_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (destination_id, window_start)
)
