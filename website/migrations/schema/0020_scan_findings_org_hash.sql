-- 0020 scan_findings.org_hash (GT-F.50): opaque, non-PII org attribution so rule demotions
-- can count distinct orgs. An HMAC (org_<hex>), never the owner; NULL means unattributed.
-- Additive and idempotent.
--#
ALTER TABLE scan_findings ADD COLUMN IF NOT EXISTS org_hash TEXT
