import { requireOperatorSession, verifyAndGrant } from "@/app/lib/control/stepup/http";
import { verifyAuthentication } from "@/app/lib/control/stepup/passkey";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: Request) {
  const b = await requireOperatorSession(req);
  if (!b.ok) return b.response;
  const response = (b.ctx.body.response ?? {}) as Record<string, unknown>;
  return verifyAndGrant(b.ctx, () => verifyAuthentication(b.ctx.login, response));
}
