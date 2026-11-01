import { requireOperatorSession, json } from "@/app/lib/control/stepup/http";
import { authenticationOptions } from "@/app/lib/control/stepup/passkey";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: Request) {
  const b = await requireOperatorSession(req);
  if (!b.ok) return b.response;
  const r = await authenticationOptions(b.ctx.login);
  if (r.ok) return json({ options: r.options });
  return json({ error: r.reason }, r.reason === "no_passkey" ? 404 : 503);
}
