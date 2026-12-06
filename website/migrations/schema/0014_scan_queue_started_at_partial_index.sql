-- 0014 (KI 195, GT-F.260): the fairness CTE in scan-queue-store.js (runSlotClaim -> recent)
-- reads the newest claims via `WHERE started_at IS NOT NULL ORDER BY started_at DESC LIMIT N` on
-- every worker tick of both drain lanes. No existing scan_queue index leads on started_at, so
-- PostgreSQL sequentially scans the table as history grows. Plain CREATE INDEX IF NOT EXISTS, as
-- 0002, 0005 and 0010 do: the runner wraps each file in a transaction, where CONCURRENTLY is not
-- allowed. Until it has run on a box the claim is correct, only slower.
--#
CREATE INDEX IF NOT EXISTS idx_scan_queue_started_at ON scan_queue (started_at DESC) WHERE started_at IS NOT NULL
