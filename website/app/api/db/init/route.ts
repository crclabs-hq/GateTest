/**
 * DB Init API — Delegates schema initialization to the canonical migration runner (ADR-003 stage 4).
 *
 * POST /api/db/init
 *
 * Idempotent: versioned migrations in `website/migrations/schema/` run inside
 * advisory-locked transactions, then scan slots and auth schema assertions run.
 * Admin-only: requires valid admin session cookie.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireAdminRouteAsync } from "@/app/lib/admin-guard";
import { getDb } from "../../../lib/db";

/* eslint-disable @typescript-eslint/no-require-imports */
const { runMigrations } = require("@/app/lib/migrate/runner") as {
  runMigrations: (adapter: unknown, dir: string) => Promise<{
    status: "applied" | "current" | "not_checked";
    applied: string[];
    current: boolean;
    notChecked: string[];
    code?: string;
  }>;
};
const { fromSql } = require("@/app/lib/migrate/adapter") as {
  fromSql: (sql: unknown) => unknown;
};
const { schemaDir } = require("@/app/lib/migrate/status") as {
  schemaDir: () => string | null;
};
const { ensureScanQueueTable } = require("@/app/lib/scan-queue-store") as {
  ensureScanQueueTable: (sql: unknown) => Promise<void>;
};
const { ensureSchema: ensurePasswordAuthSchema } = require("@/app/lib/password-auth-store") as {
  ensureSchema: (sql: unknown) => Promise<void>;
};
/* eslint-enable @typescript-eslint/no-require-imports */

const CORE_TABLES = [
  "scans",
  "customers",
  "api_keys",
  "api_calls",
  "installations",
  "scan_queue",
  "auth_tokens",
  "auth_login_failures",
  "watches",
  "heal_history",
] as const;

export async function POST(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req, { mutating: true });
  if (refused) return refused;

  const dir = schemaDir();
  if (!dir) {
    return NextResponse.json(
      { ok: false, state: "not_checked", code: "migrations_dir_missing", error: "schema migrations directory unavailable", fix: "npm run db:migrate" },
      { status: 503 },
    );
  }

  try {
    const sql = getDb();
    const migration = await runMigrations(fromSql(sql), dir);
    if (migration.status === "not_checked") {
      console.error("[db/init] migration not_checked:", migration.code || "unknown", migration.notChecked.join("; "));
      return NextResponse.json(
        {
          ok: false,
          state: "not_checked",
          code: migration.code || "migration_not_checked",
          error: "database schema migration could not be verified",
          fix: "npm run db:migrate",
        },
        { status: 503 },
      );
    }

    // Seed scan_slots and confirm schema version >= 1 for queue + password auth stores.
    await ensureScanQueueTable(sql);
    await ensurePasswordAuthSchema(sql);

    return NextResponse.json({
      ok: true,
      status: migration.status,
      applied: migration.applied,
      tables: [...CORE_TABLES],
      message: "Schema initialized via versioned migrations (idempotent — safe to run multiple times)",
    });
  } catch (err) {
    if (err && typeof err === "object" && (err as { code?: unknown }).code === "schema_not_checked") {
      return NextResponse.json(
        { state: "not_checked", error: "database schema is behind baseline", fix: "npm run db:migrate" },
        { status: 503 },
      );
    }
    console.error("[db/init] failed:", err instanceof Error ? err.message : "unknown error");
    return NextResponse.json({ ok: false, error: "schema initialization failed" }, { status: 500 });
  }
}
