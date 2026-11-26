/**
 * Admin session utilities — HMAC-signed session cookies for GitHub OAuth admin access.
 *
 * Uses Node's built-in crypto (HMAC-SHA256) to avoid adding external deps.
 * Session payload format (base64url):
 *   {"u":"githubLogin","exp":1234567890,"j":"<session id>","k":"github"}.<hmacSignature>
 *
 * The signature proves the cookie is ours; the `j` (jti) must also name a live
 * row in admin_sessions (admin-session-store.ts), so logout and "sign out
 * everywhere" actually end a session (GT-3.4). A token without a live row, or
 * when the store cannot be read, is not an admin.
 */

import crypto from "crypto";
import { getAdminAllowlist, isAdminEmail } from "./admin-allowlist";
import {
  adminSessionState,
  createAdminSession,
  revokeAdminSession,
  type AdminSessionKind,
} from "./admin-session-store";
import { CUSTOMER_COOKIE_NAME, verifyCustomerSession, buildCustomerSessionClearCookieHeader } from "./customer-session";

export const SESSION_COOKIE_NAME = "gatetest_admin_session";
export const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60; // 7 days

interface SessionPayload {
  u: string; // GitHub login, or "admin" for the password sign-in
  exp: number; // Unix seconds
  j: string; // session id: the admin_sessions row that makes the cookie live
  k: AdminSessionKind;
}

interface AdminConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  sessionSecret: string;
  allowlist: string[];
}

interface AdminConfigStatus {
  ok: boolean;
  missing: string[];
  config?: AdminConfig;
}

/**
 * Read GitHub OAuth + session config from env. Never throws — returns a
 * status object so callers can render a clear "not configured" message
 * instead of crashing (green ecosystem mandate).
 */
export function getAdminConfig(): AdminConfigStatus {
  const clientId = process.env.GITHUB_CLIENT_ID || "";
  const clientSecret = process.env.GITHUB_CLIENT_SECRET || "";
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || "";
  const explicitRedirect = process.env.GITHUB_OAUTH_REDIRECT_URI || "";
  const redirectUri =
    explicitRedirect ||
    (baseUrl ? `${baseUrl.replace(/\/$/, "")}/api/github/admin-callback` : "");
  const sessionSecret = process.env.SESSION_SECRET || "";
  // GitHub logins only — an email entry in GATETEST_ADMIN_USERNAMES is read
  // by the customer-sign-in path below (admin-allowlist.ts), and no GitHub
  // login contains "@", so dropping it here admits nobody new or fewer.
  const allowlist = getAdminAllowlist().logins;

  const missing: string[] = [];
  if (!clientId) missing.push("GITHUB_CLIENT_ID");
  if (!clientSecret) missing.push("GITHUB_CLIENT_SECRET");
  if (!redirectUri) missing.push("GITHUB_OAUTH_REDIRECT_URI or NEXT_PUBLIC_BASE_URL");
  if (!sessionSecret) missing.push("SESSION_SECRET");
  if (allowlist.length === 0) missing.push("GATETEST_ADMIN_USERNAMES");

  if (missing.length > 0) {
    return { ok: false, missing };
  }

  return {
    ok: true,
    missing: [],
    config: { clientId, clientSecret, redirectUri, sessionSecret, allowlist },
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

function sign(payload: string, secret: string): string {
  return b64urlEncode(
    crypto.createHmac("sha256", secret).update(payload).digest()
  );
}

/**
 * Sign a session token for the given subject and session id. Expires in 7 days.
 */
export function signSession(
  login: string,
  secret: string,
  jti: string,
  kind: AdminSessionKind = "github",
): string {
  const payload: SessionPayload = {
    u: login,
    exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SECONDS,
    j: jti,
    k: kind,
  };
  const encoded = b64urlEncode(JSON.stringify(payload));
  const sig = sign(encoded, secret);
  return `${encoded}.${sig}`;
}

/**
 * Verify a session token and return the payload if valid and not expired.
 * Returns null for any failure (never throws).
 */
function verifySession(
  token: string | undefined | null,
  secret: string
): SessionPayload | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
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

  let payload: SessionPayload;
  try {
    payload = JSON.parse(b64urlDecode(encoded).toString("utf-8"));
  } catch {
    return null;
  }

  if (typeof payload.exp !== "number" || payload.exp < Math.floor(Date.now() / 1000)) {
    return null;
  }
  if (typeof payload.u !== "string" || !payload.u) return null;
  // A token minted before sessions had ids carries no `j`: it cannot be
  // checked against the store, so it is not honoured (one-time re-login).
  if (typeof payload.j !== "string" || !payload.j) return null;
  if (payload.k !== "github" && payload.k !== "password") return null;

  return payload;
}

/**
 * Generate a cryptographically secure OAuth state token.
 */
export function generateState(): string {
  return b64urlEncode(crypto.randomBytes(24));
}

type CookieReader = { get(name: string): { value: string } | undefined };

/**
 * The customer sign-in (Google, GitHub, Gluecron, email + password — cookie
 * CUSTOMER_COOKIE_NAME) as the admin sees it:
 *   signedIn — a valid customer session is present (any provider);
 *   email    — its address, ONLY when that address is on the admin allowlist
 *              (admin-allowlist.ts) AND the provider verified it (`ev`).
 * Signed with SESSION_SECRET, like the session itself; no secret, no answer.
 */
export function getCustomerAdminStatus(cookieStore: CookieReader): {
  signedIn: boolean;
  email: string | null;
} {
  const secret = process.env.SESSION_SECRET || "";
  if (!secret) return { signedIn: false, email: null };
  const session = verifyCustomerSession(cookieStore.get(CUSTOMER_COOKIE_NAME)?.value, secret);
  if (!session) return { signedIn: false, email: null };
  if (!isAdminEmail(session.e, session.ev)) return { signedIn: true, email: null };
  return { signedIn: true, email: String(session.e).trim().toLowerCase() };
}

/**
 * The Set-Cookie that ends this browser's customer session, but ONLY when that
 * session is itself an admin identity (verified, allow-listed): admin sign-out
 * must end every identity that grants admin here, and must not sign out an
 * unrelated customer. Null when there is nothing to clear.
 */
export function customerAdminClearCookieHeader(cookieStore: CookieReader): string | null {
  return getCustomerAdminStatus(cookieStore).email ? buildCustomerSessionClearCookieHeader() : null;
}

/** The key admin sessions are signed with: SESSION_SECRET, else derived from the admin password. */
function adminSessionSecret(): string {
  const secret = process.env.SESSION_SECRET || "";
  if (secret) return secret;
  const pw = process.env.GATETEST_ADMIN_PASSWORD || "";
  return pw ? crypto.createHmac("sha256", pw).update("gatetest-admin-session-key-v1").digest("hex") : "";
}

/**
 * Open a new admin session: record it, then sign the cookie that names it.
 * Returns null when it could not be recorded or signed; the caller must then
 * refuse the sign-in (no row, no session).
 */
export async function issueAdminSession(
  login: string,
  kind: AdminSessionKind,
): Promise<{ token: string; maxAgeSeconds: number } | null> {
  const secret = adminSessionSecret();
  if (!secret) return null;
  const expiresAt = new Date(Date.now() + SESSION_MAX_AGE_SECONDS * 1000);
  const jti = await createAdminSession(login, kind, expiresAt);
  if (!jti) return null;
  return { token: signSession(login, secret, jti, kind), maxAgeSeconds: SESSION_MAX_AGE_SECONDS };
}

/** Set-Cookie value for a freshly issued admin session. */
export function buildAdminSessionCookieHeader(token: string): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${token}`,
    `Max-Age=${SESSION_MAX_AGE_SECONDS}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (process.env.NODE_ENV === "production") parts.push("Secure");
  return parts.join("; ");
}

/** Set-Cookie value that clears the admin session cookie. */
export function buildAdminSessionClearCookieHeader(): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "Max-Age=0",
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (process.env.NODE_ENV === "production") parts.push("Secure");
  return parts.join("; ");
}

/**
 * The admin session cookie (GitHub or password sign-in) as a login, or null.
 * The signature, expiry and allowlist are checked first (no I/O); then the
 * session must be live in admin_sessions. An unreadable store is "not
 * checked" and yields null: it never grants admin.
 */
export async function getAdminSessionLoginAsync(cookieStore: CookieReader): Promise<string | null> {
  const secret = adminSessionSecret();
  if (!secret) return null;
  const payload = verifySession(cookieStore.get(SESSION_COOKIE_NAME)?.value, secret);
  if (!payload) return null;
  if (payload.k === "github") {
    const status = getAdminConfig();
    if (!status.ok || !status.config) return null;
    if (!status.config.allowlist.includes(payload.u.toLowerCase())) return null;
  } else if (!process.env.GATETEST_ADMIN_PASSWORD || payload.u !== "admin") {
    return null;
  }
  const state = await adminSessionState(payload.j, payload.u);
  return state === "active" ? payload.u : null;
}

/**
 * What a step-up (`gt_admin_fresh`) cookie is bound to, or null when this
 * request has no session to bind to (a machine token, no sign-in): the live
 * admin session's id, else a hash of the allowlisted customer sign-in cookie.
 * A different session, or a revoked one, can never present the same binding.
 */
export async function adminStepUpBindingAsync(cookieStore: CookieReader): Promise<string | null> {
  if (await getAdminSessionLoginAsync(cookieStore)) {
    const payload = verifySession(cookieStore.get(SESSION_COOKIE_NAME)?.value, adminSessionSecret());
    return payload?.j ? `admin:${payload.j}` : null;
  }
  const raw = cookieStore.get(CUSTOMER_COOKIE_NAME)?.value || "";
  if (raw && getCustomerAdminStatus(cookieStore).email) {
    return `customer:${crypto.createHash("sha256").update(raw).digest("hex")}`;
  }
  return null;
}

/**
 * End the session this request's cookie names (logout). Verifies the
 * signature only, so an expired but genuine cookie can still be ended.
 * Returns true when a session id was found and recorded as revoked.
 */
export async function revokeCurrentAdminSession(cookieStore: CookieReader): Promise<boolean> {
  const secret = adminSessionSecret();
  if (!secret) return false;
  const payload = verifySession(cookieStore.get(SESSION_COOKIE_NAME)?.value, secret);
  if (!payload) return false;
  return revokeAdminSession(payload.j);
}

/**
 * The one definition of "who is signed in as admin" (Doctrine #4), in order:
 *   1. the admin session cookie (GitHub OAuth login on the allowlist, or the
 *      admin-password sign-in, which reads "admin"), live in admin_sessions;
 *   2. a customer sign-in whose provider-verified email is on the allowlist
 *      (GATETEST_ADMIN_EMAILS, or an email entry in GATETEST_ADMIN_USERNAMES)
 *      → that email, so the admin shows who is signed in.
 * The old `gt_admin` cookie (an HMAC of the password, the same value for every
 * login and impossible to revoke) is no longer accepted. The /admin shell
 * layout, the /admin pages and requireAdminRouteAsync (admin-guard.ts) all
 * call this one.
 */
export async function getAdminLoginFromCookiesAsync(cookieStore: CookieReader): Promise<string | null> {
  const login = await getAdminSessionLoginAsync(cookieStore);
  if (login) return login;
  const customer = getCustomerAdminStatus(cookieStore);
  return customer.email;
}
