/**
 * Customer session utilities — HMAC-signed cookies for multi-provider OAuth.
 *
 * Supports GitHub, GitLab, Google and Gluecron. All providers share the same session
 * cookie format (HMAC-SHA256 signed JWT). Session lasts 30 days.
 */

import crypto from "crypto";
import { gluecronOAuthBaseUrl } from "./gluecron-oauth.js";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { merjaxEnv } = require("./git-host-config") as {
  merjaxEnv: (suffix: string, env?: Record<string, string | undefined>) => string | undefined;
};

export const CUSTOMER_COOKIE_NAME = "gatetest_customer";
export const CUSTOMER_MAX_AGE_SECONDS = 30 * 24 * 60 * 60; // 30 days

/**
 * The Set-Cookie that removes the customer session: the one definition both
 * sign-out routes use. Its attributes mirror how the cookie is set (Path,
 * HttpOnly, SameSite=Lax, and Secure in production), because a clear that
 * omits an attribute the browser stored the cookie with can fail to clear it.
 */
export function buildCustomerSessionClearCookieHeader(): string {
  const isProduction = process.env.NODE_ENV === "production";
  return [
    `${CUSTOMER_COOKIE_NAME}=`,
    "Max-Age=0",
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    ...(isProduction ? ["Secure"] : []),
  ].join("; ");
}

interface CustomerPayload {
  u: string; // GitHub login
  e: string; // email
  exp: number; // Unix seconds
  // OAuth access token granted to the customer by GitHub OAuth. Used
  // server-side for: probing repo access on scan trigger, pushing the
  // fix branch + opening the PR. NEVER reaches the client — the cookie
  // is AES-256-GCM encrypted with SESSION_SECRET and only decrypts in
  // Node-side handlers. httpOnly prevents browser-script reads.
  // Optional because pre-encryption sessions don't have it (they re-login).
  a?: string;
  // True only when the sign-in provider verified `e` at sign-in time:
  // Google `verified_email`, GitHub's /user/emails `verified`, Gluecron
  // `email_verified` (the callback refuses anything else), email + password
  // only after the #837 verify link. Absent on sessions signed before the
  // flag existed and on GitLab sessions — both read as NOT verified. The
  // admin allowlist by email (admin-allowlist.ts) needs it to be `true`.
  ev?: boolean;
}

interface OAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  sessionSecret: string;
}

interface OAuthConfigStatus {
  ok: boolean;
  missing: string[];
  config?: OAuthConfig;
}

export function getOAuthConfig(): OAuthConfigStatus {
  const clientId = process.env.GITHUB_CLIENT_ID || "";
  const clientSecret = process.env.GITHUB_CLIENT_SECRET || "";
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || "";
  const redirectUri = baseUrl
    ? `${baseUrl.replace(/\/$/, "")}/api/auth/callback`
    : "";
  const sessionSecret = process.env.SESSION_SECRET || "";

  const missing: string[] = [];
  if (!clientId) missing.push("GITHUB_CLIENT_ID");
  if (!clientSecret) missing.push("GITHUB_CLIENT_SECRET");
  if (!redirectUri) missing.push("NEXT_PUBLIC_BASE_URL");
  if (!sessionSecret) missing.push("SESSION_SECRET");

  if (missing.length > 0) return { ok: false, missing };

  return {
    ok: true,
    missing: [],
    config: { clientId, clientSecret, redirectUri, sessionSecret },
  };
}

function b64urlEncode(buf: Buffer | string): string {
  const b = typeof buf === "string" ? Buffer.from(buf) : buf;
  return b
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function b64urlDecode(str: string): Buffer {
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(str.replace(/-/g, "+").replace(/_/g, "/") + pad, "base64");
}

// ─── AES-256-GCM payload encryption ──────────────────────────────────────
// Wraps the JSON payload in a layer of authenticated encryption so that
// even if the cookie is exfiltrated from a compromised browser, the
// embedded OAuth access token is unreadable without SESSION_SECRET.
//
// Format: b64url(iv) || "." || b64url(authTag) || "." || b64url(ciphertext)
// The whole concatenation is then HMAC-signed via sign() — we both
// encrypt AND sign for defence in depth.

function deriveKey(secret: string): Buffer {
  // SESSION_SECRET also signs the cookie (sign() below), so the encryption
  // key must not be the same material: HKDF with a purpose label separates
  // the two. Until 2026-10-02 this was sha256(SESSION_SECRET) — the exact
  // defect GateTest's security:weak-kdf rule now finds (Tallrig corpus
  // TALLRIG-2026-017), caught here by our own self-scan. Cookies sealed under
  // the old key no longer decrypt, so those customers sign in once more.
  return Buffer.from(crypto.hkdfSync("sha256", secret, "gatetest-customer-session", "aes-256-gcm-payload-v1", 32));
}

function encryptPayload(plaintext: string, secret: string): string {
  const key = deriveKey(secret);
  const iv = crypto.randomBytes(12); // 96-bit IV for AES-GCM
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf-8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${b64urlEncode(iv)}.${b64urlEncode(tag)}.${b64urlEncode(enc)}`;
}

function decryptPayload(ciphertext: string, secret: string): string | null {
  const parts = ciphertext.split(".");
  if (parts.length !== 3) return null;
  try {
    const iv = b64urlDecode(parts[0]);
    const tag = b64urlDecode(parts[1]);
    const enc = b64urlDecode(parts[2]);
    const key = deriveKey(secret);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const dec = Buffer.concat([decipher.update(enc), decipher.final()]);
    return dec.toString("utf-8");
  } catch {
    // Bad ciphertext, wrong key, or modified IV/tag — return null and
    // let the caller fail-closed.
    return null;
  }
}

function sign(payload: string, secret: string): string {
  return b64urlEncode(
    crypto.createHmac("sha256", secret).update(payload).digest()
  );
}

export function signCustomerSession(
  login: string,
  email: string,
  secret: string,
  accessToken?: string,
  emailVerified = false
): string {
  const payload: CustomerPayload = {
    u: login,
    e: email,
    exp: Math.floor(Date.now() / 1000) + CUSTOMER_MAX_AGE_SECONDS,
    ...(accessToken ? { a: accessToken } : {}),
    ...(emailVerified === true ? { ev: true } : {}),
  };
  // ENCRYPT the payload before signing — the access token bytes must not
  // be readable from a stolen cookie. The encrypted blob ("v2." prefix)
  // is then HMAC-signed for tamper-detection.
  const encrypted = encryptPayload(JSON.stringify(payload), secret); // pii-ok — AES-encrypting session payload; secret is the encryption key, not user PII being logged
  const blob = `v2.${encrypted}`;
  const sig = sign(blob, secret);
  return `${blob}.${sig}`;
}

export function verifyCustomerSession(
  token: string | undefined | null,
  secret: string
): CustomerPayload | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");

  // ─── v2 (encrypted) — preferred format ───
  // Shape: "v2." || iv "." || tag "." || ciphertext "." || sig  → 5 parts
  if (parts.length === 5 && parts[0] === "v2") {
    const blob = parts.slice(0, 4).join(".");
    const sig = parts[4];
    const expectedSig = sign(blob, secret);
    try {
      const a = Buffer.from(sig);
      const b = Buffer.from(expectedSig);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    } catch {
      return null;
    }
    const decrypted = decryptPayload(parts.slice(1, 4).join("."), secret);
    if (!decrypted) return null;
    let payload: CustomerPayload;
    try {
      payload = JSON.parse(decrypted);
    } catch {
      return null;
    }
    if (typeof payload.exp !== "number" || payload.exp * 1000 < Date.now()) return null;
    return payload;
  }

  // ─── v1 (legacy: signed-only, no encryption) — accept for grace period ───
  // Pre-encryption sessions issued before this commit are still valid
  // until expiry. They won't have `a` (access token) so any handler that
  // needs the OAuth token will surface "please sign in again" via the
  // missing-token path. Remove this branch once telemetry shows no live
  // v1 sessions remain.
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;

  const expectedSig = sign(encoded, secret);
  try {
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  } catch {
    return null;
  }

  let payload: CustomerPayload;
  try {
    payload = JSON.parse(b64urlDecode(encoded).toString("utf-8"));
  } catch {
    return null;
  }

  if (typeof payload.exp !== "number" || payload.exp < Math.floor(Date.now() / 1000)) {
    return null;
  }
  if (typeof payload.u !== "string" || !payload.u) return null;

  return payload;
}

export function generateState(): string {
  return b64urlEncode(crypto.randomBytes(24));
}

/**
 * The email a GitHub sign-in carries, and whether GitHub verified it.
 *
 * `profileEmail` is /user's public email (kept as the session email when
 * set, as before); `emails` is the /user/emails answer (scope user:email).
 * Verified means that very address appears in /user/emails with
 * `verified: true` — a public email we cannot match there is NOT verified.
 * With no public email the primary verified address is used, else the first
 * listed one (unverified unless GitHub says otherwise).
 */
export function githubSessionEmail(
  profileEmail: unknown,
  emails: unknown
): { email: string; verified: boolean } {
  const list = Array.isArray(emails)
    ? (emails as Array<{ email?: unknown; primary?: unknown; verified?: unknown }>).filter(
        (x) => x && typeof x.email === "string"
      )
    : [];
  const profile = typeof profileEmail === "string" ? profileEmail.trim() : "";
  if (profile) {
    const lower = profile.toLowerCase();
    const verified = list.some(
      (x) => x.verified === true && String(x.email).trim().toLowerCase() === lower
    );
    return { email: profile, verified };
  }
  const primary = list.find((x) => x.primary === true && x.verified === true);
  if (primary) return { email: String(primary.email), verified: true };
  const first = list[0];
  return first ? { email: String(first.email), verified: first.verified === true } : { email: "", verified: false };
}

// ── GitLab OAuth ──────────────────────────────────────────────────────────────

interface GitLabOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  sessionSecret: string;
}

interface GitLabOAuthConfigStatus {
  ok: boolean;
  missing: string[];
  config?: GitLabOAuthConfig;
}

export function getGitLabOAuthConfig(): GitLabOAuthConfigStatus {
  const clientId = process.env.GITLAB_CLIENT_ID || "";
  const clientSecret = process.env.GITLAB_CLIENT_SECRET || "";
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || "";
  const redirectUri = baseUrl
    ? `${baseUrl.replace(/\/$/, "")}/api/auth/gitlab/callback`
    : "";
  const sessionSecret = process.env.SESSION_SECRET || "";

  const missing: string[] = [];
  if (!clientId) missing.push("GITLAB_CLIENT_ID");
  if (!clientSecret) missing.push("GITLAB_CLIENT_SECRET");
  if (!redirectUri) missing.push("NEXT_PUBLIC_BASE_URL");
  if (!sessionSecret) missing.push("SESSION_SECRET");

  if (missing.length > 0) return { ok: false, missing };
  return { ok: true, missing: [], config: { clientId, clientSecret, redirectUri, sessionSecret } };
}

// ── Google OAuth ──────────────────────────────────────────────────────────────

interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  sessionSecret: string;
}

interface GoogleOAuthConfigStatus {
  ok: boolean;
  missing: string[];
  config?: GoogleOAuthConfig;
}

export function getGoogleOAuthConfig(): GoogleOAuthConfigStatus {
  const clientId = process.env.GOOGLE_CLIENT_ID || "";
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET || "";
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || "";
  const redirectUri = baseUrl
    ? `${baseUrl.replace(/\/$/, "")}/api/auth/google/callback`
    : "";
  const sessionSecret = process.env.SESSION_SECRET || "";

  const missing: string[] = [];
  if (!clientId) missing.push("GOOGLE_CLIENT_ID");
  if (!clientSecret) missing.push("GOOGLE_CLIENT_SECRET");
  if (!redirectUri) missing.push("NEXT_PUBLIC_BASE_URL");
  if (!sessionSecret) missing.push("SESSION_SECRET");

  if (missing.length > 0) return { ok: false, missing };
  return { ok: true, missing: [], config: { clientId, clientSecret, redirectUri, sessionSecret } };
}

// ── Gluecron OAuth ────────────────────────────────────────────────────────────
// Same shape as the three above, two deliberate differences: the client
// secret is optional (PKCE + client_secret_post when set, a public client
// with PKCE when not — both accepted by Gluecron), and the authorization
// server's base URL is part of the config so the routes discover its
// endpoints from one place (lib/gluecron-oauth.js).

interface GluecronOAuthConfig {
  clientId: string;
  clientSecret: string; // "" for a public client
  redirectUri: string;
  sessionSecret: string;
  gluecronBaseUrl: string;
}

interface GluecronOAuthConfigStatus {
  ok: boolean;
  missing: string[];
  config?: GluecronOAuthConfig;
}

export function getGluecronOAuthConfig(): GluecronOAuthConfigStatus {
  const clientId = merjaxEnv("OAUTH_CLIENT_ID") || "";
  const clientSecret = merjaxEnv("OAUTH_CLIENT_SECRET") || "";
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || "";
  const redirectUri = baseUrl
    ? `${baseUrl.replace(/\/$/, "")}/api/auth/gluecron/callback`
    : "";
  const sessionSecret = process.env.SESSION_SECRET || "";
  const gluecronBaseUrl: string = gluecronOAuthBaseUrl(process.env);

  const missing: string[] = [];
  if (!clientId) missing.push("MERJAX_OAUTH_CLIENT_ID");
  if (!redirectUri) missing.push("NEXT_PUBLIC_BASE_URL");
  if (!sessionSecret) missing.push("SESSION_SECRET");
  if (!gluecronBaseUrl) missing.push("MERJAX_OAUTH_BASE_URL");

  if (missing.length > 0) return { ok: false, missing };
  return {
    ok: true,
    missing: [],
    config: { clientId, clientSecret, redirectUri, sessionSecret, gluecronBaseUrl },
  };
}
