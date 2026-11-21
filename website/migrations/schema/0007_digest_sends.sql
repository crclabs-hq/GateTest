-- 0007 digest_sends: one row per repository per ISO week whose weekly digest has been claimed, so a
-- double fire of the digest timer (a Persistent catch-up, a manual re-run) never sends twice.
-- The row is written BEFORE the send (INSERT ... ON CONFLICT DO NOTHING, the claim) and deleted when
-- delivery failed, so a failed send is retried by the next fire. week is the ISO week key, 'YYYY-Www' (UTC).
-- Additive only: one new table, nothing existing is touched.
--#
CREATE TABLE IF NOT EXISTS digest_sends (
  repo_url   TEXT NOT NULL,
  week       TEXT NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (repo_url, week)
)
