-- Community mentions monitor (ADR-038 stage 1, GT-C.36): durable mentions, drafts, queries, and collector cursors.
CREATE TABLE IF NOT EXISTS community_mentions (
  id              BIGSERIAL   PRIMARY KEY,
  source          TEXT        NOT NULL,
  item_id         TEXT        NOT NULL,
  kind            TEXT        NOT NULL CHECK (kind IN ('story', 'comment')),
  url             TEXT,
  thread_id       TEXT,
  parent_id       TEXT,
  author          TEXT        NOT NULL DEFAULT 'unknown',
  title           TEXT,
  body_text       TEXT        NOT NULL DEFAULT '',
  posted_at       TIMESTAMPTZ,
  first_seen_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  points          INTEGER,
  matched_queries TEXT[]      NOT NULL DEFAULT '{}'::text[],
  purposes        TEXT[]      NOT NULL DEFAULT '{}'::text[],
  state           TEXT        NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'read', 'replied', 'ignored')),
  state_by        TEXT,
  state_at        TIMESTAMPTZ,
  replied_url     TEXT,
  UNIQUE (source, item_id)
)
--;;
CREATE INDEX IF NOT EXISTS community_mentions_feed_idx ON community_mentions (state, source, posted_at DESC, id DESC)
--;;
CREATE INDEX IF NOT EXISTS community_mentions_thread_idx ON community_mentions (source, thread_id)
--;;
CREATE INDEX IF NOT EXISTS community_mentions_purposes_idx ON community_mentions USING GIN (purposes)
--;;
CREATE TABLE IF NOT EXISTS community_drafts (
  id         BIGSERIAL      PRIMARY KEY,
  mention_id BIGINT         NOT NULL REFERENCES community_mentions (id) ON DELETE CASCADE,
  body       TEXT           NOT NULL,
  model      TEXT           NOT NULL,
  cost_usd   NUMERIC(10, 6) NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  created_by TEXT           NOT NULL,
  created_at TIMESTAMPTZ    NOT NULL DEFAULT NOW()
)
--;;
CREATE INDEX IF NOT EXISTS community_drafts_mention_idx ON community_drafts (mention_id, created_at DESC)
--;;
CREATE TABLE IF NOT EXISTS community_queries (
  id         BIGSERIAL   PRIMARY KEY,
  source     TEXT        NOT NULL,
  kind       TEXT        NOT NULL DEFAULT 'search' CHECK (kind IN ('search', 'thread-watch')),
  query      TEXT        NOT NULL,
  purpose    TEXT        NOT NULL DEFAULT 'mention' CHECK (purpose IN ('mention', 'threat-intel')),
  enabled    BOOLEAN     NOT NULL DEFAULT TRUE,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (source, kind, query, purpose)
)
--;;
CREATE TABLE IF NOT EXISTS community_collector_state (
  source           TEXT        NOT NULL,
  scope_key        TEXT        NOT NULL DEFAULT '',
  last_ok_at       TIMESTAMPTZ,
  last_attempt_at  TIMESTAMPTZ,
  last_error       TEXT,
  cursor           BIGINT      NOT NULL DEFAULT 0 CHECK (cursor >= 0),
  backfill_ceiling BIGINT      CHECK (backfill_ceiling IS NULL OR backfill_ceiling >= 0),
  PRIMARY KEY (source, scope_key)
)
