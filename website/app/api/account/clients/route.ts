/**
 * /api/account/clients (GT-C.23): GET ?period=YYYY-MM lists clients with scan counts; GET adds
 * &report=<id> for a branded HTML export; POST/PUT/DELETE manage clients. Identity is the verified
 * session email, never the body; another account's id answers 404; mutations are CSRF-checked.
 */
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
import { readJsonBody } from "@/app/lib/json-body";
import { csrfOk } from "@/app/lib/password-auth-http";
import { emailNotVerified, sessionAccount } from "@/app/lib/verified-account";
import { publicError } from "@/app/lib/api-error";

const store = require("@/app/lib/client-groups-store");
const { recordClientReportDownloaded } = require("@/app/lib/scan-evidence-hooks") as {
  recordClientReportDownloaded: (sql: unknown, o: Record<string, unknown>) => Promise<unknown>;
};

export const dynamic = "force-dynamic";
const NO_STORE = { "cache-control": "no-store" };
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

async function requireSessionEmail(): Promise<{ email: string; login: string | null } | { refusal: NextResponse }> {
  const a = await sessionAccount();
  if (a.state === "verified") return { email: a.email, login: a.login ?? null };
  if (a.state === "unverified") return { refusal: emailNotVerified() };
  return { refusal: json({ error: "Sign in to manage clients" }, 401) };
}

export async function GET(req: NextRequest) {
  const who = await requireSessionEmail();
  if ("refusal" in who) return who.refusal;
  const range = store.periodRange(req.nextUrl.searchParams.get("period"));
  if (!range) return json({ error: "period must be YYYY-MM" }, 400);
  const format = req.nextUrl.searchParams.get("format");
  const reportId = req.nextUrl.searchParams.get("report");
  if (format !== null && format !== "json" && format !== "csv") return json({ error: "format must be json or csv" }, 400);
  if (reportId !== null && format === "csv") return json({ error: "report and format=csv cannot be combined" }, 400);
  try {
    const { clients, unattributed } = typeof store.listClientsWithAttribution === "function"
      ? await store.listClientsWithAttribution(getDb(), who.email, range)
      : { clients: await store.listClients(getDb(), who.email, range), unattributed: null };
    if (format === "csv") {
      await recordClientReportDownloaded({ getDb }, { email: who.email, login: who.login, period: range.period, format: "csv", req });
      return new NextResponse(store.renderAttributionCsv(clients, range, unattributed), {
        headers: { ...NO_STORE, "content-type": "text/csv; charset=utf-8", "x-content-type-options": "nosniff",
          "content-disposition": `attachment; filename="client-attribution-${range.period}.csv"` },
      });
    }
    if (reportId === null) return json(unattributed ? { period: range.period, clients, unattributed } : { period: range.period, clients });
    const client = clients.find((c: { id: string }) => c.id === reportId);
    if (!client) return json({ error: "client not found" }, 404);
    const safeId = String(client.id).replace(/[^A-Za-z0-9_-]/g, "");
    await recordClientReportDownloaded({ getDb }, { email: who.email, login: who.login, reportId: safeId, period: range.period, format: "html", req });
    return new NextResponse(store.renderClientReport(client, range), {
      headers: { ...NO_STORE, "content-type": "text/html; charset=utf-8", "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https:",
        "content-disposition": `attachment; filename="client-report-${safeId}-${range.period}.html"` },
    });
  } catch (err) {
    return json(publicError(err, "database_unavailable", "account/clients"), 503);
  }
}

async function mutate(req: NextRequest, run: (email: string, body: Record<string, unknown>) => Promise<NextResponse>) {
  if (!csrfOk(req)) return json({ error: "cross_origin" }, 403);
  const who = await requireSessionEmail();
  if ("refusal" in who) return who.refusal;
  const read = await readJsonBody(req, { maxBytes: 64 * 1024 });
  if (!read.ok) return json({ error: "invalid JSON body" }, read.status);
  try {
    return await run(who.email, (read.body ?? {}) as Record<string, unknown>);
  } catch (err) {
    return json(publicError(err, "database_unavailable", "account/clients"), 503);
  }
}

export const POST = (req: NextRequest) => mutate(req, async (email, body) => {
  const input = store.parseClientInput(body);
  if (input.invalid) return json({ error: "invalid_request", code: "invalid_request", field: input.invalid }, 400);
  const id = await store.createClient(getDb(), email, input);
  return id ? json({ id }, 201) : json({ error: "a client with that name exists" }, 409);
});

export const PUT = (req: NextRequest) => mutate(req, async (email, body) => {
  const input = store.parseClientInput(body, { partial: true });
  if (input.invalid) return json({ error: "invalid_request", code: "invalid_request", field: input.invalid }, 400);
  const ok = await store.updateClient(getDb(), email, String(body.id ?? ""), input);
  return ok ? json({ ok: true }) : json({ error: "client not found" }, 404);
});

export const DELETE = (req: NextRequest) => mutate(req, async (email, body) => {
  const ok = await store.deleteClient(getDb(), email, String(body.id ?? ""));
  return ok ? json({ ok: true }) : json({ error: "client not found" }, 404);
});
