# Hosted MCP keys stored as a hash: rollout

Why: a database read must not hand over every customer's working `gtmcp_` key. Design is in the header of
`website/migrations/schema/0011_mcp_key_hash.sql`.

## Step 1 (this change)

- Migration 0011 adds `api_key_hash`, `api_key_prefix`, `key_emailed_at`, backfills existing rows, and installs a
  trigger. Deploy migrates BEFORE it restarts, so the old build keeps inserting rows with `api_key` only for a short
  window; the trigger gives such a row its hash, prefix and a delivered mark, so the new build finds the key the
  customer was just e-mailed and a webhook retry cannot rotate it.
- `api_key` is left populated on existing rows. Until step 2, a database read still exposes those legacy keys.
- Rollback: the old build verifies keys issued before 0011 only. A key issued by the new build has `api_key` NULL, so
  after any new-build sign-up a rollback needs those subscriptions' keys rotated (admin route `/api/admin/mcp-keys`).
  Plaintext is deliberately not kept to avoid that.
- A key e-mailed by the new build then lost in transit: a retry replaces an undelivered key, and the e-mail says
  "This key replaces any earlier key we sent for this subscription."

## Step 2 (after the new build has served; bounded: 14 days, i.e. one full backup rotation, with no rollback needed)

Migration 0012, not written yet:

    UPDATE mcp_subscriptions SET api_key = NULL WHERE api_key IS NOT NULL
    DROP TRIGGER mcp_subscriptions_fill_key_hash ON mcp_subscriptions   -- and drop the function

Check first that no old build still serves (`/api/platform-status` commit), or the trigger's job is undone.

## Recovery

If a key e-mail fails during the deploy window, an admin rotates that subscription's key: `GET /api/admin/mcp-keys` lists
subscriptions masked (prefix, status, e-mail, delivered or not), and `POST /api/admin/mcp-keys` with `{ "subscriptionId": "..." }`
(admin session, same-origin, step-up) issues a new key, invalidates the old one in the same statement and e-mails the new key to the
subscription's own address. If the mail provider refuses it (HTTP 502), or the subscription has no e-mail, the response carries the
new key once as `plaintext_key` so support can deliver it by hand; it is never shown again. A subscription that is not active is
rotated too, but nothing is delivered and the new key stays unusable until it is active. Each rotation is written to the admin audit
trail without the key value.

## Backups

Dumps taken before step 2 hold the plaintext. Local retention is the newest `GATETEST_BACKUP_KEEP` dumps, default 14
(`scripts/gatetest-db-backup.sh`); off-box copy retention is not measured. Rotate every existing key
(`/api/admin/mcp-keys`) if a database read, or a read of any backup, is suspected.
