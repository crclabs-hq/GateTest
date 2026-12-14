/** POST /api/admin/triage — parallel source/server/browser scan correlator (admin-gated). */

import { NextRequest, NextResponse } from "next/server";
import { SITE_URL } from "@/app/lib/site-url";
import { requireAdminRouteAsync } from "@/app/lib/admin-guard";
import { deriveAdminToken } from "@/app/lib/admin-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

type LayerSource = "source" | "server" | "browser";
interface ScanLayer { source: LayerSource; ok: boolean; error?: string; totalIssues?: number; status?: string; modules?: Array<{ name: string; status: string; details?: string[] }>; raw?: unknown; }
interface Verdict { layer: LayerSource | "unknown" | "multiple"; confidence: "low" | "medium" | "high"; summary: string; reasons: string[]; }
type FetchOutcome = { ok: true; data: unknown } | { ok: false; error: string };

const { correlate, summariseLayer, renderVerdictMarkdown } = require("@/app/lib/triage/correlator.js") as {
  correlate: (input: Record<LayerSource, ScanLayer>) => Verdict;
  summariseLayer: (raw: unknown, opts: { source: LayerSource }) => ScanLayer;
  renderVerdictMarkdown: (verdict: Verdict, layers: Record<LayerSource, ScanLayer>) => string;
};

function normaliseRepoUrl(input: string): string | null {
  const v = (input || "").trim();
  if (!v) return null;
  if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(v)) return `https://github.com/${v}`;
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString().replace(/\/+$/, "") : null;
  } catch { return null; }
}

function isValidLiveUrl(input: string): boolean {
  const v = (input || "").trim();
  if (!v) return false;
  try { const u = new URL(v); return u.protocol === "http:" || u.protocol === "https:"; } catch { return false; }
}

async function callScan(url: string, body: Record<string, unknown>): Promise<FetchOutcome> {
  const adminToken = deriveAdminToken();
  const headers: Record<string, string> = { "Content-Type": "application/json", ...(adminToken ? { "x-admin-token": adminToken } : {}) };
  try {
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    try { return { ok: true, data: await res.json() }; }
    catch (parseErr) { return { ok: false, error: `response parse: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}` }; }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function settledToLayer(settled: PromiseSettledResult<FetchOutcome>, source: LayerSource): ScanLayer {
  const outcome: FetchOutcome = settled.status === "fulfilled"
    ? settled.value
    : { ok: false, error: settled.reason instanceof Error ? settled.reason.message : String(settled.reason) };
  return summariseLayer(outcome.ok ? outcome.data : { ok: false, error: outcome.error }, { source });
}

export async function POST(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req, { mutating: true });
  if (refused) return refused;

  const startedAt = Date.now();
  let body: { repoUrl?: string; liveUrl?: string; serverUrl?: string };
  try { body = (await req.json()) as typeof body; }
  catch { return NextResponse.json({ error: "invalid-json", message: "Request body must be valid JSON." }, { status: 400 }); }

  const repoUrl = normaliseRepoUrl(String(body?.repoUrl || ""));
  if (!repoUrl) {
    return NextResponse.json({ error: "invalid-repoUrl", message: "repoUrl is required — pass either 'owner/repo' or a full https://github.com/... URL." }, { status: 400 });
  }
  const liveUrlRaw = String(body?.liveUrl || "").trim();
  if (!isValidLiveUrl(liveUrlRaw)) {
    return NextResponse.json({ error: "invalid-liveUrl", message: "liveUrl is required and must be an http(s) URL." }, { status: 400 });
  }
  const serverUrlRaw = String(body?.serverUrl || "").trim();
  const serverUrl = serverUrlRaw && isValidLiveUrl(serverUrlRaw) ? serverUrlRaw : liveUrlRaw;
  const baseUrl = SITE_URL;

  try {
    const [sourceOutcome, serverOutcome, browserOutcome] = await Promise.allSettled([
      callScan(`${baseUrl}/api/scan/run`, { repoUrl, tier: "quick" }),
      callScan(`${baseUrl}/api/scan/server`, { url: serverUrl }),
      callScan(`${baseUrl}/api/web/scan`, { url: liveUrlRaw }),
    ]);
    const layers = {
      source: settledToLayer(sourceOutcome, "source"),
      server: settledToLayer(serverOutcome, "server"),
      browser: settledToLayer(browserOutcome, "browser"),
    };
    const verdict = correlate(layers);
    const markdown = renderVerdictMarkdown(verdict, layers);
    return NextResponse.json({
      ok: true, triagedAt: new Date().toISOString(), durationMs: Date.now() - startedAt,
      inputs: { repoUrl, liveUrl: liveUrlRaw, serverUrl }, verdict, layers, markdown,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[GateTest] triage POST crashed:", message);
    return NextResponse.json({ error: "triage-failed", message }, { status: 500 });
  }
}
