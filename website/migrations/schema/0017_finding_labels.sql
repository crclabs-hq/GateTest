-- 0017 finding_labels and finding_label_rejects (ADR-025 stage 2, GT-F.223).
-- Forward-only additive migration: stores signed per-finding labels joined to scan_finding_ids
-- and a 30-day audit trail of rejected batches. Zero request-time DDL (ADR-003).
--#
CREATE TABLE IF NOT EXISTS finding_labels (
  id          BIGSERIAL PRIMARY KEY,
  finding_id  TEXT NOT NULL REFERENCES scan_finding_ids(finding_id) ON DELETE CASCADE,
  tenant      TEXT NOT NULL,
  host        TEXT NOT NULL,
  repository  TEXT NOT NULL,
  merge_sha   TEXT NOT NULL,
  label       TEXT NOT NULL CHECK (label IN ('tp', 'fp')),
  evidence    TEXT NOT NULL,
  nearby      INT,
  reason      TEXT,
  weight      REAL NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  emitted_at  TIMESTAMPTZ NOT NULL,
  check_state TEXT NOT NULL DEFAULT 'checked',
  UNIQUE (finding_id, evidence)
)
--#
CREATE INDEX IF NOT EXISTS finding_labels_tenant_received_idx ON finding_labels (tenant, received_at)
--#
CREATE INDEX IF NOT EXISTS finding_labels_finding_id_idx ON finding_labels (finding_id)
--#
CREATE TABLE IF NOT EXISTS finding_label_rejects (
  id          BIGSERIAL PRIMARY KEY,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reason      TEXT NOT NULL,
  tenant      TEXT NOT NULL
)
--#
CREATE INDEX IF NOT EXISTS finding_label_rejects_received_idx ON finding_label_rejects (received_at)
