/**
 * POST /api/scan/preview
 *
 * Free, no-auth, deliberately limited preview scan. Runs the quick tier
 * (syntax / lint / secrets / codeQuality) against a public repo and returns
 * the top 5 findings. Designed to be invoked by an MCP client on behalf of a
 * user inside a chat.
 *
 * RETIRED AS A SALES SURFACE (docs/onboarding-audit/05-synthesis.md, PR 5):
 * this route never names a price or an upgrade. Its next step is the free
 * path — the hosted free suite or the CLI — whatever the sales switch says,
 * because an API answer cannot read GET /api/sales-status for its caller.
 *
 * RELIABILITY CONTRACT:
 *   - Hard 12s deadline (Vercel-safe even on cold start).
 *   - Per-IP rate limit (1 preview per 10 seconds, in-memory best-effort
 *     since serverless doesn't share state — cold starts effectively reset
 *     the counter; that's an acceptable abuse-vs-reliability trade).
 *   - Hosted infra-only: never executes code, never reads private repos
 *     (uses the same Gluecron-or-GitHub-token auth as /api/scan/run).
 *   - Always returns 200 with { ok, findings, total } on success OR
 *     { ok: false, error, hint } on any failure — never 500-with-stacktrace.
 *
 * NO PAYMENT. No login. Designed to make every Claude invocation cheap
 * enough to be a marketing channel.
 */

import { NextRequest, NextResponse } from "next/server";
import { type RepoFile } from "@/app/lib/scan-modules";
import { runEngineForTier, hostedModulesForTier } from "@/app/lib/scan-engine-dispatch";
import { loadRepoFiles, resolveRepoAuth } from "@/app/lib/gluecron-client";
import { freeSuiteResultFindings, type PreviewFinding, type SeverityBand } from "@/app/lib/preview-finding";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";

// One definition of the free suite (file selection, cap, finding shape) and
// of severity (src/core/severity-map.js) — shared with /playground, so the
// two free surfaces read the same files and band each finding the same way
// (onboarding PR 12).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const freeSuite = require("@/app/lib/free-suite") as {
  FREE_SUITE_LABEL: string;
  FREE_SUITE_TIER: string;
  FREE_SUITE_MAX_FILES: number;
  isFreeSuiteSource: (path: string) => boolean;
  tallyBands: (findings: PreviewFinding[]) => Record<SeverityBand, number>;
};

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

const HARD_DEADLINE_MS = 12_000;
const TOP_FINDINGS = 5;

/** The free local run every next step points at (synthesis §1, CLI door). */
const LOCAL_CLI = "npx -p @gatetest/cli gatetest --suite quick";

/**
 * The next step after a preview: always free. `command` is the CLI line;
 * `url` is the hosted free suite. No tier, no price, no checkout hint.
 */
function freeNextStep(total: number): { message: string; command: string; url: string } {
  const message = total > TOP_FINDINGS
    ? `Showing the top ${TOP_FINDINGS} of ${total}. Run the CLI locally to see every finding, or scan again on /playground.`
    : "Run the CLI locally for the full report, or scan again on /playground.";
  return { message, command: LOCAL_CLI, url: "/playground" };
}

// Best-effort per-IP throttle. Map is reset on every cold start so this is
// not a hard limit — it's a "don't accidentally hammer Anthropic / Gluecron
// from one tab" guard. Real abuse protection comes from Vercel's edge layer.
const PREVIEW_RATE_LIMIT_MS = 10_000;
const recentPreviews = new Map<string, number>();

function tooSoon(ip: string): boolean {
  const now = Date.now();
  const last = recentPreviews.get(ip) || 0;
  if (now - last < PREVIEW_RATE_LIMIT_MS) return true;
  recentPreviews.set(ip, now);
  // Cap map size — drop the oldest entries periodically.
  if (recentPreviews.size > 5000) {
    const entries = [...recentPreviews.entries()].sort((a, b) => a[1] - b[1]);
    for (const [k] of entries.slice(0, 1000)) recentPreviews.delete(k);
  }
  return false;
}


export async function POST(req: NextRequest) {
  // Per-IP throttle — best effort.
  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    "unknown";
  if (tooSoon(ip)) {
    return NextResponse.json(
      {
        ok: false,
        error: "rate limit — wait 10 seconds between previews",
        hint: `Free preview is throttled to 1 request per 10s per IP. Wait 10 seconds, or run it locally: ${LOCAL_CLI}`,
      },
      { status: 429 }
    );
  }

  let input: { repoUrl?: string };
  try {
    input = await req.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: "invalid JSON body", hint: "POST { repoUrl: 'https://github.com/owner/repo' }" },
      { status: 400 }
    );
  }

  const repoUrl = (input?.repoUrl || "").trim();
  if (!repoUrl) {
    return NextResponse.json(
      { ok: false, error: "repoUrl is required", hint: "Provide a public GitHub or Gluecron repo URL" },
      { status: 400 }
    );
  }

  const gluecronMatch = repoUrl.match(/gluecron\.com\/([^/]+)\/([^/?#]+)/);
  const githubMatch = repoUrl.match(/github\.com\/([^/]+)\/([^/?#]+)/);
  const repoMatch = gluecronMatch || githubMatch;
  if (!repoMatch) {
    return NextResponse.json(
      { ok: false, error: "expected a github.com or gluecron.com URL", hint: "e.g. https://github.com/vercel/next.js" },
      { status: 400 }
    );
  }
  const owner = repoMatch[1];
  const repo = repoMatch[2].replace(/\.git$/, "");

  const startTime = Date.now();
  const deadline = startTime + HARD_DEADLINE_MS;

  let auth;
  try {
    auth = await resolveRepoAuth(owner, repo);
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: "could not authenticate repo access",
        hint: err instanceof Error ? err.message : "auth provider unreachable",
      },
      { status: 503 }
    );
  }
  // No git-host token is NOT a dead end for a public repo: fetchTree/fetchBlob
  // fall back to the anonymous public archive (repo-snapshot.js), so the free
  // funnel no longer depends on any credential being alive (KI #100/#101).
  const token = auth.token || "";

  // One archive read for tree + contents (credentialed → anonymous → per-blob
  // API), capped to the free suite's file budget. The selection — sources plus
  // the dotfiles the engine judges by content — is free-suite.js's, the same
  // one /playground reads.
  let files: string[] = [];
  let fileContents: RepoFile[] = [];
  try {
    const loaded = await loadRepoFiles(owner, repo, "HEAD", token, {
      maxFiles: freeSuite.FREE_SUITE_MAX_FILES,
      filter: freeSuite.isFreeSuiteSource,
      deadlineMs: deadline,
    });
    files = loaded.paths;
    fileContents = loaded.fileContents;
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: "could not read repo file tree",
        hint: err instanceof Error ? err.message : "tree fetch failed",
      },
      { status: 502 }
    );
  }
  if (files.length === 0) {
    return NextResponse.json(
      {
        ok: false,
        error: `${owner}/${repo} appears to be empty or unreachable`,
        hint: "Confirm the URL is correct and the repo is public.",
      },
      { status: 404 }
    );
  }

  if (Date.now() > deadline) {
    return NextResponse.json({
      ok: false,
      error: "preview timed out reading files",
      hint: `Try again with a smaller repo, or run it locally with no time limit: ${LOCAL_CLI}`,
    });
  }

  // The SAME dispatcher every paid path uses: the real CLI engine on the
  // `quick` suite, falling back to the in-memory runTier only if the engine
  // cannot run. The response says which one ran (`engine`), because a pass
  // from the fallback must never wear the engine's verdict.
  let scanResult;
  try {
    scanResult = await runEngineForTier({
      tier: freeSuite.FREE_SUITE_TIER,
      owner,
      repo,
      files,
      fileContents,
      token,
      deadlineMs: deadline,
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: "scan engine error",
        hint: err instanceof Error ? err.message : "unknown",
      },
      { status: 500 }
    );
  }

  // Ranked + deduped by the engine, banded by the severity map, most severe
  // first (band, file, line — deterministic, so the same repo shows the same
  // top five every run). The fallback path has no per-finding severity; its
  // findings are classified from the detail text and the response's
  // `engine: "runTier"` says which engine ran.
  const findings: PreviewFinding[] = freeSuiteResultFindings(scanResult);
  const counts = freeSuite.tallyBands(findings);
  const blocking = counts.blocking;
  const top = findings.slice(0, TOP_FINDINGS);

  return NextResponse.json({
    ok: true,
    repo: `${owner}/${repo}`,
    durationMs: Date.now() - startTime,
    engine: scanResult.engineUsed,
    // A module that ran and had nothing to check reports status "skipped" with
    // no reason; a module the host held back (lint) carries a `skipped` reason.
    // Only the latter is "not run" — the former RAN, and must be listed.
    modulesRun: scanResult.modules.filter((m) => !m.skipped).map((m) => m.name),
    moduleSummary: scanResult.modules.map((m) => ({
      module: m.name,
      status: m.status,
      issues: m.issues || 0,
    })),
    suite: freeSuite.FREE_SUITE_LABEL,
    findings: top,
    total: findings.length,
    blocking,
    // Every finding by severity band (src/core/severity-map.js), not only
    // the top five: the same counts /playground shows for the same files.
    counts,
    truncated: findings.length > TOP_FINDINGS,
    nextStep: freeNextStep(findings.length),
    // Launch feedback channel: the first strangers hit exactly this
    // endpoint. Wrong or missing finding → we want the report, not the churn.
    feedback: {
      email: SUPPORT_EMAIL,
      hint: "Wrong result, missing finding, or anything confusing — email us and include the repo URL.",
    },
  });
}

export async function GET() {
  // Generated over typed: the modules the hosted engine runs for the Quick
  // tier (checkout tier table ∩ engine suite − hosted-unsafe), so the page
  // and this description cannot drift from the run.
  const modulesRun = hostedModulesForTier("quick");
  return NextResponse.json({
    description: "Free preview scan endpoint. POST with { repoUrl } to use.",
    rateLimit: `1 per ${PREVIEW_RATE_LIMIT_MS / 1000}s per IP`,
    deadline: `${HARD_DEADLINE_MS / 1000}s hard timeout`,
    engine: "cli",
    // "free suite" is the hosted run; "quick" is the CLI suite only.
    suite: freeSuite.FREE_SUITE_LABEL,
    modulesRun: modulesRun || [],
    notRun: "lint (loads your ESLint config, which is code — runs in the CLI and the GitHub Action, not on our host)",
    tier: "free",
    nextStep: freeNextStep(0),
  });
}
