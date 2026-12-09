-- 0018 scan_queue.shard_key (GT-S.23): adds a dedicated nullable SMALLINT shard_key
-- column for indexed shard-scoped SKIP LOCKED claiming, backfills valid numeric
-- legacy metadata->>'shardKey' rows (0..32767), and creates a partial composite
-- index over queued sharded rows. Additive and idempotent; plain CREATE INDEX
-- because the runner wraps each file in a transaction (CONCURRENTLY disallowed).
--#
ALTER TABLE scan_queue ADD COLUMN IF NOT EXISTS shard_key SMALLINT CHECK (shard_key IS NULL OR shard_key >= 0)
--#
UPDATE scan_queue
SET shard_key = (metadata->>'shardKey')::smallint
WHERE shard_key IS NULL
  AND metadata ? 'shardKey'
  AND (CASE WHEN (metadata->>'shardKey') ~ '^[0-9]{1,5}$' THEN (metadata->>'shardKey')::int ELSE -1 END) BETWEEN 0 AND 32767
--#
CREATE INDEX IF NOT EXISTS idx_scan_queue_queued_shard
  ON scan_queue (shard_key, next_run_at ASC, id ASC)
  WHERE status = 'queued' AND shard_key IS NOT NULL
--#
CREATE INDEX IF NOT EXISTS idx_scan_queue_queued_legacy_shard
  ON scan_queue (next_run_at ASC, id ASC)
  WHERE status = 'queued' AND shard_key IS NULL AND metadata ? 'shardKey'
