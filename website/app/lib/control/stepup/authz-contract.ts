/**
 * TEMPORARY shim for the authz module that branch `console/s0-core` is writing
 * (website/app/lib/control/authz.ts). It pins the signature this directory
 * codes against and FAILS CLOSED at runtime: until the real module lands every
 * step-up route answers 503 and nothing is reachable.
 *
 * Swap, once core has merged, is ONE line in stepup/http.ts:
 *   import { requireActor } from "./authz-contract";
 * becomes
 *   import { requireActor } from "../authz";
 * after which this file is deleted. The types below must match the real ones.
 */

export type Role = "viewer" | "operator" | "owner";

export type ActorContext = { login: string; role: string; sessionId: string };

export type RequireActorResult = { ok: true; actor: ActorContext } | { ok: false; response: Response };

export type RequireActor = (req: Request, opts: { role: Role; mutating: boolean }) => Promise<RequireActorResult>;

export const requireActor: RequireActor = async () => ({
  ok: false,
  response: new Response(JSON.stringify({ error: "authz_not_wired", reason: "control authz module has not landed" }), {
    status: 503,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  }),
});
