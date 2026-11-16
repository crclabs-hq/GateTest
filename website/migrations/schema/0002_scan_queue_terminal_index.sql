-- 0002 (AUDIT-4): the queue health read asks "when did a scan last complete, when did one last
-- dead-letter, and how many of each in the last 24 hours". None of the existing scan_queue
-- indexes (status, next_run_at) / (next_run_at, id) WHERE queued / (repository, sha) can answer
-- that without reading every terminal row, so a partial index on the two terminal states.
--#
CREATE INDEX IF NOT EXISTS idx_scan_queue_terminal ON scan_queue (status, completed_at DESC) WHERE status IN ('done', 'dead')
