/**
 * POST /api/admin/step-up  { password? , code? }  → 200 { ok, via, freshUntil }
 *   403 step_up_required | 401 bad_password | 401 step_up_failed
 *   429 too_many_failed | locked (24 h) | 503 store_unavailable
 *
 * The ONLY place a `gt_admin_fresh` cookie is minted (app/lib/secrets/step-up.js).
 * Requires an existing admin session AND proof it is the account holder right
 * now: the admin password, an authenticator code or unused recovery code
 * (`code`), or an admin sign-in younger than 15 minutes (send neither). A
 * machine-held admin token has none of these, so it can never step up.
 *
 * The decision, the 5-failures / 10-minute cap, the 24 h lockout and the
 * critical alert are step-up-flow.js / reveal-guard.js, counted in Postgres
 * (fail closed: a counter that cannot be written is a refusal). Same-origin
 * checked, no-store, every outcome audited.
 */

import { NextRequest } from "next/server";
import { verifyAdminPassword } from "@/app/lib/admin-auth";
import { actorOfAsync, auditQuietly, errorResponse, requireAdminAsync, noStoreJson, openStore, signedInSessionId, storeUnavailable } from "@/app/lib/secrets/http";
import { buildFreshCookieHeader, freshKey, isRecentSignIn, mintFreshToken } from "@/app/lib/secrets/step-up";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  const refused = await requireAdminAsync(req, { mutating: true });
  if (refused) return refused;
  const store = openStore();
  if (!store) return storeUnavailable();
  const who = await actorOfAsync(req);
  let body: { password?: unknown; code?: unknown } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  const signingKey = freshKey(process.env);
  if (!signingKey) return noStoreJson({ error: "bad_password" }, 401);
  const now = Date.now();
  let verdict: { ok: boolean; via?: string; error?: string };
  try {
    const jti = await signedInSessionId(req);
    const created = jti ? await store.sessionCreatedAt(jti).catch(() => null) : null;
    verdict = await store.confirmStepUp({
      actor: who.actor,
      now,
      proof: {
        password: typeof body.password === "string" ? body.password : "",
        code: typeof body.code === "string" ? body.code : "",
        recentSignIn: isRecentSignIn(created, now),
      },
      verifyPassword: verifyAdminPassword,
    });
  } catch (err) {
    await auditQuietly(store, { ...who, action: "step_up", outcome: (err as { code?: string }).code || "error" });
    return errorResponse(err);
  }
  if (!verdict.ok) {
    await auditQuietly(store, { ...who, action: "step_up", outcome: verdict.error || "refused" });
    return noStoreJson({ error: verdict.error }, verdict.error === "step_up_required" ? 403 : 401);
  }
  const { token, freshUntil } = mintFreshToken(signingKey, now);
  await auditQuietly(store, { ...who, action: "step_up", outcome: "ok", detail: `via=${verdict.via}` });
  return noStoreJson({ ok: true, via: verdict.via, freshUntil }, 200, {
    "Set-Cookie": buildFreshCookieHeader(token, process.env.NODE_ENV === "production"),
  });
}
