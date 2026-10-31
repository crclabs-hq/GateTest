/**
 * Shared request plumbing for the /api/control/stepup/* routes: authenticate,
 * parse, rate-limit (fail closed), and turn a verified factor into a grant.
 */

import { createHash } from "node:crypto";
import { clientIp } from "@lib/client-ip";
import { requireActor } from "./authz-contract"; // swap to "../authz" when console/s0-core lands
import { consumeStepUpGrant, issueGrant } from "./index";
import { checkAllowed, recordFailure } from "./rate";
import { hasPasskey } from "./passkey";
import { hasConfirmedTotp } from "./totp";

export type Body = Record<string, unknown>;
export type Ctx = { login: string; role: string; sessionId: string; ip: string; body: Body };
export type Outcome = { ok: boolean; reason?: string };

const MAX_BODY_BYTES = 32 * 1024;
export const ENROLL_ACTION = "stepup.enroll";

export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
  });
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Authenticate (operator, mutating) and parse a bounded JSON body. */
export async function begin(req: Request): Promise<{ ok: true; ctx: Ctx } | { ok: false; response: Response }> {
  const auth = await requireActor(req, { role: "operator", mutating: true });
  if (!auth.ok) return auth;
  let body: Body = {};
  try {
    const text = await req.text();
    if (text.length > MAX_BODY_BYTES) return { ok: false, response: json({ error: "too_large" }, 413) };
    const parsed: unknown = text ? JSON.parse(text) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not_object");
    body = parsed as Body;
  } catch {
    return { ok: false, response: json({ error: "bad_json" }, 400) };
  }
  const { login, role, sessionId } = auth.actor;
  return { ok: true, ctx: { login, role, sessionId, ip: clientIp(req) || "unknown", body } };
}

/** Adding a second factor needs a fresh grant once any factor exists (a stolen session must not add its own). */
export async function enrollGate(ctx: Ctx): Promise<Response | null> {
  let existing: boolean;
  try {
    existing = (await hasPasskey(ctx.login)) || (await hasConfirmedTotp(ctx.login));
  } catch {
    return json({ error: "store_unavailable" }, 503);
  }
  if (!existing) return null;
  const g = await consumeStepUpGrant(ctx.sessionId, ENROLL_ACTION, sha256Hex(ctx.login));
  return g.ok ? null : json({ error: "step_up_required", reason: g.reason }, 403);
}

function bindingOf(body: Body): { action: string; inputSha256: string } | null {
  const { action, inputSha256 } = body;
  if (typeof action !== "string" || !action || typeof inputSha256 !== "string") return null;
  return { action, inputSha256 };
}

/** Rate-check, run the factor check, record a failure, or mint the grant for body.{action,inputSha256}. */
export async function verifyAndGrant(ctx: Ctx, check: () => Promise<Outcome>, opts: { grantOptional?: boolean } = {}): Promise<Response> {
  const rate = await checkAllowed(ctx.login, ctx.ip);
  if (!rate.ok) return json({ error: rate.reason }, rate.reason === "locked" ? 429 : 503);
  const binding = bindingOf(ctx.body);
  if (!binding && !opts.grantOptional) return json({ error: "action_and_input_hash_required" }, 400);
  const res = await check();
  if (!res.ok) {
    if (res.reason === "store_unavailable") return json({ error: "store_unavailable" }, 503);
    const recorded = await recordFailure(ctx.login, ctx.ip);
    return recorded ? json({ error: "verification_failed" }, 401) : json({ error: "store_unavailable" }, 503);
  }
  if (!binding) return json({ ok: true });
  const g = await issueGrant(ctx.sessionId, binding.action, binding.inputSha256);
  if (!g.ok) return json({ error: g.reason === "store_unavailable" ? "store_unavailable" : "bad_binding", reason: g.reason }, g.reason === "store_unavailable" ? 503 : 400);
  return json({ ok: true, grantExpiresInSeconds: g.expiresInSeconds });
}
