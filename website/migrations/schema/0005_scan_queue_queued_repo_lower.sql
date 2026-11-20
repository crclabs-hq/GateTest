-- 0005: enqueueScan supersedes an older queued head of the same host + repository (compared
-- case-insensitively, lower() on both sides) + PR or branch. lower(repository) defeats
-- idx_scan_queue_repo_sha, so this partial expression index serves that lookup over only the
-- waiting rows. Case folding at write time was rejected: readers and the stored name are exact.
--#
CREATE INDEX IF NOT EXISTS idx_scan_queue_queued_repo_lower ON scan_queue (host, lower(repository)) WHERE status = 'queued'
