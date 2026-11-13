import { requireOperatorSession, json, verifyAndGrant } from "@/app/lib/control/stepup/http";
import { generateRecoveryCodes, verifyTotp } from "@/app/lib/control/stepup/totp";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The first good code confirms enrolment and returns the recovery codes exactly once. */
export async function POST(req: Request) {
  const b = await requireOperatorSession(req);
  if (!b.ok) return b.response;
  const code = String(b.ctx.body.code ?? "");
  let first = false;
  const res = await verifyAndGrant(b.ctx, async () => {
    const v = await verifyTotp(b.ctx.login, code);
    first = Boolean(v.firstConfirm);
    return v;
  }, { grantOptional: true });
  if (!first || res.status !== 200) return res;
  const rc = await generateRecoveryCodes(b.ctx.login);
  if (!rc.ok) return json({ error: "recovery_codes_failed", reason: rc.reason }, 503);
  return json({ ok: true, enrolled: true, recoveryCodes: rc.codes });
}
