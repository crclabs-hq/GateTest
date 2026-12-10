-- 0020 client_groups (GT-C.23): an agency groups repos into named, branded clients.
-- Every row carries owner_email (the verified account); every query filters on it.
--#
CREATE TABLE IF NOT EXISTS client_groups (
  id BIGSERIAL PRIMARY KEY,
  owner_email TEXT NOT NULL,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  logo_url TEXT CHECK (logo_url IS NULL OR logo_url ~ '^https://'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
--#
CREATE UNIQUE INDEX IF NOT EXISTS client_groups_owner_name_idx ON client_groups (owner_email, lower(name))
--#
CREATE TABLE IF NOT EXISTS client_group_repos (
  client_id BIGINT NOT NULL REFERENCES client_groups(id) ON DELETE CASCADE,
  owner_email TEXT NOT NULL,
  repo TEXT NOT NULL,
  PRIMARY KEY (owner_email, repo)
)
