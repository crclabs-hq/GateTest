/**
 * TOTP (RFC 6238: HMAC-SHA1, 6 digits, 30 s step) plus single-use recovery
 * codes, for Mission Control step-up. node:crypto only.
 *
 * - The secret is stored encrypted with the secrets-vault envelope crypto
 *   (secrets/crypto.js), the login bound in as the AAD name.
 * - +-1 step is accepted; a step at or below the last accepted one is a replay
 *   and is refused (atomic UPDATE ... WHERE last_step < $step).
 * - Recovery codes: 10, 80 bits each, stored as salted-by-login sha256, each
 *   consumable once (atomic UPDATE ... WHERE used_at IS NULL).
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { q } from "./db";
import { decrypt, encrypt, loadKeyring } from "../../secrets/crypto";

export const STEP_SECONDS = 30;
export const DIGITS = 6;
export const RECOVERY_CODE_COUNT = 10;

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export type Result = { ok: boolean; reason?: string };

export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of text.replace(/=+$/, "").toUpperCase()) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error("bad_base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

/** The code for a given step counter (RFC 4226 dynamic truncation). */
export function codeForStep(secret: Buffer, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", secret).update(msg).digest();
  const off = mac[mac.length - 1] & 15;
  const n = ((mac[off] & 127) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(n % 10 ** DIGITS).padStart(DIGITS, "0");
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The step (within +-1 of now) whose code matches, or null. Constant work over all three. */
export function matchStep(secret: Buffer, code: string, nowMs: number): number | null {
  const base = Math.floor(nowMs / 1000 / STEP_SECONDS);
  let hit: number | null = null;
  for (const d of [-1, 0, 1]) if (same(codeForStep(secret, base + d), code)) hit = base + d;
  return hit;
}

function vaultName(login: string): string { return `control-totp:${login}`; }

/** Start (or restart, while unconfirmed) enrolment. Returns the secret once, for the authenticator app. */
export async function enrollTotp(login: string, issuer: string): Promise<Result & { secret?: string; otpauthUri?: string }> {
  try {
    const existing = await q(`SELECT confirmed_at FROM control_totp WHERE login = $1`, [login]);
    if (existing[0]?.confirmed_at) return { ok: false, reason: "already_enrolled" };
    const secret = randomBytes(20);
    const rec = encrypt(loadKeyring(), vaultName(login), secret.toString("base64"));
    await q(
      `INSERT INTO control_totp (login, secret_ct, secret_iv, secret_tag, key_version)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (login) DO UPDATE SET secret_ct = $2, secret_iv = $3, secret_tag = $4, key_version = $5, last_step = 0
       WHERE control_totp.confirmed_at IS NULL`,
      [login, rec.ciphertext, rec.iv, rec.tag, rec.keyVersion],
    );
    const b32 = base32Encode(secret);
    const label = encodeURIComponent(`${issuer}:${login}`);
    return { ok: true, secret: b32, otpauthUri: `otpauth://totp/${label}?secret=${b32}&issuer=${encodeURIComponent(issuer)}&digits=${DIGITS}&period=${STEP_SECONDS}` };
  } catch {
    return { ok: false, reason: "store_unavailable" };
  }
}

async function loadSecret(login: string): Promise<{ secret: Buffer; confirmed: boolean } | null> {
  const rows = await q(`SELECT secret_ct, secret_iv, secret_tag, key_version, confirmed_at FROM control_totp WHERE login = $1`, [login]);
  if (rows.length === 0) return null;
  const r = rows[0];
  const b64 = decrypt(loadKeyring(), vaultName(login), {
    ciphertext: String(r.secret_ct), iv: String(r.secret_iv), tag: String(r.secret_tag), keyVersion: String(r.key_version),
  });
  return { secret: Buffer.from(b64, "base64"), confirmed: Boolean(r.confirmed_at) };
}

/** Check a code. A used step is refused; the first good code confirms enrolment (firstConfirm). */
export async function verifyTotp(login: string, code: string, nowMs: number = Date.now()): Promise<Result & { firstConfirm?: boolean }> {
  if (!/^\d{6}$/.test(String(code))) return { ok: false, reason: "bad_code" };
  try {
    const row = await loadSecret(login);
    if (!row) return { ok: false, reason: "not_enrolled" };
    const step = matchStep(row.secret, code, nowMs);
    if (step === null) return { ok: false, reason: "bad_code" };
    const won = await q(
      `UPDATE control_totp SET last_step = $2, confirmed_at = COALESCE(confirmed_at, now())
       WHERE login = $1 AND last_step < $2 RETURNING login`,
      [login, step],
    );
    if (won.length === 0) return { ok: false, reason: "replayed_step" };
    return { ok: true, firstConfirm: !row.confirmed };
  } catch {
    return { ok: false, reason: "store_unavailable" };
  }
}

function hashCode(login: string, code: string): string {
  return createHash("sha256").update(`gatetest-recovery:v1:${login}:${code}`).digest("hex");
}

function normalise(code: string): string { return String(code).toLowerCase().replace(/[^a-z2-7]/g, ""); }

/** Replace all of the login's recovery codes with 10 fresh ones. Plaintext is returned once, never stored. */
export async function generateRecoveryCodes(login: string): Promise<Result & { codes?: string[] }> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const raw = base32Encode(randomBytes(10)).toLowerCase();
    return raw.match(/.{4}/g)!.join("-");
  });
  try {
    await q(`DELETE FROM control_recovery_codes WHERE login = $1`, [login]);
    for (const c of codes) await q(`INSERT INTO control_recovery_codes (login, code_hash) VALUES ($1, $2)`, [login, hashCode(login, normalise(c))]);
    return { ok: true, codes };
  } catch {
    return { ok: false, reason: "store_unavailable" };
  }
}

/** Consume a recovery code. Atomic: a code works exactly once. */
export async function consumeRecoveryCode(login: string, code: string): Promise<Result> {
  const norm = normalise(code);
  if (norm.length !== 16) return { ok: false, reason: "bad_code" };
  try {
    const won = await q(
      `UPDATE control_recovery_codes SET used_at = now()
       WHERE login = $1 AND code_hash = $2 AND used_at IS NULL RETURNING id`,
      [login, hashCode(login, norm)],
    );
    return won.length > 0 ? { ok: true } : { ok: false, reason: "bad_code" };
  } catch {
    return { ok: false, reason: "store_unavailable" };
  }
}

/** True when the login has finished TOTP enrolment. Throws when the store cannot answer (callers refuse). */
export async function hasConfirmedTotp(login: string): Promise<boolean> {
  const rows = await q(`SELECT 1 AS ok FROM control_totp WHERE login = $1 AND confirmed_at IS NOT NULL`, [login]);
  return rows.length > 0;
}
