-- 0009 repo_visibility_marks (privacy follow-up, Craig 2026-11-21: "nothing thats private should show up in public").
-- A signed GitHub `repository` event (privatized, publicized, deleted, renamed, transferred) writes one row here for the
-- repository's hashed identity. A public read serves a scan only when no mark is as new as that scan, so the repository
-- stops being served at the moment the host says it changed, not at its next scan. A later signed scan that states the
-- repository public is newer than the mark and serves again. Additive only: one new table, nothing existing is touched.
--#
CREATE TABLE IF NOT EXISTS repo_visibility_marks (
  repo_hash TEXT PRIMARY KEY,
  reason    TEXT NOT NULL,
  marked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
