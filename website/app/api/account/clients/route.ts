/**
 * /api/account/clients: agency client groups (GT-C.23), scoped to the verified session account.
 *
 *   GET    ?period=YYYY-MM          clients with repos and per-client scan counts
 *   GET    ?report=<id>&period=...  branded HTML export for one client
 *   POST   { name, logoUrl?, repos? }   create
 *   PUT    { id, name?, logoUrl?, repos? }   update
 *   DELETE { id }                    remove
 *
 * Identity is the verified session email, never the body; every store call filters on it, so
 * another account's client id answers 404. Mutations are CSRF-checked. No billing calls.
 */
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
import { readJsonBody } from "@/app/lib/json-body";
import { csrfOk } from "@/app/lib/password-auth-http";
import { emailNotVerified, sessionAccount } from "@/app/lib/verified-account";
import { publicError } from "@/app/lib/api-error";

const store = require("@/app/lib/client-groups-store");

export const dynamic = "force-dynamic";
const NO_STORE = { "cache-control": "no-store" };
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

async function owner(): Promise<{ email: string } | { refusal: NextResponse }> {
  const a = await sessionAccount();
  if (a.state === "verified") return { email: a.email };
  if (a.state === "unverified") return { refusal: emailNotVerified() };
  return { refusal: json({ error: "Sign in to manage clients" }, 401) };
}

export async function GET(req: NextRequest) {
  const who = await owner();
  if ("refusal" in who) return who.refusal;
  const range = store.periodRange(req.nextUrl.searchParams.get("period"));
  if (!range) return json({ error: "period must be YYYY-MM" }, 400);
  try {
    const clients = await store.listClients(getDb(), who.email, range);
    const reportId = req.nextUrl.searchParams.get("report");
    if (reportId === null) return json({ period: range.period, clients });
    const client = clients.find((c: { id: string }) => c.id === reportId);
    if (!client) return json({ error: "client not found" }, 404);
    return new NextResponse(store.renderClientReport(client, range), {
      headers: {
        ...NO_STORE,
        "content-type": "text/html; charset=utf-8",
        "content-disposition": `attachment; filename="client-report-${client.id}-${range.period}.html"`,
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https:",
      },
    });
  } catch (err) {
    return json(publicError(err, "database_unavailable", "account/clients"), 503);
  }
}

async function mutate(req: NextRequest, run: (email: string, body: Record<string, unknown>) => Promise<NextResponse>) {
  if (!csrfOk(req)) return json({ error: "cross_origin" }, 403);
  const who = await owner();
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
  if (input.error) return json({ error: input.error }, 400);
  const id = await store.createClient(getDb(), email, input);
  return id ? json({ id }, 201) : json({ error: "a client with that name exists" }, 409);
});

export const PUT = (req: NextRequest) => mutate(req, async (email, body) => {
  const input = store.parseClientInput(body, { partial: true });
  if (input.error) return json({ error: input.error }, 400);
  const ok = await store.updateClient(getDb(), email, String(body.id ?? ""), input);
  return ok ? json({ ok: true }) : json({ error: "client not found" }, 404);
});

export const DELETE = (req: NextRequest) => mutate(req, async (email, body) => {
  const ok = await store.deleteClient(getDb(), email, String(body.id ?? ""));
  return ok ? json({ ok: true }) : json({ error: "client not found" }, 404);
});
