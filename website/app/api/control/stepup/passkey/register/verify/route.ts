import { requireOperatorSession, json } from "@/app/lib/control/stepup/http";
import { verifyRegistration } from "@/app/lib/control/stepup/passkey";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The challenge is bound to this login and was only issued behind enrollGate, so no second gate here. */
export async function POST(req: Request) {
  const b = await requireOperatorSession(req);
  if (!b.ok) return b.response;
  const r = await verifyRegistration(b.ctx.login, (b.ctx.body.response ?? {}) as Record<string, unknown>);
  if (r.ok) return json({ ok: true });
  return json({ error: r.reason }, r.reason === "store_unavailable" ? 503 : 400);
}
