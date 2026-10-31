-- Mission Control (ADR-008) 0004: the outbox the SSE stream reads by cursor (id).
CREATE TABLE IF NOT EXISTS control_events (
  id    BIGSERIAL PRIMARY KEY,
  at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  kind  TEXT NOT NULL,
  actor TEXT NOT NULL,
  host  TEXT CHECK (host IS NULL OR host IN ('gluecron', 'github')),
  data  JSONB NOT NULL DEFAULT '{}'::jsonb
)
