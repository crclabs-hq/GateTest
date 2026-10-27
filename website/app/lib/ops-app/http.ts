/**
 * GateTest Ops app: the Next glue for /api/admin/app/**. A route reads the
 * request, hands a context to one of the plain functions in app-api.js, and
 * sends the answer. Authentication is the device token (+ signature for
 * actions), enforced by the guard each route file wraps its handler in
 * (requireDeviceAuth / requireCronSecret, implemented in app-api.js), not the
 * admin cookie: these routes are called by the phone. Every answer is JSON
 * with `cache-control: no-store`.
 *
 * Pairing-code minting and the device list/revoke live under
 * /api/admin/ops-devices/** and ARE behind the admin gate.
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
import { gluecronApi, gluecronWebBase } from "@/app/lib/gluecron-client";
import { SIBLING_REGISTRY, resolveSiblingUrl } from "@/app/lib/platform-siblings";
import * as engineBuild from "@/app/lib/engine-build";
import * as pullDeployStatus from "@/app/lib/pull-deploy-status";
import { ensureSchema } from "./schema";
import { createGluecronSource } from "./gluecron-source";

const NO_STORE = { "cache-control": "no-store" } as const;
const SIBLING_TIMEOUT_MS = 5000;

export type OpsAnswer = { status: number; body: unknown };
export type OpsContext = {
  sql: ReturnType<typeof getDb>;
  headers: Headers;
  method: string;
  path: string;
  rawBody: string;
  now: Date;
  deps: Record<string, unknown>;
};

export function opsJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

let schemaReady = false;

/** The database, with the app's tables ensured (CREATE IF NOT EXISTS is idempotent, so caching the fact is safe). */
export async function openOpsDb(): Promise<ReturnType<typeof getDb> | null> {
  try {
    const sql = getDb();
    if (!schemaReady) {
      await ensureSchema(sql);
      schemaReady = true;
    }
    return sql;
  } catch {
    return null;
  }
}

async function fetchSibling(id: string): Promise<Record<string, unknown>> {
  const sibling = SIBLING_REGISTRY.find((s: { id: string }) => s.id === id);
  if (!sibling) throw new Error(`unknown sibling ${id}`);
  const res = await fetch(resolveSiblingUrl(sibling), { signal: AbortSignal.timeout(SIBLING_TIMEOUT_MS), headers: { accept: "application/json" }, cache: "no-store" });
  if (!res.ok) throw new Error(`answered HTTP ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

function loadSupportStore(): unknown {
  try {
    // Present once feat/support-agent-store is merged; absent until then.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require("@/app/lib/support-store");
  } catch {
    return null;
  }
}

function buildDeps(sql: ReturnType<typeof getDb>): Record<string, unknown> {
  return {
    source: createGluecronSource({ api: gluecronApi }),
    stamp: engineBuild.buildStamp(),
    lastPullDeploy: pullDeployStatus.readLastPullDeploy(),
    dbPing: async () => {
      try { await sql`SELECT 1`; return true; } catch { return false; }
    },
    fetchSibling,
    loadSupportStore,
    webBase: gluecronWebBase(),
    env: process.env,
  };
}

/** Run one app endpoint: build the context, call the handler, answer no-store. */
export async function runOpsRoute(req: NextRequest, handler: (ctx: OpsContext) => Promise<OpsAnswer>): Promise<NextResponse> {
  const sql = await openOpsDb();
  if (!sql) return opsJson({ error: "store unavailable", code: "store_unavailable" }, 503);
  const isRead = req.method === "GET" || req.method === "HEAD";
  const answer = await handler({
    sql,
    headers: req.headers,
    method: req.method,
    path: new URL(req.url).pathname,
    rawBody: isRead ? "" : await req.text(),
    now: new Date(),
    deps: buildDeps(sql),
  });
  return opsJson(answer.body, answer.status);
}
