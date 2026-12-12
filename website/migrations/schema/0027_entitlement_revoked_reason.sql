-- 0027 account_entitlements.revoked_reason (GT-C.8): why a row was revoked. Only 'lapsed' (the subscription went unpaid,
-- paused or incomplete) can be undone, and only by a later active status; NULL (every existing row, a refund, a dispute,
-- a hand revocation, a final cancel) is never restorable.
--#
ALTER TABLE account_entitlements ADD COLUMN IF NOT EXISTS revoked_reason TEXT
