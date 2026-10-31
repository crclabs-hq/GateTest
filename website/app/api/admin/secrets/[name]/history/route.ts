/**
 * GET  /api/admin/secrets/[name]/history        — the kept previous versions
 * POST /api/admin/secrets/[name]/history { id } — restore one as the live value
 *
 * GET is admin-only metadata (id, fingerprint, who/when replaced, whether the
 * key that sealed it is loaded): never a value. POST is admin + same-origin +
 * step-up like set: the version is decrypted under its own key and name,
 * re-sealed under the write key, audited as `restore`, and the replaced value
 * is itself kept, so a restore can be undone. Then the env file is re-rendered.
 */

import { NextRequest } from "next/server";
import {
  actorOfAsync, auditQuietly, errorResponse, requireAdminAsync, nameParam, noStoreJson, openStore, paths, storeUnavailable,
} from "@/app/lib/secrets/http";
import { applyNow } from "@/app/lib/secrets/panel";
import { checkName } from "@/app/lib/secrets/reserved";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ name: string }> };

export async function GET(req: NextRequest, ctx: Ctx) {
  const refused = await requireAdminAsync(req);
  if (refused) return refused;
  const name = await nameParam(ctx);
  const store = openStore();
  if (!store) return storeUnavailable();
  try {
    const versions = await store.history(name);
    await auditQuietly(store, { ...(await actorOfAsync(req)), action: "history_read", name, outcome: "ok", detail: `versions=${versions.length}` });
    return noStoreJson({ versions });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest, ctx: Ctx) {
  const refused = await requireAdminAsync(req, { mutating: true, fresh: true });
  if (refused) return refused;
  const name = await nameParam(ctx);
  const store = openStore();
  if (!store) return storeUnavailable();
  const who = await actorOfAsync(req);
  let id: unknown;
  try {
    id = ((await req.json()) as { id?: unknown }).id;
  } catch {
    id = undefined;
  }
  let result: { fingerprint: string; warnings: string[] };
  try {
    result = await store.restore(name, id, who);
  } catch (err) {
    const code = (err as { code?: string }).code || "error";
    await auditQuietly(store, { ...who, action: "restore", name: checkName(name).ok ? name : null, outcome: code });
    return errorResponse(err);
  }
  const apply = await applyNow({ store, unitEnvFile: paths().unitEnvFile, allowRemoving: [], ctx: who });
  return noStoreJson({ ok: true, fingerprint: result.fingerprint, apply, ...(result.warnings.length ? { warnings: result.warnings } : {}) });
}
