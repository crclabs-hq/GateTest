/**
 * POST /api/scan/preview: free, no-auth preview of a public repo (free suite). ADR-010 stage 3 (GT-F.116): validates,
 * throttles, enqueues one scan_queue row and answers 202 { id, pollUrl }; GET /api/scan/request/:id returns the result.
 * Imports no engine (tests/gt-f116-preview-door.test.js). No payment, no login, never a private repo, no upsell.
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import { getDb } from "@/app/lib/db";
import { hostedModulesForTier } from "@/app/lib/scan-engine-dispatch";
import { createFreeSuiteGuard, freeSuiteLimitWords, FREE_SUITE_RATE_LIMIT_MS } from "@/app/lib/free-suite-limit";
import { freeNextStep } from "@/app/lib/preview-result-shape";
import { clientKey } from "@lib/client-ip";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handleScanRequestPost } = require("@/app/lib/scan-request-handlers") as {
  handleScanRequestPost: (a: { kind: string; body: unknown; requesterKey: string; sql: unknown }) => Promise<{ status: number; body: Record<string, unknown>; headers: Record<string, string> }>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const freeSuite = require("@/app/lib/free-suite") as { FREE_SUITE_LABEL: string; FREE_SUITE_TIER: string };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { parseHostedRepoUrl } = require("@/app/lib/repo-url") as { parseHostedRepoUrl: (u: unknown) => unknown };

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 16 * 1024;
const LOCAL_CLI = "npx -p @gatetest/cli gatetest --suite quick";
const REFUSAL_COPY: Record<string, string> = {
  "invalid-repository": "expected a public merjax.com, github.com or gitlab.com repository URL",
  "too-many-in-flight": "you already have previews running; wait for them to finish",
};

const freeSuiteGuard = createFreeSuiteGuard("free-suite-preview");

export async function POST(req: NextRequest) {
  const limit = await freeSuiteGuard(req);
  if (!limit.allowed) {
    const seconds = Math.round(FREE_SUITE_RATE_LIMIT_MS / 1000);
    return NextResponse.json({ ok: false, error: `rate limit — wait ${seconds} seconds between previews`, code: "rate_limited", hint: `Free preview is throttled to ${freeSuiteLimitWords()}. Wait ${seconds} seconds, or run it locally: ${LOCAL_CLI}` }, { status: 429, headers: limit.headers });
  }
  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    const big = read.status === 413;
    return NextResponse.json({ ok: false, error: big ? "request body too large" : "invalid JSON body", code: big ? "payload_too_large" : "invalid_request", hint: "POST { repoUrl: 'https://github.com/owner/repo' }" }, { status: read.status });
  }
  const input = (read.body && typeof read.body === "object" ? read.body : {}) as { repoUrl?: unknown };
  const repoUrl = typeof input.repoUrl === "string" ? input.repoUrl.trim() : "";
  const bad = (error: string, hint: string) => NextResponse.json({ ok: false, error, code: "repo_url_invalid", hint }, { status: 400 });
  if (!repoUrl) return bad("repoUrl is required", "Provide a public Merjax or GitHub repo URL");
  // The URL's PARSED host (repo-url.js, the one definition) admits only Merjax and GitHub to the free preview.
  if (!parseHostedRepoUrl(repoUrl)) return bad("expected a merjax.com or github.com URL", "e.g. https://github.com/vercel/next.js");
  const out = await handleScanRequestPost({ kind: "preview", body: { repoUrl, tier: freeSuite.FREE_SUITE_TIER }, requesterKey: clientKey(req), sql: getDb() });
  const code = typeof out.body.code === "string" ? out.body.code : "";
  if (out.status === 202) return NextResponse.json(out.body, { status: 202, headers: out.headers });
  // A refusal keeps the preview's own error shape (error, code, hint); the door's state and code ride along.
  return NextResponse.json({ ...out.body, error: REFUSAL_COPY[code] || "the preview could not be queued", code: code === "invalid-repository" ? "repo_url_invalid" : code, hint: `Try again in a moment, or run it locally: ${LOCAL_CLI}` }, { status: out.status, headers: out.headers });
}

export async function GET() {
  // Generated over typed: the modules the hosted engine runs for the Quick tier.
  const modulesRun = hostedModulesForTier("quick");
  return NextResponse.json({
    description: "Free preview scan endpoint. POST with { repoUrl } to use.",
    rateLimit: freeSuiteLimitWords(),
    mode: "enqueue-and-poll",
    engine: "cli",
    suite: freeSuite.FREE_SUITE_LABEL,
    modulesRun: modulesRun || [],
    notRun: "lint (loads your ESLint config, which is code — runs in the CLI and the GitHub Action, not on our host)",
    tier: "free",
    nextStep: freeNextStep(0),
  });
}
