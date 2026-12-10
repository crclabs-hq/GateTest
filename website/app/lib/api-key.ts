/**
 * API Key library — generate, hash, verify, rate-limit.
 *
 * Contract:
 *   - Plaintext keys look like:  gt_live_<32 base62 chars>
 *   - Only the SHA-256 hash is stored in DB (we cannot recover the plaintext)
 *   - The `key_prefix` (first 12 chars: `gt_live_` plus 4) is stored for display ("gt_live_abcd…")
 *   - Rate limit: rolling 1-hour window counted from api_calls
 *
 * Auth header: `Authorization: Bearer <key>` OR `X-API-Key: <key>`.
 */

import crypto from "crypto";
import type { NextRequest } from "next/server";
import { getDb } from "./db";
import { hashCredential } from "./credential-hash";
import { TENANT_SCOPE_REQUIRED, normalizeTenantId, withTenantQuery, withTenantTransaction } from "./tenant-rls";

type SqlClient = ReturnType<typeof getDb>;
type PublicApiKeyRecord = Omit<ApiKeyRecord, "key_hash">;

interface ApiKeyRecord {
  id: string;
  key_hash: string;
  key_prefix: string;
  name: string;
  customer_email: string | null;
  tier_allowed: string;
  rate_limit_per_hour: number;
  active: boolean;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  total_calls: number;
}

const KEY_PREFIX = "gt_live_";
const KEY_BODY_LEN = 32;
const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** Generate a cryptographically random key body. */
function randomBody(len: number): string {
  const bytes = crypto.randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

export function generateApiKey(): { plaintext: string; hash: string; prefix: string } {
  const body = randomBody(KEY_BODY_LEN);
  const plaintext = `${KEY_PREFIX}${body}`;
  const hash = hashKey(plaintext);
  // Show the prefix + first 4 of body so humans can tell keys apart
  const prefix = `${KEY_PREFIX}${body.slice(0, 4)}`;
  return { plaintext, hash, prefix };
}

function hashKey(plaintext: string): string {
  return hashCredential(plaintext);
}

function extractBearer(req: NextRequest): string | null {
  const auth = req.headers.get("authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  const xkey = req.headers.get("x-api-key");
  if (xkey) return xkey.trim();
  return null;
}

interface AuthSuccess {
  ok: true;
  key: ApiKeyRecord;
}

interface AuthFailure {
  ok: false;
  status: number;
  error: string;
  /** Set (with status 503) when the lookup could not be made: never a verdict on the key. */
  state?: "not_checked";
  reason?: string;
}

/**
 * Authenticate an API key from the request. Returns the DB row on success.
 * Updates last_used_at asynchronously — never blocks the caller.
 */
export async function authenticateApiKey(
  req: NextRequest
): Promise<AuthSuccess | AuthFailure> {
  const plaintext = extractBearer(req);
  if (!plaintext) {
    return {
      ok: false,
      status: 401,
      error: "Missing API key — pass Authorization: Bearer <key> or X-API-Key header",
    };
  }
  if (!plaintext.startsWith(KEY_PREFIX)) {
    return { ok: false, status: 401, error: "Malformed API key" };
  }

  const sql = getDb();
  const hash = hashKey(plaintext);
  const rows = (await sql`
    SELECT id, key_hash, key_prefix, name, customer_email,
           tier_allowed, rate_limit_per_hour, active,
           created_at, last_used_at, revoked_at, total_calls
    FROM api_keys WHERE key_hash = ${hash} LIMIT 1
  `) as ApiKeyRecord[];

  if (rows.length === 0) {
    return { ok: false, status: 401, error: "Invalid API key" };
  }
  const key = rows[0];
  if (!key.active || key.revoked_at) {
    return { ok: false, status: 403, error: "API key is revoked" };
  }

  return { ok: true, key };
}

/** Prefix of the MCP subscription key (mcp-subscription-store.js generateApiKey). */
const MCP_KEY_PREFIX = "gtmcp_";

/**
 * Resolve a `gtmcp_` MCP subscription key to the same customer identity a
 * `gt_live_` REST key carries (the `{ id, customer_email }` shape the usage
 * ledger reads), or fail exactly as an unknown / revoked REST key does.
 *
 * This is deliberately NOT part of authenticateApiKey: the REST surface keeps
 * accepting only `gt_live_` keys. It is used by /api/telemetry/scan alone, to
 * book a customer's local-surface scans against their account; it grants
 * nothing and reads nothing back. Validity is the one definition the MCP
 * validate endpoint uses: the subscription row exists and its status is active.
 * `id` is the Stripe subscription id (never the key itself), used as the
 * ledger's fallback identity only when the subscription has no e-mail.
 */
async function authenticateMcpKey(
  req: NextRequest
): Promise<AuthSuccess | AuthFailure> {
  const plaintext = extractBearer(req);
  if (!plaintext) {
    return { ok: false, status: 401, error: "Missing API key" };
  }
  if (!plaintext.startsWith(MCP_KEY_PREFIX)) {
    return { ok: false, status: 401, error: "Malformed API key" };
  }
  const { findByApiKey } = await import("./mcp-subscription-store");
  let row;
  try {
    row = await findByApiKey(getDb(), plaintext);
  } catch (err) {
    // A schema that is behind is "not checked", never "invalid key" and never a pass (GT-F.162).
    const e = err as { code?: string; reason?: string };
    if (e && e.code === "schema_not_checked") {
      return {
        ok: false,
        status: 503,
        error: "Key lookup is not available: schema not checked",
        state: "not_checked",
        reason: String(e.reason ?? "schema not checked"),
      };
    }
    throw err;
  }
  if (!row) return { ok: false, status: 401, error: "Invalid API key" };
  if (row.status !== "active") {
    return { ok: false, status: 403, error: "API key is revoked" };
  }
  return {
    ok: true,
    key: {
      id: `mcp-${row.stripeSubscriptionId}`,
      customer_email: row.customerEmail ?? null,
    } as ApiKeyRecord,
  };
}

/**
 * The credential check for /api/telemetry/scan: a `gtmcp_` key goes to the MCP
 * subscription lookup, anything else to authenticateApiKey unchanged.
 */
export async function authenticateTelemetryKey(
  req: NextRequest
): Promise<AuthSuccess | AuthFailure> {
  const presented = extractBearer(req);
  return presented && presented.startsWith(MCP_KEY_PREFIX)
    ? authenticateMcpKey(req)
    : authenticateApiKey(req);
}

/**
 * Enforce rate limit: count api_calls for this key in the last hour. Returns
 * null if under limit, else a failure with 429 + Retry-After guidance.
 */
export async function checkRateLimit(key: ApiKeyRecord): Promise<AuthFailure | null> {
  const sql = getDb();
  const rows = (await sql`
    SELECT COUNT(*)::int AS count FROM api_calls
    WHERE api_key_id = ${key.id}
      AND created_at > NOW() - INTERVAL '1 hour'
  `) as Array<{ count: number }>;
  const count = rows[0]?.count ?? 0;
  if (count >= key.rate_limit_per_hour) {
    return {
      ok: false,
      status: 429,
      error: `Rate limit exceeded (${key.rate_limit_per_hour}/hour). Try again later.`,
    };
  }
  return null;
}

/** Record an API call for rate-limit accounting and audit. */
export async function recordApiCall(params: {
  apiKeyId: string;
  customerEmail?: string | null;
  sql?: SqlClient;
  repoUrl?: string;
  tier?: string;
  statusCode: number;
  issuesFound?: number;
  durationMs?: number;
  idempotencyKey?: string;
}): Promise<void> {
  const tenant = params.customerEmail !== undefined && params.customerEmail !== null
    ? normalizeTenantId(params.customerEmail)
    : null;
  const sql = params.sql ?? getDb();
  try {
    if (tenant !== null) {
      await withTenantTransaction(sql, tenant, (tx) => [
        tx`INSERT INTO api_calls (api_key_id, repo_url, tier, status_code, issues_found, duration_ms, idempotency_key)
           SELECT id, ${params.repoUrl ?? null}, ${params.tier ?? null}, ${params.statusCode}, ${params.issuesFound ?? null}, ${params.durationMs ?? null}, ${params.idempotencyKey ?? null}
           FROM api_keys WHERE id = ${params.apiKeyId} AND LOWER(customer_email) = ${tenant}`,
        tx`UPDATE api_keys SET last_used_at = NOW(), total_calls = total_calls + 1
           WHERE id = ${params.apiKeyId} AND LOWER(customer_email) = ${tenant}`,
      ]);
      return;
    }
    await sql`
      INSERT INTO api_calls (
        api_key_id, repo_url, tier, status_code,
        issues_found, duration_ms, idempotency_key
      ) VALUES (
        ${params.apiKeyId},
        ${params.repoUrl ?? null},
        ${params.tier ?? null},
        ${params.statusCode},
        ${params.issuesFound ?? null},
        ${params.durationMs ?? null},
        ${params.idempotencyKey ?? null}
      )
    `;
    await sql`
      UPDATE api_keys
      SET last_used_at = NOW(), total_calls = total_calls + 1
      WHERE id = ${params.apiKeyId}
    `;
  } catch (err) { // error-ok — usage tracking is best-effort; never block the API response
    if ((err as { code?: string })?.code === TENANT_SCOPE_REQUIRED) throw err;
    console.error("[GateTest] recordApiCall failed:", err);
  }
}

/** Issue a tenant-owned API key inside a transaction-scoped RLS boundary. */
export async function issueApiKey(params: {
  sql?: SqlClient; customerEmail: string; name: string; tierAllowed?: string; rateLimitPerHour?: number;
}): Promise<PublicApiKeyRecord & { plaintext: string }> {
  const tenant = normalizeTenantId(params.customerEmail);
  const name = typeof params.name === "string" ? params.name.trim() : "";
  if (!name) throw new Error("issueApiKey: name is required");
  const tierAllowed = params.tierAllowed === "full" ? "full" : "quick";
  const rateLimit = Math.max(1, Math.min(10000, Number(params.rateLimitPerHour) || 60));
  const { plaintext, hash, prefix } = generateApiKey();
  const id = `key_${crypto.randomBytes(12).toString("hex")}`;
  const db = params.sql ?? getDb();
  const rows = (await withTenantQuery(db, tenant, (tx) => tx`
    INSERT INTO api_keys (id, key_hash, key_prefix, name, customer_email, tier_allowed, rate_limit_per_hour, active)
    VALUES (${id}, ${hash}, ${prefix}, ${name}, ${tenant}, ${tierAllowed}, ${rateLimit}, TRUE)
    RETURNING id, key_prefix, name, customer_email, tier_allowed, rate_limit_per_hour, active, created_at, last_used_at, revoked_at, total_calls
  `)) as PublicApiKeyRecord[];
  if (!Array.isArray(rows) || !rows[0]) throw new Error("issueApiKey: insert returned no row");
  return { ...rows[0], plaintext };
}

/** List API keys belonging to one tenant email (RLS-enforced, never returns key_hash). */
export async function listApiKeysForEmail(
  customerEmail: string, opts: { sql?: SqlClient; limit?: number } = {}
): Promise<PublicApiKeyRecord[]> {
  const tenant = normalizeTenantId(customerEmail);
  const limit = Math.max(1, Math.min(200, Number(opts.limit) || 100));
  const rows = (await withTenantQuery(opts.sql ?? getDb(), tenant, (tx) => tx`
    SELECT id, key_prefix, name, customer_email, tier_allowed, rate_limit_per_hour, active, created_at, last_used_at, revoked_at, total_calls
    FROM api_keys WHERE LOWER(customer_email) = ${tenant} ORDER BY created_at DESC LIMIT ${limit}
  `, { readOnly: true })) as PublicApiKeyRecord[];
  return rows || [];
}

/** Revoke one API key belonging to the authenticated tenant email (RLS-enforced). */
export async function revokeApiKey(params: {
  sql?: SqlClient; customerEmail: string; keyId: string;
}): Promise<{ revoked: boolean; id: string | null; revoked_at: string | null }> {
  const tenant = normalizeTenantId(params.customerEmail);
  const keyId = typeof params.keyId === "string" ? params.keyId.trim() : "";
  if (!keyId) throw new Error("revokeApiKey: keyId is required");
  const rows = (await withTenantQuery(params.sql ?? getDb(), tenant, (tx) => tx`
    UPDATE api_keys SET active = FALSE, revoked_at = NOW()
    WHERE id = ${keyId} AND LOWER(customer_email) = ${tenant} AND active = TRUE
    RETURNING id, revoked_at
  `)) as Array<{ id: string; revoked_at: string | null }>;
  const updated = Array.isArray(rows) ? rows : [];
  return { revoked: updated.length > 0, id: updated[0]?.id ?? null, revoked_at: updated[0]?.revoked_at ?? null };
}

/**
 * Idempotency: if the same (api_key_id, idempotency_key) has been recorded
 * recently with a success status, return the cached repo/tier/issues. We store
 * only the envelope in api_calls, so callers that need the full scan body must
 * pass a unique key OR accept that the first response is authoritative.
 */
export async function findIdempotentCall(
  apiKeyId: string,
  idempotencyKey: string
): Promise<{ status_code: number; issues_found: number | null; tier: string | null; repo_url: string | null; created_at: string } | null> {
  const sql = getDb();
  const rows = (await sql`
    SELECT status_code, issues_found, tier, repo_url, created_at
    FROM api_calls
    WHERE api_key_id = ${apiKeyId}
      AND idempotency_key = ${idempotencyKey}
      AND created_at > NOW() - INTERVAL '24 hours'
    ORDER BY created_at DESC
    LIMIT 1
  `) as Array<{ status_code: number; issues_found: number | null; tier: string | null; repo_url: string | null; created_at: string }>;
  return rows[0] ?? null;
}
