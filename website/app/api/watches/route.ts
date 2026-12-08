/**
 * Watches API — list, add, update, remove monitored domains/repos.
 *
 * GET    /api/watches                  → list all watches (admin)
 * POST   /api/watches                  → add a watch { target_type, target, interval_minutes?, auto_fix_enabled? }
 * PATCH  /api/watches?id=<id>          → update a watch
 * DELETE /api/watches?id=<id>          → remove a watch
 * POST   /api/watches/run?id=<id>      → trigger immediate scan + heal
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import { requireAdminRouteAsync, adminLoginOfAsync } from "@/app/lib/admin-guard";
import { getDb } from "../../lib/db";
import { withTenantQuery, withTenantTransaction } from "@/app/lib/tenant-rls.js";
import { publicError } from "@/app/lib/api-error";

export const dynamic = "force-dynamic";
const MAX_BODY_BYTES = 16 * 1024;

export async function GET(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req);
  if (refused) return refused;

  try {
    const sql = getDb();
    const watches = await sql`
      SELECT id, owner_login, target_type, target, interval_minutes, enabled,
             last_checked_at, last_status, last_issue_count, auto_fix_enabled,
             created_at, updated_at
      FROM watches
      ORDER BY created_at DESC
      LIMIT 100
    `;
    return NextResponse.json({ watches });
  } catch (err) {
    return NextResponse.json(publicError(err, "database_unavailable", "watches"), { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req, { mutating: true });
  if (refused) return refused;
  const admin = { login: await adminLoginOfAsync(req) };

  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    return NextResponse.json(
      { error: read.status === 413 ? "Request body too large" : "Invalid request" },
      { status: read.status }
    );
  }
  const body = read.body as { target_type?: string; target?: string; interval_minutes?: number; auto_fix_enabled?: boolean };

  const targetType = body.target_type === "repo" ? "repo" : "server";
  const target = (body.target || "").trim();
  const interval = Math.max(5, Math.min(1440, Number(body.interval_minutes) || 15));
  const autoFix = body.auto_fix_enabled !== false;

  if (!target) return NextResponse.json({ error: "target required" }, { status: 400 });
  if (targetType === "server" && !/^https?:\/\//i.test(target)) {
    return NextResponse.json({ error: "server target must be a full URL (http:// or https://)" }, { status: 400 });
  }
  if (targetType === "repo" && !/^[\w-]+\/[\w.-]+$/.test(target)) {
    return NextResponse.json({ error: "repo target must be owner/repo format" }, { status: 400 });
  }

  try {
    const sql = getDb();
    const inserted = (await withTenantQuery(sql, admin.login, (tx) => tx`
      INSERT INTO watches (owner_login, target_type, target, interval_minutes, auto_fix_enabled)
      VALUES (${admin.login}, ${targetType}, ${target}, ${interval}, ${autoFix})
      ON CONFLICT (owner_login, target_type, target)
      DO UPDATE SET interval_minutes = EXCLUDED.interval_minutes,
                    auto_fix_enabled = EXCLUDED.auto_fix_enabled,
                    enabled = TRUE,
                    updated_at = NOW()
      RETURNING id, target_type, target, interval_minutes, enabled, auto_fix_enabled
    `)) as Array<Record<string, unknown>>;
    return NextResponse.json({ watch: inserted[0] }, { status: 201 });
  } catch (err) {
    return NextResponse.json(publicError(err, "database_unavailable", "watches"), { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req, { mutating: true });
  if (refused) return refused;
  const admin = { login: await adminLoginOfAsync(req) };

  const id = req.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });

  try {
    const sql = getDb();
    await withTenantQuery(sql, admin.login, (tx) => tx`DELETE FROM watches WHERE id = ${Number(id)} AND owner_login = ${admin.login}`);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(publicError(err, "database_unavailable", "watches"), { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req, { mutating: true });
  if (refused) return refused;
  const admin = { login: await adminLoginOfAsync(req) };

  const id = req.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });

  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    return NextResponse.json(
      { error: read.status === 413 ? "Request body too large" : "Invalid request" },
      { status: read.status }
    );
  }
  const body = read.body as { enabled?: boolean; interval_minutes?: number; auto_fix_enabled?: boolean };

  try {
    const sql = getDb();
    const hasEnabled = typeof body.enabled === "boolean";
    const hasInterval = typeof body.interval_minutes === "number";
    const hasAutoFix = typeof body.auto_fix_enabled === "boolean";
    if (hasEnabled || hasInterval || hasAutoFix) {
      const iv = hasInterval ? Math.max(5, Math.min(1440, body.interval_minutes as number)) : 0;
      await withTenantTransaction(sql, admin.login, (tx) => {
        const queries = [];
        if (hasEnabled) {
          queries.push(tx`UPDATE watches SET enabled = ${body.enabled}, updated_at = NOW() WHERE id = ${Number(id)} AND owner_login = ${admin.login}`);
        }
        if (hasInterval) {
          queries.push(tx`UPDATE watches SET interval_minutes = ${iv}, updated_at = NOW() WHERE id = ${Number(id)} AND owner_login = ${admin.login}`);
        }
        if (hasAutoFix) {
          queries.push(tx`UPDATE watches SET auto_fix_enabled = ${body.auto_fix_enabled}, updated_at = NOW() WHERE id = ${Number(id)} AND owner_login = ${admin.login}`);
        }
        return queries;
      });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(publicError(err, "database_unavailable", "watches"), { status: 500 });
  }
}
