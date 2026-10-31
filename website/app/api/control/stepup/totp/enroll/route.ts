import { requireOperatorSession, enrollGate, json } from "@/app/lib/control/stepup/http";
import { enrollTotp } from "@/app/lib/control/stepup/totp";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ISSUER = "GateTest Mission Control";

export async function POST(req: Request) {
  const b = await requireOperatorSession(req);
  if (!b.ok) return b.response;
  const refused = await enrollGate(b.ctx);
  if (refused) return refused;
  const r = await enrollTotp(b.ctx.login, ISSUER);
  if (r.ok) return json({ secret: r.secret, otpauthUri: r.otpauthUri });
  return json({ error: r.reason }, r.reason === "already_enrolled" ? 409 : 503);
}
