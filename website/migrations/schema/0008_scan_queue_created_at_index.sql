-- 0008: the admin "are customers waiting?" card (queue-wait-stats.js) reads the last 7 days of
-- scan_queue by created_at. Nothing led on created_at, so every admin load read the whole heap.
-- Plain CREATE INDEX IF NOT EXISTS, as 0002 and 0005 do: the runner wraps each file in a transaction,
-- where CONCURRENTLY is not allowed. Until it has run on a box the card is correct, only slower.
--#
CREATE INDEX IF NOT EXISTS idx_scan_queue_created_at ON scan_queue (created_at)
