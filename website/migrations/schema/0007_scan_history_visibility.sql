-- 0007 scan_history visibility (Craig 2026-11-21: "private repos are private that means scores also
-- everything on a private repo needs to be private"). Every row records whether the host stated the
-- repository public when the scan ran. Default 'private': a row from before this column, and a scan whose
-- producer never stated visibility, is private. Only the literal 'public' opens a public read.
-- Additive only: one new column; existing rows backfill to 'private'.
--#
ALTER TABLE scan_history ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('public', 'private'))
