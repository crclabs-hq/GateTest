/**
 * Playground Scan API — the FREE SUITE, free and no-auth, as one JSON answer.
 *
 * POST /api/playground/scan
 * Body: { repo_url: string }
 *
 * Runs the free suite (the engine's quick suite, restricted to the modules
 * the free tier is sold as, minus what the host never executes — see
 * free-suite.js and scan-engine-dispatch.ts `hostedModulesForTier`) against
 * a public GitHub repo. No payment. Results are not stored by this route.
 *
 * Every finding carries `band` from the severity map (src/core/severity-map.js),
 * the same answer the CLI's JSON, the stream route and the PR comment give.
 *
 * Superseded by /api/playground/scan/stream for the interactive page; this
 * route is kept for API consumers (see /docs/api) who want one response.
 * It reads files through scan-executor's runScan, whose file budget is the
 * engine tiers' (not free-suite.js's), so on a repository larger than the
 * free suite's cap it can read more files than the stream route does.
 *
 * What ran, the upgrade note and the grade are read from the run itself
 * (free-suite.js `describeFreeRun`, scan-grade.js): a run the engine did not
 * judge carries `engineNote` and no grade. Rate limited per IP by the one
 * free-suite guard (app/lib/free-suite-limit.ts).
 */

import { readJsonBody } from "@/app/lib/json-body";
import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { runScan } from "@/app/lib/scan-executor";
import { trackFunnel } from "@/app/lib/adoption-track";
import { resolveBaseBranchSha, withoutServerCredential, gatePublicMerjaxRepo } from "@/app/lib/gluecron-client";
import { MODULE_CATEGORIES, totalModuleCount } from "@/app/components/howitworks/modules-data";
import { freeSuiteResultFindings, type PreviewFinding, type SeverityBand } from "@/app/lib/preview-finding";
import { createFreeSuiteGuard } from "@/app/lib/free-suite-limit";
import { visitorLimitBody } from "../limit-body";
import { customerReason } from "@/app/lib/not-checked-copy";
import { customerModules } from "@/app/lib/customer-scan-payload";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { parseHostedRepoUrl } = require("@/app/lib/repo-url") as {
  parseHostedRepoUrl: (u: unknown) => { host: "gluecron" | "github"; owner: string; repo: string } | null;
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { merjaxGateRefusal } = require("@/app/lib/read-coverage") as {
  merjaxGateRefusal: (gate: { state: string }, owner: string, repo: string) => { status: number; code: string; error: string; hint: string; retryAfter?: number } | null;
};

// GT-3.12 — a free scan the time budget cut short has no grade and says so
// (`partial`, `checked`); the one definition and sentence are gate-verdict.js.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const gateVerdict = require("@/app/lib/gate-verdict") as {
  partialSummaryOf: (r: unknown) => { status: "PARTIAL" | "NOT_CHECKED"; sentence: string } | null;
  checkedOf: (r: unknown) => "full" | "partial" | "not_checked";
};

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const MAX_BODY_BYTES = 16 * 1024;

// One free scan per IP per window — the same guard the stream and the preview use.
const freeSuiteGuard = createFreeSuiteGuard("free-suite-playground");

// One definition of the free suite's findings (banded by the severity map,
// src/core/severity-map.js) and of the grade — shared with
// /api/playground/scan/stream and the preview API (onboarding PR 12).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const freeSuite = require("@/app/lib/free-suite") as {
  FREE_SUITE_LABEL: string;
  FREE_SUITE_TIER: string;
  tallyBands: (findings: PreviewFinding[]) => Record<SeverityBand, number>;
  describeFreeRun: (
    run: { modules: Array<{ name: string; status?: string; skipped?: unknown }>; engineUsed: string; engineMeta?: Record<string, unknown> },
    catalogue: typeof MODULE_CATEGORIES,
    totalModules: number
  ) => { freeModules: number; engineNote: string | null; upgradeNote: string };
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const scanGrade = require("@/app/lib/scan-grade") as {
  computeScanGrade: (input: { modules: Array<{ name?: string; status?: string }>; counts: Record<SeverityBand, number>; engineUsed?: string; cut?: { status: string; sentence?: string } | null }) => {
    score: number | null;
    grade: string;
    gradeColor: string;
    blocking: number;
    held: number;
    warnings: number;
    info: number;
    notChecked: boolean;
    countLabel: string;
    summary: string;
  };
  describeScanScope: (scope: Record<string, unknown>) => string;
  formatResultHeader: (meta: Record<string, unknown>) => string;
  computeCoverage: (scanned: number | null | undefined, total: number | null | undefined) => {
    scanned: number;
    total: number;
    partial: boolean;
  };
  coverageQualifier: (coverage: { scanned: number; total: number; partial: boolean } | null | undefined) => string;
};

function problem(status: number, error: string, code: string) {
  return NextResponse.json({ error, code }, { status });
}

export async function POST(req: NextRequest) {
  // N3 (issue #651) — wallMs is the headline duration, so the clock starts
  // at the very first line of the handler, before the body is even parsed.
  // Starting it once req.json() has resolved (as this did until 2026-09-22)
  // dropped the body-parse wait from the number and made it read low
  // against an independent stopwatch — same bug class as excluding fetch
  // or engine time (see the /stream sibling for the matching fix).
  const startedAt = Date.now();

  const limit = await freeSuiteGuard(req);
  if (!limit.allowed) {
    return NextResponse.json(
      {
        ...visitorLimitBody(),
        code: "free_scan_limited", // the API's one code for this meaning (api-error.js); the MCP renders its authored sentence from it
        // A number, never free text: the MCP tools render "try again in about N seconds" from it.
        ...(typeof limit.body?.retryAfter === "number" ? { retryAfter: limit.body.retryAfter } : {}),
      },
      { status: 429, headers: limit.headers }
    );
  }

  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    return read.status === 413
      ? problem(413, "Request body too large", "payload_too_large")
      : problem(400, "Invalid JSON body", "invalid_request");
  }
  const body = read.body as { repo_url?: string };

  const repoUrl = (body.repo_url || "").trim().replace(/\.git$/, "");

  if (!repoUrl) {
    return problem(400, "repo_url is required", "repo_url_invalid");
  }
  // The parsed hostname decides the platform (repo-url.js); this surface reads
  // public GitHub repositories only. runScan parses the same URL strictly.
  const parsedRepo = parseHostedRepoUrl(repoUrl);
  // Merjax: only a repository the host itself calls public is read (gatePublicMerjaxRepo); anything else is refused or said honestly.
  let merjaxRef: string | null = null;
  if (parsedRepo && parsedRepo.host === "gluecron") {
    const gate = await gatePublicMerjaxRepo(parsedRepo.owner, parsedRepo.repo);
    const refusal = merjaxGateRefusal(gate, parsedRepo.owner, parsedRepo.repo);
    if (refusal) {
      const { status, retryAfter, ...body } = refusal;
      return NextResponse.json(body, { status, ...(retryAfter ? { headers: { "Retry-After": String(retryAfter) } } : {}) });
    }
    merjaxRef = gate.state === "public" ? gate.ref : null;
  }
  if (!parsedRepo || (parsedRepo.host !== "github" && !merjaxRef)) {
    return problem(400, "repo_url must be a public github.com URL — e.g. https://github.com/owner/repo", "repo_url_invalid");
  }

  const scanId = `scn_${crypto.randomBytes(9).toString("hex")}`;
  // GT-D.1: the first step of playground -> claim -> checkout, booked with the
  // channel the visitor arrived by. Best effort; never fails the scan.
  await trackFunnel(req, "playground", { kind: "scan", id: scanId });
  // An anonymous visitor: the read never uses the server's own git token (runScan
  // enters withoutServerCredential for a supplied credential, even an anonymous one).
  const result = await runScan(repoUrl, freeSuite.FREE_SUITE_TIER, {
    credential: { token: "", source: "anonymous" },
    trust: "untrusted",
    ...(merjaxRef ? { ref: merjaxRef, publicMerjax: true } : {}),
  });

  // Every finding banded by the severity map, most severe first; the grade
  // and the counts read all of them, the response lists the first eight.
  // Until 2026-10-15 every finding here wore its MODULE's severity
  // (`codeQuality` → warning), whatever the engine said about the line.
  const engineUsed = result.engine === "cli" ? "cli" : "runTier";
  const findings = freeSuiteResultFindings({
    engineUsed,
    findings: result.findings,
    modules: result.modules,
  });
  const counts = freeSuite.tallyBands(findings);
  const partial = gateVerdict.partialSummaryOf(result);
  const verdict = scanGrade.computeScanGrade({ modules: result.modules, counts, engineUsed, cut: partial });
  const ran = freeSuite.describeFreeRun({ modules: result.modules, engineUsed, engineMeta: result.engineMeta }, MODULE_CATEGORIES, totalModuleCount());
  const topFindings = findings.slice(0, 8);

  // The commit this scan read. Never guessed — a failure leaves it null and
  // the rendered header says the commit was not resolved, WHY (N1/F2:
  // resolveBaseBranchSha now always returns a `reason` alongside a null sha
  // — rate-limited, 404, no token, timeout — instead of a bare null nobody
  // could explain).
  const { host, owner, repo: repoName } = parsedRepo;
  const head = owner && repoName
    ? await withoutServerCredential(host, "", () => resolveBaseBranchSha(owner, repoName, "", ""))
        .catch((err) => ({
          sha: null as string | null,
          defaultBranch: "",
          source: "none" as const,
          reason: "sha resolution crashed",
        }))
    : { sha: null as string | null, defaultBranch: "", source: "none" as const, reason: "repo_url could not be parsed" };
  const scannedAt = new Date().toISOString();
  // N2 — one definition of the coverage fraction (Doctrine #4), and the
  // grade line's own qualifier when the read was partial (file cap).
  const coverage = scanGrade.computeCoverage(result.filesAnalysed, result.filesInRepo);
  const gradeSummary = verdict.summary + scanGrade.coverageQualifier(coverage);

  return NextResponse.json({
    status:          result.status,
    // scan-executor computes a precise reason on failure ("... not found (404)
    // — the repository is private, does not exist, or the ref is wrong") and
    // this route used to drop it, answering HTTP 200 / grade "F" / no
    // explanation. A typo'd repo was told it scored F rather than that it was
    // never found — a silent failure (Forbidden #16) and a false finding.
    // The streaming sibling route already forwards this; now both agree.
    ...(result.error ? { error: customerReason(result.error, undefined, "failed") } : {}),
    repo_url:        repoUrl,
    tier:            freeSuite.FREE_SUITE_TIER,
    suite:           freeSuite.FREE_SUITE_LABEL,
    engine:          result.engine ?? null,
    engineNote:      ran.engineNote,
    // The budget cut (null for a full run) and how much of the suite this
    // vouches for; a cut run carries no grade (GT-3.12).
    partial,
    checked:         gateVerdict.checkedOf(result),
    modules:         customerModules(result.modules),
    totalModules:    result.totalModules,
    freeModules:     ran.freeModules,
    totalIssues:     result.totalIssues,
    duration:        result.duration,
    healthScore:     verdict.score,
    grade:           verdict.grade,
    gradeColor:      verdict.gradeColor,
    blockingCount:   verdict.blocking,
    heldCount:       verdict.held,
    warningCount:    verdict.warnings,
    infoCount:       verdict.info,
    countLabel:      verdict.countLabel,
    gradeSummary,
    scanId,
    scannedAt,
    commitSha:       head.sha,
    // N1/F2 — why the sha is null, never a bare null the reader has to guess at.
    commitShaReason: head.sha ? null : (head.reason || "sha not resolved for an unknown reason"),
    branch:          head.defaultBranch || null,
    resultHeader:    scanGrade.formatResultHeader({
      repoSlug: owner && repoName ? `${owner}/${repoName}` : repoUrl,
      commitSha: head.sha,
      shaReason: head.reason,
      branch: head.defaultBranch || null,
      scannedAt,
      scanId,
    }),
    coverage: {
      filesAnalysed: result.filesAnalysed ?? null,
      filesInRepo:   result.filesInRepo ?? null,
      truncated:     result.coverageTruncated ?? false,
      engineMs:      result.duration,
      // wallMs is server time only (issue #662) — it cannot see TLS/proxy
      // time before the request reaches this handler or transfer/render
      // time after the response leaves it. This non-streaming route has no
      // browser to measure that gap: `clientMs` is a client-added field
      // (see the /playground page's ScanResult type) that only exists on
      // the /stream sibling's payload once the page stamps it on after
      // receiving the "complete" event; it is never computed server-side.
      wallMs:        Date.now() - startedAt,
      // N2 — one definition of the coverage fraction (Doctrine #4).
      scanned:       coverage.scanned,
      total:         coverage.total,
      partial:       coverage.partial,
    },
    scopeLabel:      scanGrade.describeScanScope({
      filesAnalysed: result.filesAnalysed,
      filesInRepo:   result.filesInRepo,
      truncated:     result.coverageTruncated,
      engineMs:      result.duration,
    }),
    counts,
    topFindings,
    upgradeNote:     ran.upgradeNote,
  });
}
