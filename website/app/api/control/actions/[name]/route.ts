/**
 * POST /api/control/actions/<name>   { input: {...} }
 *
 * The only console write path (ADR-008 section 2.1). requireActor enforces
 * same-origin, the gt_console session and the action's role; the executor
 * enforces step-up, validation, the audit row and the event.
 *
 * Step-up: the executor consumes the single-use grant the /api/control/stepup
 * routes mint, bound to (session, action, sha256(input)). A store failure
 * refuses (fail closed).
 */

import { NextRequest, NextResponse } from "next/server";
import { executeAction, findAction } from "@/app/lib/control/actions";
import { refuse, requireActor } from "@/app/lib/control/authz";
import { limitSession } from "@/app/lib/control/rate";
import { atLeast } from "@/app/lib/control/roles";
import { consumeStepUpGrant } from "@/app/lib/control/stepup";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ name: string }> };

async function bodyInput(req: NextRequest): Promise<unknown> {
  try {
    const body: unknown = await req.json();
    return typeof body === "object" && body !== null ? (body as { input?: unknown }).input : undefined;
  } catch {
    return undefined; // error-ok: an unreadable body is an absent input, which validate() rejects
  }
}

export async function POST(req: NextRequest, ctx: Ctx) {
  const { name } = await ctx.params;
  // Session first: an unauthenticated caller gets the same 401 for a real and a made-up name,
  // so action names cannot be enumerated. Same-origin runs inside requireActor, as before.
  const auth = await requireActor(req, { role: "viewer", mutating: true });
  if (!auth.ok) return auth.response;
  // Rate limit after the actor check, before the action lookup (ADR-015 A29): a limited caller learns nothing about names.
  const limited = await limitSession("action", auth.actor.sessionId);
  if (limited) return limited;
  const spec = findAction(name);
  if (!spec) return refuse(404, "unknown_action");
  if (!atLeast(auth.actor.role, spec.role)) return refuse(403, "forbidden", `requires ${spec.role}`);
  auth.actor.stepUp = spec.stepUp ? spec.name : undefined;
  const result = await executeAction(name, await bodyInput(req), auth.actor, { sql: auth.sql, consumeStepUpGrant });
  if (!result.ok) return refuse(result.status, result.error, result.reason);
  return NextResponse.json(
    { ok: true, action: result.action, description: result.description, after: result.after },
    { headers: { "cache-control": "no-store" } },
  );
}
