/**
 * Passkey (WebAuthn) registration and authentication for Mission Control
 * step-up, on @simplewebauthn/server.
 *
 * - rpID and origin come from siteUrl(); nothing is hard-coded.
 * - Challenges live in Postgres with a 5 minute TTL and are consumed once.
 * - The signature counter is checked here as well as by the library: a counter
 *   that does not advance (when the stored one is non-zero) means a cloned
 *   authenticator and is refused.
 */

import { createHash } from "node:crypto";
import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { q } from "./db";
import { siteUrl } from "../../site-url";

export const CHALLENGE_TTL_SECONDS = 300;
export const RP_NAME = "GateTest Mission Control";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export type Result = { ok: boolean; reason?: string };

export function relyingParty(): { rpID: string; origin: string } {
  const u = new URL(siteUrl());
  return { rpID: u.hostname, origin: u.origin };
}

async function saveChallenge(challenge: string, login: string, kind: "register" | "auth"): Promise<void> {
  await q(
    `INSERT INTO control_stepup_challenges (challenge, login, kind, expires_at)
     VALUES ($1, $2, $3, now() + ($4 || ' seconds')::interval)`,
    [challenge, login, kind, String(CHALLENGE_TTL_SECONDS)],
  );
}

/** The challenge the browser signed, read from clientDataJSON (verified later by the library). */
function challengeOf(response: Json): string | null {
  try {
    const raw = Buffer.from(String(response?.response?.clientDataJSON), "base64url").toString("utf8");
    const c = JSON.parse(raw).challenge;
    return typeof c === "string" && c ? c : null;
  } catch {
    return null;
  }
}

async function takeChallenge(login: string, kind: string, challenge: string): Promise<boolean> {
  const rows = await q(
    `UPDATE control_stepup_challenges SET used_at = now()
     WHERE challenge = $1 AND login = $2 AND kind = $3 AND used_at IS NULL AND expires_at > now()
     RETURNING challenge`,
    [challenge, login, kind],
  );
  return rows.length > 0;
}

async function credentialsOf(login: string): Promise<{ id: string; transports: string[] }[]> {
  const rows = await q(`SELECT credential_id, transports FROM control_passkeys WHERE login = $1`, [login]);
  return rows.map((r) => ({ id: String(r.credential_id), transports: String(r.transports || "").split(",").filter(Boolean) }));
}

export async function hasPasskey(login: string): Promise<boolean> {
  return (await credentialsOf(login)).length > 0;
}

export async function registrationOptions(login: string): Promise<Result & { options?: Json }> {
  try {
    const { rpID } = relyingParty();
    const options = await generateRegistrationOptions({
      rpName: RP_NAME, rpID, userName: login,
      userID: createHash("sha256").update(`gatetest-control-user:${login}`).digest(),
      attestationType: "none",
      excludeCredentials: await credentialsOf(login),
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    });
    await saveChallenge(options.challenge, login, "register");
    return { ok: true, options: options as Json };
  } catch {
    return { ok: false, reason: "store_unavailable" };
  }
}

export async function verifyRegistration(login: string, response: Json): Promise<Result> {
  const challenge = challengeOf(response);
  if (!challenge) return { ok: false, reason: "bad_response" };
  try {
    if (!(await takeChallenge(login, "register", challenge))) return { ok: false, reason: "challenge_invalid" };
    const { rpID, origin } = relyingParty();
    const v = await lib(() => verifyRegistrationResponse({
      response: response as never, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID,
      requireUserVerification: true,
    }));
    if (!v || !v.verified || !v.registrationInfo) return { ok: false, reason: "not_verified" };
    const c = v.registrationInfo.credential;
    await q(
      `INSERT INTO control_passkeys (credential_id, login, public_key, counter, transports) VALUES ($1, $2, $3, $4, $5)`,
      [c.id, login, Buffer.from(c.publicKey).toString("base64url"), c.counter, (c.transports || []).join(",")],
    );
    return { ok: true };
  } catch {
    return { ok: false, reason: "store_unavailable" };
  }
}

/** Run a library verification; any throw from it is a refusal, never a DB problem. */
async function lib<T>(run: () => Promise<T>): Promise<T | null> {
  try { return await run(); } catch { return null; }
}

export async function authenticationOptions(login: string): Promise<Result & { options?: Json }> {
  try {
    const creds = await credentialsOf(login);
    if (creds.length === 0) return { ok: false, reason: "no_passkey" };
    const options = await generateAuthenticationOptions({
      rpID: relyingParty().rpID, allowCredentials: creds, userVerification: "required",
    });
    await saveChallenge(options.challenge, login, "auth");
    return { ok: true, options: options as Json };
  } catch {
    return { ok: false, reason: "store_unavailable" };
  }
}

export async function verifyAuthentication(login: string, response: Json): Promise<Result> {
  const challenge = challengeOf(response);
  const credId = typeof response?.id === "string" ? response.id : "";
  if (!challenge || !credId) return { ok: false, reason: "bad_response" };
  try {
    const rows = await q(`SELECT public_key, counter, transports FROM control_passkeys WHERE credential_id = $1 AND login = $2`, [credId, login]);
    if (rows.length === 0) return { ok: false, reason: "unknown_credential" };
    if (!(await takeChallenge(login, "auth", challenge))) return { ok: false, reason: "challenge_invalid" };
    const { rpID, origin } = relyingParty();
    const stored = Number(rows[0].counter);
    const v = await lib(() => verifyAuthenticationResponse({
      response: response as never, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID,
      requireUserVerification: true,
      credential: {
        id: credId, publicKey: new Uint8Array(Buffer.from(String(rows[0].public_key), "base64url")), counter: stored,
        transports: String(rows[0].transports || "").split(",").filter(Boolean) as never,
      },
    }));
    if (!v || !v.verified) return { ok: false, reason: "not_verified" };
    return advanceCounter(credId, stored, v.authenticationInfo.newCounter);
  } catch {
    return { ok: false, reason: "store_unavailable" };
  }
}

/** A non-zero stored counter must strictly increase; 0 -> 0 is allowed (synced passkeys never count). */
async function advanceCounter(credId: string, stored: number, next: number): Promise<Result> {
  if (stored > 0 && next <= stored) return { ok: false, reason: "counter_regression" };
  const won = await q(
    `UPDATE control_passkeys SET counter = $2, last_used_at = now()
     WHERE credential_id = $1 AND (counter < $2 OR (counter = 0 AND $2 = 0)) RETURNING credential_id`,
    [credId, next],
  );
  return won.length > 0 ? { ok: true } : { ok: false, reason: "counter_regression" };
}
