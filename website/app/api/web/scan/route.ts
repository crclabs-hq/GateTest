/**
 * Generic web URL scan endpoint.
 *
 * Twin of /api/wp/scan but for any public web URL — not just WordPress.
 * Runs the `web` suite (static probes + runtime browser checks):
 *
 *   - web-headers       CSP, HSTS, XFO, nosniff, Permissions-Policy
 *   - tls-security      HTTPS, cert chain, modern protocol support
 *   - cookie-security   Secure, HttpOnly, SameSite flags
 *   - accessibility     ARIA, alt text, contrast (where probe-able)
 *   - seo               meta, canonical, structured data
 *   - links             broken-link surface check
 *   - performance       basic timing metrics
 *   - runtimeErrors     headless-browser-driven LIVE error capture —
 *                       page errors, console.error spam, CSP violations,
 *                       hydration mismatches, mixed content, network
 *                       failures. The "real conflict" findings that
 *                       static probing can't see.
 *
 * Every result also carries `siteGrade` (GT-D.9): an A-F grade over four
 * categories (security headers, TLS, accessibility, performance) from
 * site-grade.js, or grade:null with the categories that were not checked.
 *
 * Free preview returns the top 3 highest-signal clusters plus a
 * health-score verdict (0-100). Full report unlocks once payment is
 * captured.
 *
 * Wall-clock budget (issue #768 item 1): `maxDuration` is not enforced by
 * `next start`, so the route keeps its own deadline (web-scan-budget.js,
 * default 50 s, env GATETEST_WEB_SCAN_BUDGET_MS). When it fires the answer is
 * still a 200 — `partial: true`, the modules that finished, the rest listed
 * in `notCheckedReasons` with the budget reason, and `streamUrl` for a full
 * crawl. Every response carries `reportUrl`, the shareable `?s=` permalink.
 */

import { NextRequest, NextResponse } from "next/server";
import { checkFullReportAccessState } from "@/app/lib/full-report-auth";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { paymentNotCheckedBody, PAYMENT_NOT_CHECKED_HEADERS } = require("@/app/lib/payment-not-checked.js");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { resolveAndValidateUrl } = require("@/app/lib/ssrf-guard") as {
  resolveAndValidateUrl: (input: string) => Promise<{ ok: true; url: URL } | { ok: false; reason: string }>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { engineBuild } = require("@/app/lib/engine-build") as { engineBuild: () => string };
import { dbLimiter } from "@/app/lib/db-rate-limit";

// One definition each (Doctrine #4): the budget/deadline, the permalink
// encoding (shared with UrlScanFlow.tsx) and the runtime-not-run wording.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {
  resolveWebScanBudgetMs, perPageTimeoutMs, createDeadline, unfinishedModules, partialCoverage, partialNote,
} = require("@/app/lib/web-scan-budget") as {
  resolveWebScanBudgetMs: () => number;
  perPageTimeoutMs: (budgetMs: number) => number;
  createDeadline: (budgetMs: number) => {
    readonly expired: boolean;
    remainingMs: () => number;
    raceOr: <T>(p: Promise<T>, fallback: T) => Promise<T>;
    dispose: () => void;
  };
  unfinishedModules: (suite: string[], results: Array<{ module?: string; name?: string }>, budgetMs: number) => Array<{ module: string; reason: string }>;
  partialCoverage: (
    coverage: { totalModules: number; checkedModules: number; notChecked: Array<{ module: string; reason: string }> },
    unfinished: Array<{ module: string; reason: string }>,
    suiteSize: number,
  ) => { totalModules: number; checkedModules: number; notChecked: Array<{ module: string; reason: string }> };
  partialNote: (budgetMs: number, streamUrl: string) => string;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { withShareLink } = require("@/app/lib/web-scan-share") as {
  withShareLink: (result: Record<string, unknown>, origin: string, surface?: string) => Record<string, unknown>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { RUNTIME_REASONS, DISPATCH_FAILED_PREFIX, runtimeNotRunExplanation, markRuntimeNotChecked } = require("@/app/lib/web-runtime-reasons") as {
  RUNTIME_REASONS: { BUDGET_EXHAUSTED: string };
  DISPATCH_FAILED_PREFIX: string;
  runtimeNotRunExplanation: (reason: string | null | undefined) => string;
  markRuntimeNotChecked: (
    coverage: { totalModules: number; checkedModules: number; notChecked: Array<{ module: string; reason: string }> },
    reason: string | null | undefined,
  ) => { totalModules: number; checkedModules: number; notChecked: Array<{ module: string; reason: string }> };
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { siteUrl } = require("@/app/lib/site-url") as { siteUrl: (path?: string) => string };

// GT-D.9: the website grade. ONE rubric (site-grade.js) and ONE TLS probe,
// imported by this route and by the stream route so they cannot disagree.
// eslint-disable-next-line @typescript-eslint/no-require-imports
type ContentCoverage = { inspected: boolean; kind: string | null; reason: string | null; inlinedIframes: number };

const { gradeScan } = require("@/app/lib/site-grade") as {
  gradeScan: (scan: { results: unknown[]; livePage: unknown; tls: unknown; targetUrl: string; contentCoverage?: unknown }) => Record<string, unknown>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { probeTls } = require("@/app/lib/site-grade-probe") as {
  probeTls: (targetUrl: string, opts?: { timeoutMs?: number }) => Promise<{ status: string; reason?: string }>;
};

// GT-F.43: the per-request session auth validator, ONE definition imported by
// all four hosted URL-scan routes (web + wp, JSON + stream).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { sanitizeAuth } = require("@/app/lib/web-scan-auth") as {
  sanitizeAuth: (auth: unknown) => { headers?: Record<string, string>; cookie?: string } | { error: string } | null;
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { safeErrorMessage, customerSafeReason } = require("@/app/lib/not-checked-reason") as {
  safeErrorMessage: (err: unknown, where: string) => string;
  customerSafeReason: (raw: unknown) => string;
};

const _webScanLimiter = dbLimiter({ namespace: "web-scan", preset: "webScan", failMode: "open" });

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

interface WebScanRequest {
  url?: string;
  fullReport?: boolean;
  sessionId?: string;
  /**
   * Optional session auth so the crawl can reach pages behind a login
   * (Craig-authorized 2026-07-25, hosted half of the authed-crawl feature).
   * Engine-side same-origin gating (src/modules/live-crawler-auth.js)
   * guarantees these values are only ever sent to the scan target's origin.
   * Per-request only — never stored, never logged, never echoed back.
   */
  auth?: {
    headers?: Record<string, string>;
    cookie?: string;
  };
}

interface WebFinding {
  severity: "error" | "warning" | "info";
  title: string;
  body: string;
  module: string;
  ruleKey: string;
  // The Fifty, move 14: 'deterministic' | 'model' | 'mixed' — set once in
  // scan-finding-translate.js from the raw engine check.
  verdictSource: "deterministic" | "model" | "mixed";
}

// Doctrine #4 (one definition, imported) / issue #695: translateFinding
// used to be a per-route copy; it now lives in scan-finding-translate.js
// and is imported by all four hosted scan routes (web + wp, JSON + stream).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { translateFinding } = require("@/app/lib/scan-finding-translate") as {
  translateFinding: (check: { name: string; severity?: string; message?: string; verdictSource?: string }) => WebFinding | null;
};

/**
 * Convert a url-prober finding (live HTTP response analysis) to WebFinding.
 * These are distinct from static-analysis findings: they reflect what the
 * deployed server actually returns, not what config files say it should return.
 */
function translateProbeFinding(pf: {
  module: string;
  severity: string;
  rule: string;
  message: string;
}): WebFinding | null {
  const sev = pf.severity.toLowerCase();
  if (sev !== "error" && sev !== "warning") return null;
  const title = pf.message.split(" — ")[0].split(" (got:")[0];
  return {
    severity: sev as "error" | "warning",
    title,
    body: pf.message + "\n\n*Detected from the live server response — not from static config file analysis.*",
    module: pf.module,
    ruleKey: `live:${pf.rule}`,
    verdictSource: "deterministic",
  };
}

export async function POST(req: NextRequest) {
  const _rlWebScan = await _webScanLimiter.guard(req);
  if (!_rlWebScan.allowed) {
    return NextResponse.json(_rlWebScan.body, {
      status: _rlWebScan.status ?? 429,
      headers: _rlWebScan.headers as Record<string, string>,
    });
  }

  let url: string | undefined;
  let fullReport = false;
  let body: WebScanRequest = {};

  const contentType = req.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    url = body.url;
  } else {
    const form = await req.formData();
    url = String(form.get("url") || "");
  }

  // Server-side authority on fullReport — NEVER trust body.fullReport.
  // Grants the unpaywalled report only for (a) an admin request or (b) a
  // Stripe Checkout Session verified server-side as payment_status=paid.
  // See full-report-auth.ts for why this replaced the old
  // `fullReport = Boolean(body.fullReport)` + admin-only-upgrades logic —
  // that let any anonymous caller send {fullReport:true} and get the paid
  // report for free.
  const access = await checkFullReportAccessState(req, body);
  // A payment lookup that could not be made is NOT "unpaid": answer 503 (never the
  // preview, never 402/403), with nothing paid in the body, and let the client retry.
  if (access.access === "not_checked") {
    return NextResponse.json(paymentNotCheckedBody(), { status: 503, headers: PAYMENT_NOT_CHECKED_HEADERS });
  }
  fullReport = access.access === "granted";

  const sanitizedAuth = sanitizeAuth(body.auth);
  if (sanitizedAuth && "error" in sanitizedAuth) {
    return NextResponse.json({ error: sanitizedAuth.error }, { status: 400 });
  }

  const validated = await resolveAndValidateUrl(url || "");
  if (!validated.ok) {
    return NextResponse.json(
      {
        error:
          "Please paste a valid public website URL (e.g. https://yoursite.com). " +
          "Localhost and internal addresses are blocked.",
      },
      { status: 400 }
    );
  }
  const parsed = validated.url;

  // The wall-clock budget starts once the request is known to be scannable
  // (issue #768 item 1); every await below that can hang is raced against it.
  // Disposed on both exits below (the 500 path and the final response).
  const budgetMs = resolveWebScanBudgetMs();
  const perPageMs = perPageTimeoutMs(budgetMs);
  const deadline = createDeadline(budgetMs);

  const targetUrl = `${parsed.protocol}//${parsed.host}`;

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pathMod = require("path") as typeof import("path");

  // turbopackIgnore: the CLI engine eventually loads src/core/registry.js
  // which does dynamic require()s of every module file. Turbopack tries
  // to enumerate all possible targets at build time and crashes.
  //
  // Resolved via engine-entry-resolver.js, NOT a hardcoded relative path —
  // a relative require here resolves against the BUNDLED chunk's location,
  // not this source file's, so a fixed `../../../../../src/index.js`
  // 404s everywhere (confirmed live 2026-07-01: gatetest.ai/api/web/scan
  // 500'd on every request). outputFileTracingIncludes in next.config.ts
  // is what makes src/** actually present in the deployed bundle
  // (turbopackIgnore hides this require from the automatic tracer).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { resolveEngineEntry } = require("@/app/lib/engine-entry-resolver.js") as {
    resolveEngineEntry: () => string;
  };
  const engineEntry = resolveEngineEntry();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { GateTest } = require(/* turbopackIgnore: true */ engineEntry) as {
    GateTest: new (root: string, opts?: Record<string, unknown>) => {
      init: () => { runSuite: (name: string) => Promise<unknown> };
      registry: { list: () => string[] };
      config: { set?: (key: string, value: unknown) => void; data?: Record<string, unknown>; getSuite?: (name: string) => string[] };
    };
  };

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require("fs") as typeof import("fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require("os") as typeof import("os");

  const workspace = fs.mkdtempSync(pathMod.join(os.tmpdir(), "web-scan-"));
  const startTime = Date.now();
  const previousExitCode = process.exitCode;
  // Stable per-scan id used to link the static probe results with the
  // runtime payload that the platform worker (Tallrig) will POST back to us.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const cryptoMod = require("crypto") as typeof import("crypto");
  const scanId = `scn_${cryptoMod.randomBytes(9).toString("hex")}`;

  // GT-D.9: the TLS handshake the website grade reads, started now so it runs
  // beside the suite and adds no wall-clock of its own. It never rejects.
  const tlsProbePromise = probeTls(targetUrl, { timeoutMs: Math.min(6_000, perPageMs) });

  // Start the live HTTP header probe concurrently with the static suite scan.
  // probeUrl() makes a real GET to the target URL and inspects the actual
  // response headers — HSTS, CSP, cookie flags, info-disclosure, CORS misconfig.
  // This catches what static config-file analysis (webHeaders module) cannot:
  // the gap between what the config says and what the server actually returns.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  let liveProbePromise: Promise<Array<{ module: string; severity: string; rule: string; message: string }>> = Promise.resolve([]);
  // Whether url-prober actually got a response (regardless of whether it
  // found anything) — url-prober already covers webHeaders/cookieSecurity/
  // tlsSecurity live checks for THIS route (module tags in
  // src/core/reliability/url-prober.js), so those three must not also be
  // reported `notChecked` in the coverage summary below just because zero
  // findings came back from it.
  let liveProbeOk = false;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const urlProber = require("@/app/lib/reliability/url-prober") as {
      probeUrl: (args: { url: string; timeoutMs?: number; authHeaders?: Record<string, string> }) => Promise<{
        findings: Array<{ module: string; severity: string; rule: string; message: string; file: string }>;
        durationMs: number;
        status: number | null;
        error?: string;
      }>;
    };
    // Authed scans: the probe carries the session too (same-origin only —
    // url-prober drops these headers the moment a redirect leaves the
    // target's origin).
    const probeAuthHeaders = sanitizedAuth
      ? { ...(sanitizedAuth.headers || {}), ...(sanitizedAuth.cookie ? { Cookie: sanitizedAuth.cookie } : {}) }
      : undefined;
    liveProbePromise = urlProber.probeUrl({
      url: targetUrl,
      timeoutMs: Math.min(12_000, perPageMs),
      ...(probeAuthHeaders && Object.keys(probeAuthHeaders).length > 0 ? { authHeaders: probeAuthHeaders } : {}),
    })
      .then((r) => {
        liveProbeOk = typeof r.status === "number" && !r.error;
        return r.findings;
      })
      .catch(() => []);
  } catch {
    // error-ok — url-prober unavailable — continue with static-only scan
  }

  let summary: { results?: Array<{ module?: string; name?: string; checks?: Array<{ name: string; severity?: string; passed: boolean; message?: string }>; errors?: number; warnings?: number; info?: number; duration?: number; skipped?: string }>; gateStatus?: string; totalErrors?: number; totalWarnings?: number; budgetLimited?: boolean };
  // Issue #768 item 1: what the suite finished, whether it finished at all,
  // and which modules it was meant to run — so a deadline that fires mid-suite
  // still yields the completed modules and an honest list of the rest.
  const finishedResults: NonNullable<typeof summary.results> = [];
  let suiteDone = false;
  let suiteModules: string[] = [];

  // ONE shared fetch (issue #643), and ONE shared definition (issue #681
  // item 1) of how it's wired onto the engine —
  // `website/app/lib/live-scan-config.js`, used by both this route and the
  // streaming `/api/web/scan/stream` so the two routes cannot silently
  // disagree about which modules a given URL scan checks. webHeaders, seo,
  // accessibility and cookieSecurity all read the fetch result via
  // `config.livePage` instead of each re-fetching the page, and report
  // themselves not-checked when it's absent rather than fabricating a pass.
  // A failed fetch here is not fatal.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { applyLiveScanConfig } = require("@/app/lib/live-scan-config") as {
    applyLiveScanConfig: (
      gt: { config: ({ set?: (k: string, v: unknown) => void; data?: Record<string, unknown> } & Record<string, unknown>) | undefined | null },
      args: { targetUrl: string; livePage?: { url: string; status: number; headers: Headers; html: string } | null; sanitizedAuth?: { headers?: Record<string, string>; cookie?: string } | null }
    ) => void;
  };
  // Per-page timeout is a quarter of the budget at most (never the whole of
  // it), and the fetch is raced against the deadline as well: a dead page
  // costs one page's timeout, and a fetch that ignores its abort signal
  // cannot eat the budget either.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { fetchLivePageUnderDeadline } = require("@/app/lib/live-scan-deadline") as {
    fetchLivePageUnderDeadline: (targetUrl: string, opts?: { deadline?: unknown; timeoutMs?: number }) => Promise<{ url: string; status: number; headers: Headers; html: string } | null>;
  };
  // The deadline's expiry aborts the read itself (not just the wait for it).
  const fetchedPage = await fetchLivePageUnderDeadline(targetUrl, { deadline, timeoutMs: perPageMs });
  // Did the scan see the page's CONTENT, or an empty client-rendered shell?
  // srcdoc and same-origin static iframes are inlined (guarded, capped); what
  // needs JavaScript is reported not-inspected, never graded as clean. Rendering
  // it belongs on the platform worker, not in this request.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { resolvePageContent } = require("@/app/lib/live-scan-config") as {
    resolvePageContent: (page: NonNullable<typeof fetchedPage>, opts?: { timeoutMs?: number }) => Promise<{ livePage: NonNullable<typeof fetchedPage>; coverage: ContentCoverage }>;
  };
  const resolved = fetchedPage
    ? await deadline.raceOr(
        resolvePageContent(fetchedPage, { timeoutMs: perPageMs }),
        { livePage: fetchedPage, coverage: { inspected: false, kind: "budget", reason: "the scan budget ran out before the page's embedded content was fetched", inlinedIframes: 0 } as ContentCoverage },
      )
    : null;
  const livePage = resolved ? resolved.livePage : null;
  const contentCoverage: ContentCoverage | null = resolved ? resolved.coverage : null;

  try {
    const gt = new GateTest(workspace, {
      silent: true,
      // GT-3.7: hosted mode, same switch as cli-engine-runner.js. The workspace is
      // empty today; this keeps the no-exec guard on if that ever changes.
      hosted: true,
      // GT-F.105: a grade of someone else's site is a public grade, so committed softening is never honoured (GT-F.93).
      trust: "untrusted",
      // Soft budget for the engine (stops STARTING modules once spent — also
      // what stops an abandoned run after the deadline below has answered).
      budgetMs: deadline.remainingMs(),
      // liveCrawler paces its crawl against its own module timeout: give it
      // 60% of the budget so the modules after it still run.
      moduleTimeouts: { liveCrawler: Math.floor(budgetMs * 0.6) },
      onProgress: (event: string, payload: unknown) => {
        if (event !== "module:end" || !payload || typeof payload !== "object") return;
        const raw = payload as { toJSON?: () => unknown };
        finishedResults.push((typeof raw.toJSON === "function" ? raw.toJSON() : raw) as (typeof finishedResults)[number]);
      },
    });
    gt.init();
    // GateTestConfig.set is a real dot-path setter as of 2026-07-25 — before
    // that this whole block silently no-op'd (neither `.set` nor `.data`
    // existed) and the suite ran without a targetUrl. See config.js set().
    applyLiveScanConfig(gt, { targetUrl, livePage, sanitizedAuth });
    if (typeof gt.config.set === "function") gt.config.set("modules.liveCrawler.pageTimeout", perPageMs);
    suiteModules = typeof gt.config.getSuite === "function" ? gt.config.getSuite("web") : [];
    const outcome = await deadline.raceOr<{ done: boolean; summary: typeof summary | null }>(
      (gt.init().runSuite("web") as Promise<typeof summary>).then((done) => ({ done: true, summary: done })),
      { done: false, summary: null },
    );
    suiteDone = outcome.done;
    summary = outcome.summary ?? { results: finishedResults };
  } catch (err) {
    deadline.dispose();
    process.exitCode = previousExitCode;
    try { fs.rmSync(workspace, { recursive: true, force: true }); } catch { /* error-ok — temp workspace cleanup; a leftover dir cannot change the scan result */ }
    // The raw error (paths, hostnames, tokens) goes to the log; the customer gets the one sentence.
    return NextResponse.json(
      { error: safeErrorMessage(err, "web-scan") },
      { status: 500 }
    );
  } finally {
    process.exitCode = previousExitCode;
    try { fs.rmSync(workspace, { recursive: true, force: true }); } catch { /* error-ok — temp workspace cleanup; a leftover dir cannot change the scan result */ }
  }

  // Await the concurrent live probe and fold its findings in with the static ones.
  const liveProbeFindings = await deadline.raceOr(liveProbePromise, []);
  const tlsResult = await deadline.raceOr(tlsProbePromise, { status: "unreachable", reason: "the scan time budget ran out first" });
  const allFindings: WebFinding[] = [];
  for (const r of summary.results || []) {
    if (!Array.isArray(r.checks)) continue;
    for (const c of r.checks) {
      if (c.passed === true) continue;
      const translated = translateFinding(c);
      if (translated) allFindings.push(translated);
    }
  }
  for (const pf of liveProbeFindings) {
    const translated = translateProbeFinding(pf);
    if (translated) allFindings.push(translated);
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { clusterAndRankUrlFindings } = require("@/app/lib/url-finding-clusterer") as {
    clusterAndRankUrlFindings: (
      findings: WebFinding[],
      opts?: { includeInfo?: boolean }
    ) => {
      clusters: Array<{ ruleKey: string; severity: 'error' | 'warning' | 'info'; title: string; body: string; module: string; count: number; instances: WebFinding[]; isHighSignal: boolean; verdictSource: 'deterministic' | 'model' | 'mixed' }>;
      totalIn: number;
      totalInstances: number;
      droppedInfo: number;
    };
  };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { computeHealthScore, completenessOf, deriveModuleCoverage, deriveFreeCheckNames, LIVE_URL_MODULES } = require("@/app/lib/health-score") as {
    computeHealthScore: (
      clusters: Array<{ severity: string; isHighSignal: boolean; count: number; ruleKey?: string }>,
      moduleCoverage?: { totalModules: number; checkedModules: number; notChecked: Array<{ module: string; reason: string }> },
      contentCoverage?: ContentCoverage,
    ) => {
      score: number;
      grade: 'A' | 'B' | 'C' | 'D' | 'F';
      deductions: Array<unknown>;
      summary: string;
      coverage?: { totalModules: number; checkedModules: number; notCheckedModules: string[] };
    };
    completenessOf: (cov: { totalModules: number; checkedModules: number; notChecked: Array<{ module: string; reason: string }> }) => unknown;
    deriveModuleCoverage: (results: typeof summary.results) => { totalModules: number; checkedModules: number; notChecked: Array<{ module: string; reason: string }> };
    deriveFreeCheckNames: (results: typeof summary.results, liveModules?: string[]) => Array<{ module: string; status: 'checked' | 'not-checked'; reason?: string; duration?: number; checks: Array<{ name: string; passed: boolean; severity: string }> }>;
    LIVE_URL_MODULES: string[];
  };

  const clusterResult = clusterAndRankUrlFindings(allFindings);
  // Six of the fourteen `web`-suite modules are file scanners with nothing
  // to read on a URL-only scan (issue #643) — they report `notChecked`
  // instead of a fabricated pass. url-prober (above) already covers
  // webHeaders/cookieSecurity/tlsSecurity live checks for this route
  // independently of those modules, so a module that reports itself
  // not-checked but WAS covered by url-prober must not double-count as
  // uncovered.
  let moduleCoverage = deriveModuleCoverage(summary.results || []);
  // Issue #768 item 1: the deadline fired mid-suite (or the engine's own
  // budget deferred modules) — the modules that never ran are not-checked
  // with the budget reason, over the WHOLE suite as the denominator.
  const partial = !suiteDone || summary.budgetLimited === true;
  const unfinished = partial ? unfinishedModules(suiteModules, summary.results || [], budgetMs) : [];
  if (partial) moduleCoverage = partialCoverage(moduleCoverage, unfinished, suiteModules.length);
  if (liveProbeOk) {
    const PROBE_COVERED = new Set(['webHeaders', 'cookieSecurity', 'tlsSecurity']);
    moduleCoverage.notChecked = moduleCoverage.notChecked.filter((n) => !PROBE_COVERED.has(n.module));
    moduleCoverage.checkedModules = Math.max(0, moduleCoverage.totalModules - moduleCoverage.notChecked.length);
  }
  // The headless-browser runtime pass (live JS errors, hydration mismatches,
  // CSP violations, network failures) needs a long-running container with
  // Chromium — the platform worker's job. web-runtime-gate.js is the ONE
  // decision (shared with the stream routes): it dispatches only when token +
  // secret + base URL are all present, otherwise it says so with a reason code
  // and nothing leaves the box (KI #111 — fail closed, and say what did not run).
  // Static-probe results ship below either way.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { gateRuntimeScan } = require("@/app/lib/web-runtime-gate") as {
    gateRuntimeScan: (args: {
      scanId: string;
      targetUrl: string;
      suite: "web" | "wp";
      auth?: { headers?: Record<string, string>; cookie?: string };
    }) => Promise<{
      status: "queued" | "unavailable";
      reason: string | null;
      checked: false;
      jobId: string | null;
      pollUrl: string | null;
      timeoutSec?: number;
    }>;
  };
  // Issue #768 item 1: the dispatch is raced against the deadline too — and
  // when the budget is already spent nothing is dispatched, and the reason
  // says so rather than blaming a worker that was never asked.
  const runtimeGate: Awaited<ReturnType<typeof gateRuntimeScan>> = deadline.expired
    ? { status: "unavailable" as const, reason: RUNTIME_REASONS.BUDGET_EXHAUSTED, checked: false as const, jobId: null, pollUrl: null }
    : await deadline.raceOr(
        gateRuntimeScan({
          scanId,
          targetUrl,
          suite: "web",
          // Authed scans: forward the session so the headless-browser worker
          // reaches the same pages the crawl did. The platform scopes it same-origin
          // (its own live-crawler-auth). Rides the HMAC-signed body.
          ...(sanitizedAuth ? { auth: sanitizedAuth } : {}),
        }),
        { status: "unavailable" as const, reason: `${DISPATCH_FAILED_PREFIX}timeout`, checked: false as const, jobId: null, pollUrl: null },
      );
  deadline.dispose();
  // Issue #768 item 5: an unavailable runtime pass is a not-checked entry
  // with its plain-English sentence, not a silent gap (see markRuntimeNotChecked).
  if (runtimeGate.status === "unavailable") moduleCoverage = markRuntimeNotChecked(moduleCoverage, runtimeGate.reason);

  const healthScore = computeHealthScore(clusterResult.clusters, moduleCoverage, contentCoverage || undefined);
  // GT-D.9: graded from the same module results the Health Score reads, plus the
  // handshake awaited above. A spent budget is a not-checked TLS category, never a pass.
  const siteGrade = gradeScan({ results: summary.results || [], livePage, tls: tlsResult, targetUrl, contentCoverage });
  // Issue #648 item 4: check NAMES for the four live-URL modules are free —
  // only the fix guidance (findings[].body) stays behind the paywall below.
  const moduleChecks = deriveFreeCheckNames(summary.results || [], LIVE_URL_MODULES);
  for (const u of unfinished) {
    if (LIVE_URL_MODULES.includes(u.module)) moduleChecks.push({ module: u.module, status: "not-checked", reason: customerSafeReason(u.reason), checks: [] });
  }

  const PREVIEW_LIMIT = 3;
  const isPreview = !fullReport;
  const visibleClusters = isPreview ? clusterResult.clusters.slice(0, PREVIEW_LIMIT) : clusterResult.clusters;
  const findings = visibleClusters.map((c) => ({
    severity: c.severity,
    title: c.title,
    body: c.body,
    module: c.module,
    ruleKey: c.ruleKey,
    instanceCount: c.count,
    highSignal: c.isHighSignal,
    verdictSource: c.verdictSource,
  }));

  // Top-level not-checked entry (Doctrine 1/6): content loaded by script was never read.
  const contentNotChecked: Array<{ module: string; reason: string }> =
    contentCoverage && contentCoverage.inspected === false
      ? [{ module: "page-content", reason: `page content loaded by JavaScript/iframe was not inspected: ${contentCoverage.reason}` }]
      : [];

  const streamUrl = siteUrl("/api/web/scan/stream");
  const result = {
    scanId,
    targetUrl,
    scannedAt: new Date().toISOString(),
    duration: Date.now() - startTime,
    healthScore: {
      score: healthScore.score,
      grade: healthScore.grade,
      summary: healthScore.summary,
      // The one completeness verdict, counting the top-level page-content entry too.
      completeness: completenessOf({
        totalModules: moduleCoverage.totalModules + contentNotChecked.length,
        checkedModules: moduleCoverage.checkedModules,
        notChecked: moduleCoverage.notChecked.concat(contentNotChecked),
      }),
    },
    // Was the page's main content read? inspected:false = a client-rendered shell
    // or JS-filled iframe was graded on its wrapper only (score capped, listed below).
    contentCoverage,
    // GT-D.9 (additive): the A-F website grade, or grade:null with the
    // categories that were not checked and why. Rides in the `?s=` permalink.
    siteGrade,
    totalFindings: allFindings.length,
    totalClusters: clusterResult.clusters.length,
    errorCount: clusterResult.clusters.filter((c) => c.severity === "error").length,
    warningCount: clusterResult.clusters.filter((c) => c.severity === "warning").length,
    infoCount: clusterResult.droppedInfo,
    preview: isPreview,
    findings,
    // Say what was not checked wherever the result is read (Doctrine #6).
    totalModules: moduleCoverage.totalModules,
    checkedModules: moduleCoverage.checkedModules,
    notCheckedModules: moduleCoverage.notChecked.map((n) => n.module).concat(contentNotChecked.map((n) => n.module)),
    // Issue #658 item 1: carry the module's own not-checked reason through
    // the persisted/returned scan record (and, since the share-link is this
    // same JSON re-encoded client-side, through the share payload too) —
    // before this fix only the bare module name survived past this route.
    notCheckedReasons: moduleCoverage.notChecked.concat(contentNotChecked),
    // Free regardless of `preview` — check NAMES are not the paid part,
    // only the fix guidance in `findings[].body` is (item 4).
    moduleChecks,
    // Issue #661 — the engine build stamp, the SAME value `/api/platform-
    // status` reports as `commit`. Carried so a customer's client-side
    // per-URL snapshot (UrlScanFlow.tsx) can tell "the engine changed
    // between your two scans" apart from "your site changed".
    build: engineBuild(),
    // Honesty flag: true when the caller supplied a session. It is carried
    // by the crawl, the live probe, AND (in the HMAC-signed dispatch body)
    // the runtime browser worker — so authenticated coverage is end-to-end.
    authenticatedScan: Boolean(sanitizedAuth),
    // { status, reason, checked, jobId, pollUrl, timeoutSec } — see web-runtime-gate.js.
    // The session-forwarded note is only true when a job was actually queued.
    runtime: {
      ...runtimeGate,
      // Issue #768 item 5: the same sentence the /web page renders and the
      // runtimeErrors not-checked entry carries, from the one definition.
      ...(runtimeGate.status === "unavailable" ? { explanation: runtimeNotRunExplanation(runtimeGate.reason) } : {}),
      note: sanitizedAuth && runtimeGate.status === "queued"
        ? "Your session was forwarded to the runtime browser worker — authenticated coverage applies to the crawl, live probe, and runtime checks."
        : null,
    },
    paywall: isPreview
      ? {
          remainingCount: Math.max(0, clusterResult.clusters.length - findings.length),
          fullReportPriceUsd: 29,
          fullReportCadence: "one-shot",
          ctaUrl: "/checkout?tier=web_scan",
        }
      : null,
    // Issue #768 item 1: same keys whether or not the budget fired, so a
    // caller never has to branch on shape.
    partial,
    budgetMs,
    partialNote: partial ? partialNote(budgetMs, streamUrl) : null,
    streamUrl: partial ? streamUrl : null,
  };
  // Issue #768 item 2: the shareable link IS this result, encoded (the one
  // `?s=` mechanism /web restores from) — built last so it encodes everything
  // above, never itself.
  return NextResponse.json(withShareLink(result, siteUrl(), "web"));
}

export async function GET() {
  return NextResponse.json(
    {
      hint: "POST a JSON body { url: 'https://yoursite.com' } or submit the /web landing form.",
    },
    { status: 405 }
  );
}
