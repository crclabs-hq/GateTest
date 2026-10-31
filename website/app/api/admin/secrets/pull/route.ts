/**
 * POST /api/admin/secrets/pull — "Pull now": ask the box to pull Tallrig's
 * secrets straight away (GT-F.96).
 *
 * Admin + same-origin + step-up, no-store, audited. It writes one timestamp to
 * the contract's request file (lib/secrets/tallrig-pull-contract.js
 * `pullRequestPath()`); the box's path unit sees it and runs the pull. The
 * `{ allowDrop: true }` writes exactly `allow-drop` instead, which lets the
 * pull remove names Tallrig no longer has ("Apply removals"). The
 * answer is 202 "pull requested" — a request, not a result: the panel then
 * re-reads the status file, which is the only proof a pull happened. When the
 * directory cannot be written the answer is a 503 with the reason, never a
 * pretend success.
 */

import { NextRequest } from "next/server";
import { actorOfAsync, auditQuietly, requireAdminAsync, noStoreJson, openStore } from "@/app/lib/secrets/http";
import { requestPull } from "@/app/lib/secrets/tallrig-source";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  const refused = await requireAdminAsync(req, { mutating: true, fresh: true });
  if (refused) return refused;
  let allowDrop = false;
  try {
    allowDrop = ((await req.json()) as { allowDrop?: unknown }).allowDrop === true;
  } catch {
    allowDrop = false;
  }
  const result = requestPull({ env: process.env, allowDrop });
  await auditQuietly(openStore(), {
    ...await actorOfAsync(req),
    action: "pull",
    outcome: result.ok ? "requested" : result.reason,
    detail: allowDrop ? "allow-drop" : null,
  });
  if (!result.ok) return noStoreJson({ error: "pull_not_requested", reason: result.reason }, 503);
  return noStoreJson({ ok: true, requested: true, requestedAt: result.requestedAt }, 202);
}
