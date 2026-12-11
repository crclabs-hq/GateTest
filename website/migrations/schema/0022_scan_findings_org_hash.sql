-- 0022 scan_findings.org_hash (GT-F.50): opaque HMAC org id (never the owner) so demotions count
-- distinct orgs; NULL is unattributed. Additive, idempotent.
--#
ALTER TABLE scan_findings ADD COLUMN IF NOT EXISTS org_hash TEXT
