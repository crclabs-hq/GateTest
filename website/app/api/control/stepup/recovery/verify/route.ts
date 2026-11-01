import { requireOperatorSession, verifyAndGrant } from "@/app/lib/control/stepup/http";
import { consumeRecoveryCode } from "@/app/lib/control/stepup/totp";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: Request) {
  const b = await requireOperatorSession(req);
  if (!b.ok) return b.response;
  const code = String(b.ctx.body.code ?? "");
  return verifyAndGrant(b.ctx, () => consumeRecoveryCode(b.ctx.login, code));
}
