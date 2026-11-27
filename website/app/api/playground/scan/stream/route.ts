/**
 * Playground Scan Stream API — SSE version of /api/playground/scan.
 *
 * POST /api/playground/scan/stream
 * Body: { repo_url: string }
 *
 * The same free, no-auth FREE SUITE as the non-streaming route and the
 * preview API — the engine's quick suite restricted to the modules the free
 * tier is sold as, minus what the host never executes (free-suite.js,
 * scan-engine-dispatch.ts `hostedModulesForTier`). It does NOT run the paid
 * catalogue for free. What it adds:
 *
 *   - Real per-module completion events as the engine finishes each module
 *     (the engine's onProgress hook, through runEngineForTier's
 *     `onModuleEnd`), not a fake setTimeout-staggered animation.
 *   - A `module:locked` event for every catalogue module the run did NOT
 *     RETURN, sent once the run is over (free-suite.js `describeFreeRun`).
 *     A returned module has its own card ("not checked" when skipped) and
 *     is never also locked; "N of M checked" counts the cards that produced
 *     a result (`moduleWasChecked`), so the number is the run's own. Until
 *     2026-10-16 these came from a list computed when the route loaded:
 *     with the engine unresolvable it was `[]`, the run fell back to runTier
 *     and ran four modules, and the page said "0 of 122" and listed those
 *     four as locked. Locked modules are NEVER progress (onboarding PR 3:
 *     counting them made the bar read 118 of the whole count before any module had
 *     finished); progress is finished free-suite modules only
 *     (lib/scan-progress.js), announced by name on `start`.
 *   - `engine` and `engineNote` on `complete`: a run the engine did not
 *     judge (the runTier fallback) carries no grade and says why.
 *
 * Rate limit: one free scan per IP per window (app/lib/free-suite-limit.ts,
 * the one definition shared with /api/scan/preview) — every request runs
 * the engine in a temp workspace.
 *
 * Event types:
 *   event: start          { totalModules, freeModules (expected, or null), modules? (the expected names), suite }
 *   event: module:end     { name, status, checks, issues, duration, bands?, skipped? }
 *   event: module:locked  { name, category }
 *   event: complete       <same payload shape as /api/playground/scan>
 *   event: error          { code, error }  (lib/scan-error.js: a known code and its one sentence)
 *
 * Severity: every finding carries `band` (blocking / held / warning / info)
 * from the severity map (src/core/severity-map.js), the same answer the CLI
 * and the PR comment give for it (onboarding PR 12).
 *
 * The `complete` payload is what the result view reads, and since 2026-09-22
 * it carries what a stranger needs to trust it (all shaped by
 * app/lib/scan-grade.js, the one definition):
 *   grade / healthScore   driven by BLOCKING findings, the gate's rule
 *   blockingCount, warningCount, countLabel   both numbers, always
 *   scanId, scannedAt, commitSha, branch, resultHeader   reproducibility
 *   coverage + scopeLabel  what was actually read, fetch time vs engine time
 *   viewer                 whether this visitor may be offered a fix
 *
 * `coverage.wallMs` above is server time only (issue #662) — even started at
 * the first line of the handler, it cannot see TLS/proxy time before the
 * request arrives or transfer/render time after the response leaves. This
 * event never carries a `clientMs`; the /playground page adds that field
 * itself once this event lands, from a `performance.now()` it started at
 * the scan button click, and carries it through the share payload from
 * there so a restored share link shows the original browser time.
 */

import crypto from "crypto";
import { isPlainObject } from "@/app/lib/json-body";
import { NextRequest } from "next/server";
import { csrfOk } from "@/app/lib/password-auth-http";
import { trackFunnel } from "@/app/lib/adoption-track";
import { type ModuleResultEnvelope } from "@/app/lib/scan-modules";
import { runEngineForTier, hostedModulesForTier } from "@/app/lib/scan-engine-dispatch";
import { freeSuiteResultFindings, type PreviewFinding, type SeverityBand } from "@/app/lib/preview-finding";
import { loadRepoFiles, resolveBaseBranchSha, withoutServerCredential, gatePublicMerjaxRepo, type ReadCoverage } from "@/app/lib/gluecron-client";
import { MODULE_CATEGORIES, totalModuleCount } from "@/app/components/howitworks/modules-data";
import { resolveFreeScanViewer, type FreeScanViewer } from "@/app/lib/free-scan-viewer";
import { CUSTOMER_COOKIE_NAME } from "@/app/lib/customer-session";
import { createFreeSuiteGuard } from "@/app/lib/free-suite-limit";
import { visitorLimitBody } from "../../limit-body";
import { customerModules } from "@/app/lib/customer-scan-payload";
import { customerReason } from "@/app/lib/not-checked-copy";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { parseHostedRepoUrl } = require("@/app/lib/repo-url") as {
  parseHostedRepoUrl: (u: unknown) => { host: "gluecron" | "github"; owner: string; repo: string } | null;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { withReadCoverage, merjaxGateRefusal } = require("@/app/lib/read-coverage") as {
  withReadCoverage: <T>(result: T, readCoverage: ReadCoverage | null) => T;
  merjaxGateRefusal: (gate: { state: string }, owner: string, repo: string) => { status: number; code: string; error: string; hint: string; retryAfter?: number } | null;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const shareToken = require("@/app/lib/share-token") as { signShare: (r: unknown) => string | null };
// The error vocabulary the page renders (onboarding PR 3): the stream sends a
// code and its sentence, never the raw cause, which goes to the server log.
const scanError = require("@/app/lib/scan-error") as {
  classifyRepoReadFailure: (message: unknown) => string;
  scanErrorEvent: (code: string, opts?: { retryAt?: string }) => { code: string; error: string; retryAt?: string };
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

// One free scan per IP per window — the same guard the preview uses.
const freeSuiteGuard = createFreeSuiteGuard("free-suite-playground-stream");

// One definition of the free suite (files, cap, finding shape) and of
// severity — the preview API reads the same files and bands each finding the
// same way (onboarding PR 12, tests/one-severity-map.test.js).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const freeSuite = require("@/app/lib/free-suite") as {
  FREE_SUITE_LABEL: string;
  FREE_SUITE_TIER: string;
  FREE_SUITE_MAX_FILES: number;
  emptyRunReasonOf: (r: unknown) => "busy" | "budget" | null;
  isFreeSuiteSource: (path: string) => boolean;
  tallyBands: (findings: PreviewFinding[]) => BandCounts;
  describeFreeRun: (
    run: { modules: Array<{ name: string; status?: string; skipped?: unknown }>; engineUsed: string; engineMeta?: Record<string, unknown> },
    catalogue: typeof MODULE_CATEGORIES,
    totalModules: number
  ) => {
    modulesChecked: string[];
    freeModules: number;
    notChecked: number;
    locked: Array<{ name: string; category: string }>;
    engine: boolean;
    engineNote: string | null;
    upgradeNote: string;
  };
};

type BandCounts = Record<SeverityBand, number>;

/** The free suite's result shows this many findings; the counts cover all of them. */
const TOP_FINDINGS = 8;

/** The engine stops between modules past this, inside the route's 60 s maxDuration. */
const ENGINE_BUDGET_MS = 50_000;

// One definition of the grade and the honesty labels — shared with
// /api/playground/scan and proven by tests/free-scan-grade.test.js.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const scanGrade = require("@/app/lib/scan-grade") as {
  computeScanGrade: (input: { modules: Array<{ name?: string; status?: string }>; counts: BandCounts; engineUsed?: string; cut?: { status: string; sentence?: string } | null }) => {
    score: number | null;
    grade: string;
    gradeColor: string;
    blocking: number;
    held: number;
    warnings: number;
    info: number;
    total: number;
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

export async function POST(req: NextRequest) {
  // N3 (issue #651) — wallMs is the headline duration, so the clock starts
  // at the very first line of the handler, before the body is even parsed.
  // Starting it once req.json() has resolved (as this did until 2026-09-22)
  // dropped the body-parse wait from the number and made it read low
  // against an independent stopwatch — small on a fast body, but the same
  // bug class as excluding fetch or engine time.
  const startedAt = Date.now();

  const limit = await freeSuiteGuard(req);
  if (!limit.allowed) {
    return new Response(
      JSON.stringify(visitorLimitBody()),
      { status: 429, headers: { "Content-Type": "application/json", ...(limit.headers || {}) } }
    );
  }

  let body: { repo_url?: string };
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), { status: 400 });
  }
  if (!isPlainObject(body)) return new Response(JSON.stringify({ error: "Invalid JSON body" }), { status: 400 });

  const repoUrl = (body.repo_url || "").trim().replace(/\.git$/, "");
  // The parsed hostname decides the platform (repo-url.js); this surface reads
  // public GitHub repositories only, so any other host is refused here.
  const parsed = parseHostedRepoUrl(repoUrl);
  // Merjax: only a repository the host itself calls public is read (gatePublicMerjaxRepo); anything else is refused or said honestly.
  let merjaxRef: string | null = null;
  if (parsed && parsed.host === "gluecron") {
    const gate = await gatePublicMerjaxRepo(parsed.owner, parsed.repo);
    const refusal = merjaxGateRefusal(gate, parsed.owner, parsed.repo);
    if (refusal) {
      const { status, retryAfter, ...refusalBody } = refusal;
      return new Response(JSON.stringify(refusalBody), { status, headers: { "Content-Type": "application/json", ...(retryAfter ? { "Retry-After": String(retryAfter) } : {}) } });
    }
    merjaxRef = gate.state === "public" ? gate.ref : null;
  }
  if (!parsed || (parsed.host !== "github" && !merjaxRef)) {
    return new Response(
      JSON.stringify({ error: "repo_url must be a public github.com URL — e.g. https://github.com/owner/repo" }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  const { host, owner, repo } = parsed;

  // F2 — every completed free scan gets an id at the moment it starts, so the
  // permalink, the share link and the report header all name the same run.
  const scanId = `scn_${crypto.randomBytes(9).toString("hex")}`;
  // GT-D.1: the first step of playground -> claim -> checkout, booked with the
  // channel the visitor arrived by. Best effort; never fails the scan.
  await trackFunnel(req, "playground", { kind: "scan", id: scanId });
  // F4 — resolved once per scan, off the request's own cookie. Signed-out
  // visitors and visitors without push access never see a fix CTA.
  // The catch matters: a scan that fails on the tree read never awaits this,
  // and an unhandled rejection is a thrown exception on Node 24.
  const viewerPromise: Promise<FreeScanViewer> = resolveFreeScanViewer(
    csrfOk(req) ? req.cookies.get(CUSTOMER_COOKIE_NAME)?.value : undefined, // cookie counts only same-origin
    owner,
    repo
  ).catch(() => ({ signedIn: false, canSignIn: false, login: null, canFix: false, reason: "viewer not checked" }));

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch { /* error-ok — controller closed mid-write */ }
      };
      const keepAlive = setInterval(() => {
        if (!closed) { try { controller.enqueue(encoder.encode(": keepalive\n\n")); } catch { /* error-ok — client gone mid-keepalive; the stream is closed in finally */ } }
      }, 10000);

      const totalModules = totalModuleCount();
      // What the engine is EXPECTED to run, asked per request (never cached
      // at load) — or null when the engine cannot be read, and then the
      // start line names no count rather than "0 of N" and announces no
      // names (the progress panel then grows as modules finish). The counts
      // a reader keeps come from the run itself, on `complete`. The names
      // are what lib/scan-progress.js lists as running until each one ends.
      const expected = hostedModulesForTier(freeSuite.FREE_SUITE_TIER);
      const announced = expected && expected.length > 0 ? expected : null;
      send("start", {
        totalModules,
        freeModules: announced ? announced.length : null,
        ...(announced ? { modules: announced } : {}),
        suite: freeSuite.FREE_SUITE_LABEL,
        repoUrl,
      });

      try {
        // A visitor on the free funnel is anonymous: every read below runs with NO
        // server credential (gluecron-client.ts withoutServerCredential), so it reaches
        // exactly what an anonymous reader of the URL's own host can. No token is fine
        // for a public repo: the anonymous public archive serves it (repo-snapshot.js).
        const token = "";

        // F2 — the commit this scan actually read. resolveBaseBranchSha is the
        // one definition of "default branch + its head sha" and works
        // unauthenticated for public repos. It runs alongside the file read so
        // it costs no extra wall-clock; a failure leaves the sha null and the
        // header says "commit not resolved" rather than inventing one.
        const headPromise = withoutServerCredential(host, token, () => resolveBaseBranchSha(owner, repo, "", token)).catch(
          (err) => ({
            sha: null as string | null,
            defaultBranch: "",
            source: "none" as const,
            reason: "sha resolution crashed",
          })
        );

        // One archive read for tree + contents (credentialed → anonymous →
        // per-blob API) instead of `git/trees` + N blob calls.
        let files: string[];
        let fileContents: Array<{ path: string; content: string }>;
        let readSource = "";
        let readTruncated = false;
        let readCoverage: ReadCoverage | null = null;
        let fetchMs = 0;
        try {
          const fetchStart = Date.now();
          const loaded = await withoutServerCredential(host, token, () => loadRepoFiles(owner, repo, merjaxRef || "HEAD", token, {
            maxFiles: freeSuite.FREE_SUITE_MAX_FILES,
            filter: freeSuite.isFreeSuiteSource,
            host,
            ...(merjaxRef ? { anonymousPublic: true } : {}),
          }));
          readCoverage = loaded.readCoverage ?? null;
          fetchMs = Date.now() - fetchStart;
          files = loaded.paths;
          fileContents = loaded.fileContents;
          readSource = loaded.source;
          readTruncated = loaded.truncated;
        } catch (err) {
          const cause = err instanceof Error ? err.message : "tree read failed";
          console.error(`[playground/stream] ${owner}/${repo}: ${cause}`);
          send("error", scanError.scanErrorEvent(scanError.classifyRepoReadFailure(cause)));
          clearInterval(keepAlive);
          closed = true;
          controller.close();
          return;
        }
        if (files.length === 0) {
          send("error", scanError.scanErrorEvent("no-source"));
          clearInterval(keepAlive);
          closed = true;
          controller.close();
          return;
        }
        const filesToFetch = fileContents.map((f) => f.path);

        // The ENGINE — the same dispatcher the preview API, the worker and
        // every paid scan call. Until 2026-10-15 this route ran the in-memory
        // runTier, a second scanner with no per-finding severity, so its
        // findings wore a per-module severity and its secrets count differed
        // from the preview's on the same repository. Progress events now
        // come from the engine as each module finishes.
        const engine = await runEngineForTier({
          tier: freeSuite.FREE_SUITE_TIER,
          owner,
          repo,
          files: filesToFetch,
          fileContents,
          token,
          deadlineMs: startedAt + ENGINE_BUDGET_MS,
          interactive: true,
          onModuleEnd: (result: ModuleResultEnvelope) => {
            send("module:end", {
              name: result.name,
              status: result.status,
              checks: result.checks,
              issues: result.issues,
              duration: result.duration,
              // Per-module band counts from the severity map; absent on the
              // engine-fallback path, which cannot band its findings.
              ...(result.bands ? { bands: result.bands } : {}),
              // Why a module did not run (budget, nothing to inspect): the
              // progress row says "not checked: <reason>" (onboarding PR 3).
              ...(result.skipped ? { skipped: customerReason(String(result.skipped), String(result.name || "")) } : {}),
            });
          },
        });
        // A file the host refused is unread, never clean (read-coverage.js).
        const judged = withReadCoverage(engine, readCoverage);
        // A run that scanned nothing is never a result: the visitor is told so, with a retry (scan-error.js `busy`).
        if (freeSuite.emptyRunReasonOf(engine)) {
          console.warn(`[playground/stream] ${owner}/${repo}: not checked, ${freeSuite.emptyRunReasonOf(engine)}: no module ran`);
          send("error", scanError.scanErrorEvent("busy"));
          return;
        }
        const { modules, totalIssues } = engine;

        // What ran is read from the run: the locked list, the counts and the
        // note all follow the modules the dispatcher returned.
        const ran = freeSuite.describeFreeRun(engine, MODULE_CATEGORIES, totalModules);
        for (const mod of ran.locked) send("module:locked", mod);

        // Every finding banded by the severity map; the counts and the grade
        // read ALL of them, the result shows the first TOP_FINDINGS. A run
        // the engine did not judge gets no grade (scan-grade.js).
        const findings = freeSuiteResultFindings(engine);
        const counts = freeSuite.tallyBands(findings);
        // A run the budget cut gets no grade (scan-grade.js `cut`): the engine's
        // sentence is the summary, and `partial` / `checked` ride the payload.
        const partial = gateVerdict.partialSummaryOf(judged);
        const verdict = scanGrade.computeScanGrade({ modules, counts, engineUsed: engine.engineUsed, cut: partial });
        const topFindings = findings.slice(0, TOP_FINDINGS);

        const head = await headPromise;
        const viewer = await viewerPromise;
        const engineMs = modules.reduce((s, m) => s + m.duration, 0);
        const scannedAt = new Date().toISOString();
        const repoSlug = `${owner}/${repo}`;
        // N2 — one definition of the coverage fraction (Doctrine #4), and the
        // grade line's own qualifier when the read was partial (file cap).
        const coverage = scanGrade.computeCoverage(fileContents.length, files.length);
        const gradeSummary = verdict.summary + scanGrade.coverageQualifier(coverage);

        const completePayload = {
          status: "complete",
          repo_url: repoUrl,
          tier: freeSuite.FREE_SUITE_TIER,
          suite: freeSuite.FREE_SUITE_LABEL,
          engine: engine.engineUsed,
          // Why a run has no grade when the engine did not judge it; null on the engine.
          engineNote: ran.engineNote,
          partial,
          checked: gateVerdict.checkedOf(judged),
          modules: customerModules(modules),
          totalModules,
          freeModules: ran.freeModules,
          totalIssues,
          duration: engineMs,
          healthScore: verdict.score,
          grade: verdict.grade,
          gradeColor: verdict.gradeColor,
          // F1 — both numbers, always. The grade comes from `blocking`.
          blockingCount: verdict.blocking,
          heldCount: verdict.held,
          warningCount: verdict.warnings,
          infoCount: verdict.info,
          countLabel: verdict.countLabel,
          gradeSummary,
          // F2 — what was scanned, when, and under which report id.
          scanId,
          scannedAt,
          commitSha: head.sha,
          // N1/F2 — why the sha is null, never a bare null the reader has to guess at.
          commitShaReason: head.sha ? null : (head.reason || "sha not resolved for an unknown reason"),
          branch: head.defaultBranch || null,
          resultHeader: scanGrade.formatResultHeader({
            repoSlug,
            commitSha: head.sha,
            shaReason: head.reason,
            branch: head.defaultBranch || null,
            scannedAt,
            scanId,
          }),
          // F3 — what the free scan actually did, in the reader's words.
          coverage: {
            filesAnalysed: fileContents.length,
            filesInRepo: files.length,
            source: readSource || null,
            truncated: readTruncated,
            engineMs,
            fetchMs,
            // wallMs is server time only (issue #662): the clock runs inside
            // this handler, so it still can't see TLS/proxy time before the
            // request arrives or transfer/render time after the response
            // leaves. This route never adds a `clientMs` field — the
            // /playground page stamps that on after this "complete" event
            // arrives, from a `performance.now()` started at the scan
            // button click (browser stopwatch, not server clock), then
            // carries it through the share payload so a restored share link
            // shows the original browser time instead of recomputing one.
            wallMs: Date.now() - startedAt,
            // N2 — one definition of the coverage fraction (Doctrine #4).
            scanned: coverage.scanned,
            total: coverage.total,
            partial: coverage.partial,
          },
          scopeLabel: scanGrade.describeScanScope({
            filesAnalysed: fileContents.length,
            filesInRepo: files.length,
            source: readSource,
            truncated: readTruncated,
            engineMs,
            fetchMs,
          }),
          // F4 — only a signed-in viewer with push access is offered a fix.
          viewer: { signedIn: viewer.signedIn, canSignIn: viewer.canSignIn, canFix: viewer.canFix },
          topFindings,
          // Every finding by severity band, not only the ones shown.
          counts,
          upgradeNote: ran.upgradeNote,
        };
        // A share link carries this result signed by the server that ran it
        // (lib/share-token.js); /playground renders a shared link only after
        // /api/playground/share has verified it. `viewer` is about whoever is
        // looking, so it is never part of the signed copy.
        const { viewer: _viewer, ...shareable } = completePayload;
        send("complete", { ...completePayload, shareToken: shareToken.signShare(shareable) });
      } catch (err) {
        const cause = err instanceof Error ? err.message : "Scan failed";
        console.error(`[playground/stream] ${owner}/${repo}: ${cause}`);
        send("error", scanError.scanErrorEvent(/timed? ?out|AbortError|aborted/i.test(cause) ? "timeout" : "scan-failed"));
      } finally {
        clearInterval(keepAlive);
        closed = true;
        try { controller.close(); } catch { /* error-ok — already closed */ }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
