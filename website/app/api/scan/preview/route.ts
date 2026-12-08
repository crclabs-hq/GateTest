/**
 * POST /api/scan/preview
 *
 * Free, no-auth, deliberately limited preview scan. Runs the quick tier
 * (syntax / dependencies / secrets / codeQuality) against a public repo and returns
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
 *   - Per-IP rate limit — the one free-suite guard (app/lib/free-suite-limit.ts,
 *     `PRESETS.freeSuite` in lib/rate-limit.js), shared with /playground.
 *     In-process best-effort: a restart resets the counter, an acceptable
 *     abuse-vs-reliability trade.
 *   - Hosted infra-only: never executes code, never reads private repos
 *     (uses the same Gluecron-or-GitHub-token auth as /api/scan/run).
 *   - Always returns 200 with { ok, findings, total } on success OR
 *     { ok: false, error, hint } on any failure — never 500-with-stacktrace.
 *
 * NO PAYMENT. No login. Designed to make every Claude invocation cheap
 * enough to be a marketing channel.
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import { type RepoFile } from "@/app/lib/scan-modules";
import { runEngineForTier, hostedModulesForTier } from "@/app/lib/scan-engine-dispatch";
import { loadRepoFiles, withoutServerCredential, gatePublicMerjaxRepo, isGitHostReadError, type ReadCoverage } from "@/app/lib/gluecron-client";
import { freeSuiteResultFindings, type PreviewFinding, type SeverityBand } from "@/app/lib/preview-finding";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";
import { createFreeSuiteGuard, freeSuiteLimitWords, FREE_SUITE_RATE_LIMIT_MS } from "@/app/lib/free-suite-limit";

// One definition of the free suite (file selection, cap, finding shape) and
// of severity (src/core/severity-map.js) — shared with /playground, so the
// two free surfaces read the same files and band each finding the same way
// (onboarding PR 12).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const freeSuite = require("@/app/lib/free-suite") as {
  FREE_SUITE_LABEL: string;
  FREE_SUITE_TIER: string;
  FREE_SUITE_MAX_FILES: number;
  emptyRunReasonOf: (r: unknown) => "busy" | "budget" | null;
  isFreeSuiteSource: (path: string) => boolean;
  tallyBands: (findings: PreviewFinding[]) => Record<SeverityBand, number>;
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { parseHostedRepoUrl } = require("@/app/lib/repo-url") as {
  parseHostedRepoUrl: (u: unknown) => { host: "gluecron" | "github"; owner: string; repo: string } | null;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { withReadCoverage, merjaxGateRefusal } = require("@/app/lib/read-coverage") as {
  withReadCoverage: <T>(result: T, readCoverage: ReadCoverage | null) => T;
  merjaxGateRefusal: (gate: { state: string }, owner: string, repo: string) => { status: number; code: string; error: string; hint: string; retryAfter?: number } | null;
};

// GT-3.12 — the engine stops at HARD_DEADLINE_MS and says so: a preview it cut
// is `partial` / `checked: "partial" | "not_checked"`, never a clean "0
// findings". The one definition (and the one sentence) is gate-verdict.js.
// eslint-disable-next-line @typescript-eslint/no-require-imports
// The one "scanners are busy" sentence (scan-error.js), shared with the playground stream.
const scanError = require("@/app/lib/scan-error") as {
  scanErrorView: (code: string) => { sentence: string };
};
const gateVerdict = require("@/app/lib/gate-verdict") as {
  partialSummaryOf: (r: unknown) => { status: "PARTIAL" | "NOT_CHECKED"; sentence: string } | null;
  checkedOf: (r: unknown) => "full" | "partial" | "not_checked";
};

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

const HARD_DEADLINE_MS = 12_000;
const TOP_FINDINGS = 5;
// 16 KiB wire cap: body only carries { repoUrl }.
const MAX_BODY_BYTES = 16 * 1024;

/** The free local run every next step points at (synthesis §1, CLI door). */
const LOCAL_CLI = "npx -p @gatetest/cli gatetest --suite quick";

/**
 * The next step after a preview: always free. `command` is the CLI line;
 * `url` is the hosted free suite. No tier, no price, no checkout hint.
 */
function freeNextStep(total: number, cutSentence?: string | null): { message: string; command: string; url: string } {
  const base = total > TOP_FINDINGS
    ? `Showing the top ${TOP_FINDINGS} of ${total}. Run the CLI locally to see every finding, or scan again on /playground.`
    : "Run the CLI locally for the full report, or scan again on /playground.";
  // A cut run leads with the engine's sentence: the list below it is a subset.
  const message = cutSentence ? `${cutSentence} ${base}` : base;
  return { message, command: LOCAL_CLI, url: "/playground" };
}

// Best-effort per-IP throttle — the one free-suite guard, shared with
// /playground (until 2026-10-16 this was a private Map here, and /playground
// ran the same engine work with no limit at all).
const freeSuiteGuard = createFreeSuiteGuard("free-suite-preview");


export async function POST(req: NextRequest) {
  // Per-IP throttle — best effort.
  const limit = await freeSuiteGuard(req);
  if (!limit.allowed) {
    const seconds = Math.round(FREE_SUITE_RATE_LIMIT_MS / 1000);
    return NextResponse.json(
      {
        ok: false,
        error: `rate limit — wait ${seconds} seconds between previews`,
        code: "rate_limited",
        hint: `Free preview is throttled to ${freeSuiteLimitWords()}. Wait ${seconds} seconds, or run it locally: ${LOCAL_CLI}`,
      },
      { status: 429, headers: limit.headers }
    );
  }

  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    const tooLarge = read.status === 413;
    return NextResponse.json(
      {
        ok: false,
        error: tooLarge ? "request body too large" : "invalid JSON body",
        code: tooLarge ? "payload_too_large" : "invalid_request",
        hint: "POST { repoUrl: 'https://github.com/owner/repo' }",
      },
      { status: read.status }
    );
  }
  const input = read.body as { repoUrl?: string };

  const repoUrl = (input?.repoUrl || "").trim();
  if (!repoUrl) {
    return NextResponse.json(
      { ok: false, error: "repoUrl is required", code: "repo_url_invalid", hint: "Provide a public Merjax or GitHub repo URL" },
      { status: 400 }
    );
  }

  // The URL's PARSED host decides which platform is read and which credential is
  // sent (repo-url.js, the one definition), never a substring of the text.
  const parsed = parseHostedRepoUrl(repoUrl);
  if (!parsed) {
    return NextResponse.json(
      { ok: false, error: "expected a merjax.com or github.com URL", code: "repo_url_invalid", hint: "e.g. https://github.com/vercel/next.js" },
      { status: 400 }
    );
  }
  const { host, owner, repo } = parsed;
  // Merjax: anonymous reads never use the server token, so only a repository the host itself calls public is read
  // (gatePublicMerjaxRepo); private or unknown keeps the sign-in notice, busy and empty are said honestly.
  let merjaxRef: string | null = null;
  if (host === "gluecron") {
    const gate = await gatePublicMerjaxRepo(owner, repo);
    const refusal = merjaxGateRefusal(gate, owner, repo);
    if (refusal) {
      const { status, retryAfter, ...refusalBody } = refusal;
      return NextResponse.json({ ok: false, ...refusalBody }, { status, ...(retryAfter ? { headers: { "Retry-After": String(retryAfter) } } : {}) });
    }
    merjaxRef = gate.state === "public" ? gate.ref : null;
  }

  const startTime = Date.now();
  const deadline = startTime + HARD_DEADLINE_MS;

  // A visitor on the free funnel is anonymous: the read never uses the server's own
  // git token, on any rung (gluecron-client.ts withoutServerCredential), so it reaches
  // exactly what an anonymous reader of the URL's own host can. Public repos need no
  // credential (the anonymous public archive, repo-snapshot.js).
  const token = "";

  // One archive read for tree + contents (credentialed → anonymous → per-blob
  // API), capped to the free suite's file budget. The selection — sources plus
  // the dotfiles the engine judges by content — is free-suite.js's, the same
  // one /playground reads.
  let files: string[] = [];
  let fileContents: RepoFile[] = [];
  let readCoverage: ReadCoverage | null = null;
  try {
    const loaded = await withoutServerCredential(host, token, () => loadRepoFiles(owner, repo, merjaxRef || "HEAD", token, {
      ...(merjaxRef ? { anonymousPublic: true } : {}),
      maxFiles: freeSuite.FREE_SUITE_MAX_FILES,
      filter: freeSuite.isFreeSuiteSource,
      deadlineMs: deadline,
      host,
    }));
    files = loaded.paths;
    fileContents = loaded.fileContents;
    readCoverage = loaded.readCoverage ?? null;
  } catch (err) {
    console.error("[api/scan/preview] PREVIEW_TREE_UNAVAILABLE:", err instanceof Error ? err.message : String(err));
    if (merjaxRef && isGitHostReadError(err) && err.kind === "host_busy") {
      const busy = merjaxGateRefusal({ state: "busy" }, owner, repo);
      if (busy) return NextResponse.json({ ok: false, code: busy.code, error: busy.error, hint: busy.hint }, { status: 429, headers: { "Retry-After": "60" } });
    }
    return NextResponse.json(
      {
        ok: false,
        error: "could not read repo file tree",
        hint: "The repository could not be read. Confirm the URL is correct and the repo is public.",
        code: "repo_unreadable", // was PREVIEW_TREE_UNAVAILABLE: the stable code is the one customerApiError maps
      },
      { status: 502 }
    );
  }
  if (files.length === 0) {
    return NextResponse.json(
      {
        ok: false,
        error: `${owner}/${repo} appears to be empty or unreachable`, code: "repo_unreadable",
        hint: "Confirm the URL is correct and the repo is public.",
      },
      { status: 404 }
    );
  }

  if (Date.now() > deadline) {
    return NextResponse.json({
      ok: false,
      error: "preview timed out reading files", code: "preview_timeout",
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
      interactive: true,
    });
  } catch (err) {
    console.error("[api/scan/preview] PREVIEW_ENGINE_FAILED:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      {
        ok: false,
        error: "scan engine error",
        hint: "The scan engine could not finish. Try again, or run it locally.",
        code: "preview_failed",
      },
      { status: 500 }
    );
  }

  // Ranked + deduped by the engine, banded by the severity map, most severe
  // first (band, file, line — deterministic, so the same repo shows the same
  // top five every run). The fallback path has no per-finding severity; its
  // findings are classified from the detail text and the response's
  // `engine: "runTier"` says which engine ran.
  // A file the host refused is unread, never clean: the verdict says so.
  scanResult = withReadCoverage(scanResult, readCoverage);
  // A run that scanned nothing is never `ok: true` with zero findings: that reads as a clean repo (doctrine 1).
  const emptyReason = freeSuite.emptyRunReasonOf(scanResult);
  if (emptyReason) {
    console.warn(`[api/scan/preview] ${owner}/${repo}: not_checked (${emptyReason}) after ${Date.now() - startTime}ms`);
    return NextResponse.json(
      {
        ok: false,
        code: "not_checked",
        reason: emptyReason,
        message: `${scanError.scanErrorView("busy").sentence} Or run it locally: ${LOCAL_CLI}`,
        checked: "not_checked",
        durationMs: Date.now() - startTime,
      },
      { status: 503, headers: { "Retry-After": "30" } }
    );
  }
  const findings: PreviewFinding[] = freeSuiteResultFindings(scanResult);
  const counts = freeSuite.tallyBands(findings);
  const blocking = counts.blocking;
  const top = findings.slice(0, TOP_FINDINGS);
  const partial = gateVerdict.partialSummaryOf(scanResult);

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
    // The budget cut: null for a full run; otherwise {status, ran, intended,
    // deferred, seconds, sentence} and `checked` is "partial" or "not_checked".
    // A cut preview's empty findings list is not a pass.
    checked: gateVerdict.checkedOf(scanResult),
    partial,
    findings: top,
    total: findings.length,
    blocking,
    // Every finding by severity band (src/core/severity-map.js), not only
    // the top five: the same counts /playground shows for the same files.
    counts,
    truncated: findings.length > TOP_FINDINGS,
    nextStep: freeNextStep(findings.length, partial && partial.sentence),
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
    rateLimit: freeSuiteLimitWords(),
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
