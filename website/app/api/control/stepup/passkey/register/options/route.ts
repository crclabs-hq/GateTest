import { requireOperatorSession, enrollGate, json } from "@/app/lib/control/stepup/http";
import { registrationOptions } from "@/app/lib/control/stepup/passkey";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: Request) {
  const b = await requireOperatorSession(req);
  if (!b.ok) return b.response;
  const refused = await enrollGate(b.ctx);
  if (refused) return refused;
  const r = await registrationOptions(b.ctx.login);
  return r.ok ? json({ options: r.options }) : json({ error: r.reason }, 503);
}
