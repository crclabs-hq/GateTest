/**
 * Step-up grants (Mission Control S0, ADR-008 2.4).
 *
 * A grant is minted only after a passkey, TOTP or recovery-code check passed.
 * It is single-use, bound to (session, action, sha256(input)) and lives 5
 * minutes. Consumption is ONE atomic UPDATE ... WHERE used_at IS NULL AND
 * expires_at > now() RETURNING, so two racing requests cannot both win.
 */

import { randomBytes } from "node:crypto";
import { q } from "./db";

export const GRANT_TTL_SECONDS = 300;

export type GrantResult = { ok: boolean; reason?: string };

const SHA256_HEX = /^[0-9a-f]{64}$/;

function badBinding(sessionId: string, action: string, inputSha256: string): string | null {
  if (typeof sessionId !== "string" || !sessionId) return "bad_session";
  if (typeof action !== "string" || !action) return "bad_action";
  if (typeof inputSha256 !== "string" || !SHA256_HEX.test(inputSha256)) return "bad_input_hash";
  return null;
}

/** Mint a grant after a verified second factor. Refuses (never throws) when the store is down. */
export async function issueGrant(sessionId: string, action: string, inputSha256: string): Promise<GrantResult & { expiresInSeconds?: number }> {
  const bad = badBinding(sessionId, action, inputSha256);
  if (bad) return { ok: false, reason: bad };
  try {
    await q(
      `INSERT INTO control_stepup_grants (id, session_id, action, input_sha256, expires_at)
       VALUES ($1, $2, $3, $4, now() + ($5 || ' seconds')::interval)`,
      [randomBytes(24).toString("base64url"), sessionId, action, inputSha256, String(GRANT_TTL_SECONDS)],
    );
    return { ok: true, expiresInSeconds: GRANT_TTL_SECONDS };
  } catch {
    return { ok: false, reason: "store_unavailable" };
  }
}

/** Why a grant was not there; diagnostic only, the UPDATE alone decides. */
async function whyRefused(sessionId: string, action: string, inputSha256: string): Promise<string> {
  const rows = await q(
    `SELECT used_at, expires_at <= now() AS expired FROM control_stepup_grants
     WHERE session_id = $1 AND action = $2 AND input_sha256 = $3 ORDER BY created_at DESC LIMIT 1`,
    [sessionId, action, inputSha256],
  );
  if (rows.length === 0) return "no_grant";
  if (rows[0].used_at) return "already_used";
  return rows[0].expired ? "expired" : "no_grant";
}

/** Consume the grant for exactly this (session, action, input). Single use. */
export async function consumeStepUpGrant(sessionId: string, action: string, inputSha256: string): Promise<GrantResult> {
  const bad = badBinding(sessionId, action, inputSha256);
  if (bad) return { ok: false, reason: bad };
  try {
    const won = await q(
      `UPDATE control_stepup_grants SET used_at = now()
       WHERE session_id = $1 AND action = $2 AND input_sha256 = $3
         AND used_at IS NULL AND expires_at > now()
       RETURNING id`,
      [sessionId, action, inputSha256],
    );
    if (won.length > 0) return { ok: true };
    return { ok: false, reason: await whyRefused(sessionId, action, inputSha256) };
  } catch {
    return { ok: false, reason: "store_unavailable" };
  }
}
