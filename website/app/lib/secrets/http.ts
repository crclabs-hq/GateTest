/**
 * HTTP glue shared by every /api/admin/secrets/** route and /api/admin/step-up.
 *
 * One gate for all of them, in this order (1 and 2 are requireAdminRouteAsync in
 * app/lib/admin-guard.ts, the gate every admin route shares):
 *   1. isAdminRequestAsync()          — the admin password cookie (or the internal
 *      admin token); the GitHub-OAuth admin session and the allowlisted,
 *      provider-verified customer email the /admin pages also accept
 *      (getAdminLoginFromCookiesAsync) are honoured too, so a page that
 *      renders never answers 401 on its own API. Neither is enough to write:
 *   2. csrfOk() on every mutating request — the same-origin check the password
 *      routes use (app/lib/password-auth-http.ts), imported, not re-written
 *   3. a valid `gt_admin_fresh` cookie for set / delete / reveal / apply —
 *      minted ONLY by POST /api/admin/step-up after the password is typed
 * and every answer carries `cache-control: no-store`.
 *
 * The service logic lives in panel.js / store.js (plain CommonJS, tested in
 * node); this file only wires Next to it.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireAdminRouteAsync } from "@/app/lib/admin-guard";
import { SESSION_COOKIE_NAME, getAdminLoginFromCookiesAsync, getAdminSessionLoginAsync } from "@/app/lib/admin-session";
import { clientIp } from "@lib/client-ip";
import { getDb } from "@/app/lib/db";
import { createSecretsStore } from "./store";
import { createPgAdapter } from "./store-pg";
import { FRESH_COOKIE_NAME, freshKey, verifyFreshToken } from "./step-up";
import { sendSecurityAlert } from "./security-alert";
import { unitEnvPath } from "./materialize";
import { appEnvPath, readAppEnv } from "./shadow";

const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

type SecretsStore = ReturnType<typeof createSecretsStore>;

/** JSON answer with no-store — the only way these routes respond. */
export function noStoreJson(body: unknown, status = 200, headers: Record<string, string> = {}): NextResponse {
  return NextResponse.json(body, { status, headers: { ...NO_STORE_HEADERS, ...headers } });
}

/**
 * Authenticate a request. Returns a response to send when refused, or null.
 * `mutating` adds the same-origin check; `fresh` adds the step-up check.
 */
export async function requireAdminAsync(req: NextRequest, opts: { mutating?: boolean; fresh?: boolean } = {}): Promise<NextResponse | null> {
  // Steps 1 and 2 are the one admin gate every admin route uses
  // (lib/admin-guard.ts): 401 unauthorized / 403 cross_origin, no-store.
  // `mutating` is passed as an explicit boolean so this gate behaves exactly
  // as before — same-origin only when the route asks for it.
  const refused = await requireAdminRouteAsync(req, { mutating: Boolean(opts.mutating) });
  if (refused) return refused;
  if (opts.fresh) {
    const verdict = verifyFreshToken(req.cookies.get(FRESH_COOKIE_NAME)?.value || "", freshKey(process.env), Date.now());
    if (!verdict.ok) return noStoreJson({ error: "step_up_required", reason: verdict.reason }, 403);
  }
  return null;
}

export async function actorOfAsync(req: NextRequest): Promise<{ actor: string; ip: string }> {
  const login = await getAdminLoginFromCookiesAsync(req.cookies);
  // An allowlisted customer sign-in is labelled by its email (admin-session.ts).
  const actor = !login || login === "admin" ? "admin" : login.includes("@") ? `email:${login}` : `github:${login}`;
  return { actor, ip: clientIp(req) };
}

/**
 * The id of the admin session this request signed in with, or null (a machine
 * token, a customer sign-in, an unverifiable cookie). The cookie's signature and
 * live session row are verified by getAdminSessionLoginAsync FIRST, so the
 * payload read here is the one that call vouched for.
 */
export async function signedInSessionId(req: NextRequest): Promise<string | null> {
  if (!(await getAdminSessionLoginAsync(req.cookies))) return null;
  try {
    const raw = req.cookies.get(SESSION_COOKIE_NAME)?.value || "";
    const payload = JSON.parse(Buffer.from(raw.split(".")[0] || "", "base64url").toString("utf8")) as { j?: unknown };
    return typeof payload.j === "string" && payload.j ? payload.j : null;
  } catch {
    return null;
  }
}

/** The store over Postgres, or null when DATABASE_URL is not configured. */
export function openStore(): SecretsStore | null {
  try {
    // The lockout alarm goes out over GateTest's own mail path and its outcome
    // (delivered / not delivered) is written to the audit trail either way.
    let store: SecretsStore | null = null;
    const alert = async (text: string): Promise<void> => {
      const r = await sendSecurityAlert(text);
      await auditQuietly(store, { actor: "system", action: "lockout_alert", ip: "server", outcome: r.delivered ? "delivered" : "not_delivered", detail: r.reason || null });
    };
    store = createSecretsStore({ adapter: createPgAdapter(getDb()), alert });
    return store;
  } catch {
    return null;
  }
}

export function paths(): { unitEnvFile: string; appEnvFile: string } {
  return { unitEnvFile: unitEnvPath(process.env), appEnvFile: appEnvPath(process.env) };
}

export function appEnvMap(): Map<string, string> | null {
  return readAppEnv(paths().appEnvFile);
}

/** Map a thrown error to the contract's status + code. Never echoes a value. */
export function errorResponse(err: unknown): NextResponse {
  const e = err as { name?: string; code?: string; status?: number; reason?: string };
  if (e && e.name === "SecretsError" && e.code && e.status) return noStoreJson({ error: e.code }, e.status);
  if (e && e.name === "GuardRefusal") return guardResponse(err as GuardLike);
  if (e && e.name === "StoreUnavailable") return noStoreJson({ error: "store_unavailable", reason: e.reason }, 503);
  if (e && e.name === "DecryptFailed") return noStoreJson({ error: "store_unavailable", reason: "decrypt_failed" }, 503);
  return noStoreJson({ error: "store_unavailable", reason: "database_error" }, 503);
}

type GuardLike = { code: string; status: number; retryAfter: number | null };

/** A step-up / reveal limit refusal: 429 with Retry-After, or 503 when the counters are down. */
export function guardResponse(g: GuardLike): NextResponse {
  if (g.status === 503) return noStoreJson({ error: "store_unavailable", reason: g.code }, 503);
  const headers: Record<string, string> = g.retryAfter ? { "Retry-After": String(g.retryAfter) } : {};
  return noStoreJson({ error: g.code, ...(g.retryAfter ? { retryAfter: g.retryAfter } : {}) }, g.status, headers);
}

export const storeUnavailable = (): NextResponse =>
  noStoreJson({ error: "store_unavailable", reason: "database_url_missing" }, 503);

/** Audit a call; a failed audit write never turns a read into a 500. */
export async function auditQuietly(store: SecretsStore | null, entry: {
  actor: string; action: string; name?: string | null; ip: string; outcome: string; detail?: string | null;
}): Promise<void> {
  if (!store) return;
  try {
    await store.audit(entry, []);
  } catch {
    // error-ok — the chain shows the gap; the response is unchanged
  }
}

/** Route params in Next 16 arrive as a Promise. */
export async function nameParam(ctx: { params: Promise<{ name: string }> }): Promise<string> {
  const p = await ctx.params;
  return decodeURIComponent(String(p.name || ""));
}
